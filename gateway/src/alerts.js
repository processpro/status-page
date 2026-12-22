'use strict';

const fs = require('fs');
const path = require('path');
const { config } = require('./config');
const { fetchKumaSnapshot } = require('./kuma');
const { dataDir } = require('./store');
const { postTeamsAlert, redactWebhook } = require('./teams');

const STATE_FILE = 'alerts-state.json';
const STATUS_DOWN = 0;
const STATUS_UP = 1;
const STATUS_PENDING = 2;
const STATUS_MAINTENANCE = 3;

let disabledLogged = false;

function parsePositiveInt(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return Math.floor(parsed);
}

function isSwitchOff(value) {
  if (value == null || String(value).trim() === '') {
    return false;
  }
  return ['0', 'false', 'off', 'no'].includes(String(value).trim().toLowerCase());
}

function readAlertConfig(overrides = {}) {
  const webhookUrl = String(
    overrides.webhookUrl ?? config.teamsAlertWebhookUrl ?? ''
  ).trim();
  const switchOff = isSwitchOff(overrides.enabled ?? config.teamsAlertsEnabled);
  return {
    webhookUrl,
    deliveryEnabled: Boolean(webhookUrl) && !switchOff,
    failedChecks: parsePositiveInt(
      overrides.failedChecks ?? config.alertFailedChecks,
      2
    ),
    realertMs: parsePositiveInt(
      overrides.realertMinutes ?? config.alertRealertMinutes,
      60
    ) * 60 * 1000,
    timeoutMs: parsePositiveInt(
      overrides.timeoutMs ?? config.alertWebhookTimeoutMs,
      8000
    ),
    timeZone: overrides.timeZone ?? config.alertTimeZone,
  };
}

function alertsStatePath(dir = dataDir()) {
  return path.join(dir, STATE_FILE);
}

function emptyState() {
  return {
    kuma: {
      consecutiveFailures: 0,
      confirmedUnreachable: false,
      since: null,
      lastAlerted: null,
    },
    monitors: {},
    pending: [],
    heartbeatLastSentDate: null,
  };
}

function emptyMonitorState(name) {
  return {
    name: name || '',
    consecutiveFailures: 0,
    confirmedDown: false,
    since: null,
    lastAlerted: null,
    lastStatus: null,
  };
}

function loadAlertState(dir = dataDir()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(alertsStatePath(dir), 'utf8'));
    const state = emptyState();
    if (parsed && typeof parsed === 'object') {
      state.kuma = { ...state.kuma, ...(parsed.kuma || {}) };
      state.monitors = parsed.monitors && typeof parsed.monitors === 'object' ? parsed.monitors : {};
      state.pending = Array.isArray(parsed.pending) ? parsed.pending : [];
      state.heartbeatLastSentDate = typeof parsed.heartbeatLastSentDate === 'string'
        ? parsed.heartbeatLastSentDate
        : null;
    }
    return state;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('Failed to read alert state:', error.message);
    }
    return emptyState();
  }
}

function writeAlertState(state, dir = dataDir()) {
  fs.mkdirSync(dir, { recursive: true });
  const file = alertsStatePath(dir);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.copyFileSync(tmp, file);
    fs.rmSync(tmp, { force: true });
  }
}

function pendingHas(pending, kind, id) {
  return pending.some((event) => event.kind === kind && (id == null || event.id === id));
}

function dropPending(pending, kind, id) {
  return pending.filter((event) => !(event.kind === kind && (id == null || event.id === id)));
}

function shouldRealert(lastAlerted, now, realertMs) {
  if (!lastAlerted) {
    return true;
  }
  return now - lastAlerted >= realertMs;
}

function evaluateKumaReachable(state, reachable, now, cfg) {
  const events = [];
  if (!reachable) {
    state.pending = dropPending(state.pending, 'kuma-recovery');
    state.kuma.consecutiveFailures += 1;
    if (!state.kuma.confirmedUnreachable && state.kuma.consecutiveFailures >= cfg.failedChecks) {
      state.kuma.confirmedUnreachable = true;
      state.kuma.since = now;
      if (!pendingHas(state.pending, 'kuma-down')) {
        events.push({ kind: 'kuma-down', at: now });
      }
    } else if (
      state.kuma.confirmedUnreachable
      && !pendingHas(state.pending, 'kuma-down')
      && shouldRealert(state.kuma.lastAlerted, now, cfg.realertMs)
    ) {
      events.push({ kind: 'kuma-down', at: now });
    }
    return events;
  }

  state.kuma.consecutiveFailures = 0;
  if (state.kuma.confirmedUnreachable) {
    state.pending = dropPending(state.pending, 'kuma-down');
    if (!pendingHas(state.pending, 'kuma-recovery')) {
      events.push({ kind: 'kuma-recovery', at: now });
    }
  }
  return events;
}

function evaluateMonitor(state, monitor, now, cfg) {
  const events = [];
  const id = String(monitor.id);
  const current = { ...emptyMonitorState(monitor.name), ...(state.monitors[id] || {}) };
  current.name = monitor.name || current.name;
  const status = monitor.latestStatus;
  current.lastStatus = status == null ? current.lastStatus : status;

  if (status == null) {
    state.monitors[id] = current;
    return events;
  }

  if (status === STATUS_DOWN) {
    current.consecutiveFailures += 1;
    state.pending = dropPending(state.pending, 'recovery', id);
    if (!current.confirmedDown && current.consecutiveFailures >= cfg.failedChecks) {
      current.confirmedDown = true;
      current.since = now;
      if (!pendingHas(state.pending, 'down', id)) {
        events.push({ kind: 'down', id, name: current.name, at: now });
      }
    } else if (
      current.confirmedDown
      && !pendingHas(state.pending, 'down', id)
      && shouldRealert(current.lastAlerted, now, cfg.realertMs)
    ) {
      events.push({ kind: 'down', id, name: current.name, at: now });
    }
  } else if (status === STATUS_UP) {
    current.consecutiveFailures = 0;
    if (current.confirmedDown) {
      state.pending = dropPending(state.pending, 'down', id);
      if (!pendingHas(state.pending, 'recovery', id)) {
        events.push({ kind: 'recovery', id, name: current.name, at: now });
      }
    }
  } else if (status === STATUS_PENDING || status === STATUS_MAINTENANCE) {
    current.consecutiveFailures = 0;
  }

  state.monitors[id] = current;
  return events;
}

function pruneRemovedMonitors(state, monitors) {
  const live = new Set(monitors.map((monitor) => String(monitor.id)));
  for (const id of Object.keys(state.monitors)) {
    if (!live.has(id)) {
      state.pending = dropPending(state.pending, 'down', id);
      state.pending = dropPending(state.pending, 'recovery', id);
      delete state.monitors[id];
    }
  }
}

function applySuccessfulSend(state, events, now) {
  for (const event of events) {
    if (event.kind === 'down') {
      const monitor = state.monitors[event.id];
      if (monitor) {
        monitor.lastAlerted = now;
      }
    } else if (event.kind === 'recovery') {
      const monitor = state.monitors[event.id];
      if (monitor) {
        monitor.confirmedDown = false;
        monitor.since = null;
        monitor.lastAlerted = null;
        monitor.consecutiveFailures = 0;
      }
    } else if (event.kind === 'kuma-down') {
      state.kuma.lastAlerted = now;
    } else if (event.kind === 'kuma-recovery') {
      state.kuma.confirmedUnreachable = false;
      state.kuma.since = null;
      state.kuma.lastAlerted = null;
      state.kuma.consecutiveFailures = 0;
    }
  }
}

function applyDisabledDelivery(state, events) {
  for (const event of events) {
    if (event.kind === 'recovery') {
      const monitor = state.monitors[event.id];
      if (monitor) {
        monitor.confirmedDown = false;
        monitor.since = null;
        monitor.lastAlerted = null;
        monitor.consecutiveFailures = 0;
      }
    } else if (event.kind === 'kuma-recovery') {
      state.kuma.confirmedUnreachable = false;
      state.kuma.since = null;
      state.kuma.lastAlerted = null;
      state.kuma.consecutiveFailures = 0;
    }
  }
}

function logDisabledOnce(cfg) {
  if (cfg.deliveryEnabled || disabledLogged) {
    return;
  }
  disabledLogged = true;
  if (!cfg.webhookUrl) {
    console.log('Teams alerting is disabled because TEAMS_ALERT_WEBHOOK_URL is unset.');
  } else {
    console.log('Teams alerting is disabled because TEAMS_ALERTS_ENABLED is off.');
  }
}

async function defaultFetchSnapshot(now) {
  return fetchKumaSnapshot(now, { bypassCache: true });
}

async function runAlertCycle({
  now = Date.now(),
  dir = dataDir(),
  fetchSnapshot = defaultFetchSnapshot,
  sendAlert,
  config: configOverrides,
} = {}) {
  const cfg = readAlertConfig(configOverrides);
  logDisabledOnce(cfg);

  const state = loadAlertState(dir);
  let snapshot = null;
  let reachable = true;
  try {
    snapshot = await fetchSnapshot(now);
    if (!snapshot || !Array.isArray(snapshot.monitors)) {
      throw new Error('Uptime Kuma status API did not respond.');
    }
  } catch (error) {
    reachable = false;
    console.error('Kuma unreachable for alerting:', error.message);
  }

  const newEvents = evaluateKumaReachable(state, reachable, now, cfg);
  if (reachable) {
    pruneRemovedMonitors(state, snapshot.monitors);
    for (const monitor of snapshot.monitors) {
      newEvents.push(...evaluateMonitor(state, monitor, now, cfg));
    }
  }

  if (!cfg.deliveryEnabled) {
    applyDisabledDelivery(state, [...state.pending, ...newEvents]);
    state.pending = [];
    writeAlertState(state, dir);
    return { events: newEvents, sent: false, disabled: true, state };
  }

  state.pending = [...state.pending, ...newEvents];
  writeAlertState(state, dir);

  if (!state.pending.length) {
    return { events: [], sent: false, disabled: false, state };
  }

  const toSend = state.pending.slice();
  const send = sendAlert || ((events) => postTeamsAlert(cfg.webhookUrl, events, { timeoutMs: cfg.timeoutMs, timeZone: cfg.timeZone }));
  try {
    await send(toSend);
    applySuccessfulSend(state, toSend, now);
    state.pending = [];
    writeAlertState(state, dir);
    return { events: toSend, sent: true, disabled: false, state };
  } catch (error) {
    console.error('Teams alert send failed:', redactWebhook(error.message, cfg.webhookUrl));
    return { events: toSend, sent: false, disabled: false, state };
  }
}

function resetAlertLogging() {
  disabledLogged = false;
}

module.exports = {
  STATE_FILE,
  applySuccessfulSend,
  emptyState,
  evaluateKumaReachable,
  evaluateMonitor,
  loadAlertState,
  readAlertConfig,
  resetAlertLogging,
  runAlertCycle,
  writeAlertState,
};
