'use strict';

const { config } = require('./config');
const { loadAlertState, readAlertConfig, writeAlertState } = require('./alerts');
const { fetchKumaSnapshot } = require('./kuma');
const { dataDir } = require('./store');
const { STATUS_PAGE_URL, formatAlertTime, postTeamsLines, redactWebhook } = require('./teams');

// How long after the configured time a missed heartbeat may still be sent (catch-up window).
const CATCH_UP_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

let invalidTimeLogged = false;
let offLogged = false;

function parseHeartbeatTime(value) {
  const text = String(value ?? '').trim();
  if (!text) {
    return { enabled: false, invalid: false };
  }
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (!match) {
    return { enabled: false, invalid: true, value: text };
  }
  return {
    enabled: true,
    invalid: false,
    hour: Number(match[1]),
    minute: Number(match[2]),
  };
}

function logHeartbeatSettingOnce(parsed, raw) {
  if (parsed.invalid && !invalidTimeLogged) {
    invalidTimeLogged = true;
    console.log('HEARTBEAT_TIME_UTC "' + raw + '" is not a valid HH:MM time in UTC; daily heartbeat is off.');
  } else if (!parsed.enabled && !parsed.invalid && !offLogged) {
    offLogged = true;
    console.log('Daily heartbeat is off because HEARTBEAT_TIME_UTC is empty.');
  }
}

function resetHeartbeatLogging() {
  invalidTimeLogged = false;
  offLogged = false;
}

function utcDateKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

// The heartbeat slot that is due at now: today's slot if it has started, otherwise
// yesterday's slot (so a window that crosses midnight UTC still works).
// Returns null when now is outside every catch-up window.
function dueHeartbeatSlot(now, time, catchUpMs = CATCH_UP_MS) {
  const d = new Date(now);
  const todaySlot = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), time.hour, time.minute);
  for (const slot of [todaySlot, todaySlot - DAY_MS]) {
    if (now >= slot && now < slot + catchUpMs) {
      return { at: slot, date: utcDateKey(slot) };
    }
  }
  return null;
}

function statusLabel(status) {
  if (status === 1) return 'up';
  if (status === 0) return 'down';
  if (status === 2) return 'pending';
  if (status === 3) return 'maintenance';
  return 'unknown';
}

function statusIcon(status) {
  if (status === 1) return '✅';
  if (status === 0) return '🔴';
  return '⚪';
}

function formatUptime(ratio) {
  if (ratio == null || ratio === '' || !Number.isFinite(Number(ratio))) {
    return 'n/a';
  }
  const pct = Math.max(0, Math.min(1, Number(ratio))) * 100;
  return pct.toFixed(2) + '%';
}

// Monitors keep the page order. A name shared by monitors in different groups gets its
// group name appended, e.g. "Australia (ProcessPro Databases)".
function heartbeatEntries(monitors) {
  const groupsByName = new Map();
  for (const monitor of monitors) {
    const name = String(monitor.name || '').trim();
    if (!groupsByName.has(name)) {
      groupsByName.set(name, new Set());
    }
    groupsByName.get(name).add(monitor.groupName || '');
  }
  return monitors.map((monitor) => {
    const name = String(monitor.name || '').trim();
    const shared = groupsByName.get(name).size > 1;
    const group = monitor.groupName || '';
    return {
      id: monitor.id,
      group,
      label: shared && group ? name + ' (' + group + ')' : name,
      status: monitor.latestStatus ?? null,
      uptime: formatUptime(monitor.uptime24),
    };
  });
}

function buildHeartbeatLines(monitors, at, timeZone) {
  const lines = [
    { text: '💚 Daily heartbeat (' + formatAlertTime(at, timeZone) + ') ' + STATUS_PAGE_URL, bold: true },
    { text: 'Uptime over the last 24 hours:' },
  ];
  let currentGroup = null;
  for (const entry of heartbeatEntries(monitors)) {
    if (entry.group !== currentGroup) {
      currentGroup = entry.group;
      if (currentGroup) {
        lines.push({ text: currentGroup, bold: true, spacing: 'Medium' });
      }
    }
    lines.push({
      text: statusIcon(entry.status) + ' ' + entry.label + ': ' + entry.uptime + ' (' + statusLabel(entry.status) + ')',
    });
  }
  return lines;
}

async function defaultFetchSnapshot(now) {
  return fetchKumaSnapshot(now, { bypassCache: true });
}

async function runHeartbeatCycle({
  now = Date.now(),
  dir = dataDir(),
  fetchSnapshot = defaultFetchSnapshot,
  sendLines,
  config: overrides = {},
} = {}) {
  const raw = overrides.heartbeatTime ?? config.heartbeatTimeUtc ?? '';
  const time = parseHeartbeatTime(raw);
  logHeartbeatSettingOnce(time, String(raw ?? '').trim());
  if (!time.enabled) {
    return { sent: false, reason: time.invalid ? 'invalid-time' : 'off' };
  }

  const alertCfg = readAlertConfig(overrides);
  if (!alertCfg.deliveryEnabled) {
    return { sent: false, reason: 'delivery-disabled' };
  }

  const slot = dueHeartbeatSlot(now, time);
  if (!slot) {
    return { sent: false, reason: 'not-due' };
  }

  const state = loadAlertState(dir);
  if (state.heartbeatLastSentDate === slot.date) {
    return { sent: false, reason: 'already-sent' };
  }

  let snapshot;
  try {
    snapshot = await fetchSnapshot(now);
    if (!snapshot || !Array.isArray(snapshot.monitors)) {
      throw new Error('Uptime Kuma status API did not respond.');
    }
  } catch (error) {
    console.error('Daily heartbeat: Kuma unavailable, will retry within the catch-up window:', error.message);
    return { sent: false, reason: 'kuma-unavailable' };
  }

  const lines = buildHeartbeatLines(snapshot.monitors, now, alertCfg.timeZone);
  const send = sendLines || ((payloadLines) => postTeamsLines(alertCfg.webhookUrl, payloadLines, {
    timeoutMs: alertCfg.timeoutMs,
  }));
  try {
    await send(lines);
  } catch (error) {
    console.error('Daily heartbeat send failed, will retry within the catch-up window:', redactWebhook(error.message, alertCfg.webhookUrl));
    return { sent: false, reason: 'send-failed' };
  }

  // Reload so alert state written meanwhile is kept.
  const latest = loadAlertState(dir);
  latest.heartbeatLastSentDate = slot.date;
  writeAlertState(latest, dir);
  return { sent: true, reason: 'sent', lines, date: slot.date };
}

module.exports = {
  CATCH_UP_MS,
  buildHeartbeatLines,
  dueHeartbeatSlot,
  formatUptime,
  heartbeatEntries,
  parseHeartbeatTime,
  resetHeartbeatLogging,
  runHeartbeatCycle,
};
