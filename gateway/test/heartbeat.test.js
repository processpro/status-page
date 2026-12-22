'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadAlertState, runAlertCycle, writeAlertState } = require('../src/alerts');
const {
  buildHeartbeatLines,
  formatUptime,
  heartbeatEntries,
  parseHeartbeatTime,
  resetHeartbeatLogging,
  runHeartbeatCycle,
} = require('../src/heartbeat');
const { buildTeamsLinesPayload } = require('../src/teams');

const SLOT = Date.parse('2026-12-22T19:00:00Z');
const MIN = 60 * 1000;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'status-heartbeat-'));
}

function monitor(id, name, groupName, latestStatus, uptime24) {
  return { id: String(id), name, groupName, latestStatus, uptime24 };
}

function live() {
  return {
    monitors: [
      monitor(2, 'Australia (au.processpro.io)', 'ProcessPro Instances', 1, 1),
      monitor(5, 'Canada (ca.processpro.io)', 'ProcessPro Instances', 1, 0.9972202918693537),
      monitor(11, 'Australia', 'ProcessPro Databases', 1, 1),
      monitor(14, 'Canada', 'ProcessPro Databases', 0, 0.95),
    ],
  };
}

function baseConfig(overrides = {}) {
  return {
    webhookUrl: 'https://example.invalid/teams-webhook',
    enabled: 'true',
    heartbeatTime: '19:00',
    timeZone: 'UTC',
    ...overrides,
  };
}

describe('Daily heartbeat', () => {
  beforeEach(() => {
    resetHeartbeatLogging();
    process.env.STATUS_DATA_DIR = tempDir();
  });

  it('is off when HEARTBEAT_TIME_UTC is empty', async () => {
    const sent = [];
    const result = await runHeartbeatCycle({
      now: SLOT,
      dir: process.env.STATUS_DATA_DIR,
      fetchSnapshot: async () => live(),
      sendLines: async (lines) => sent.push(lines),
      config: baseConfig({ heartbeatTime: '' }),
    });
    assert.equal(result.sent, false);
    assert.equal(result.reason, 'off');
    assert.equal(sent.length, 0);
    assert.equal(parseHeartbeatTime('').enabled, false);
    assert.equal(parseHeartbeatTime(undefined).enabled, false);
  });

  it('treats an invalid time as off and logs it once', async () => {
    const logs = [];
    const original = console.log;
    console.log = (line) => logs.push(String(line));
    const sent = [];
    try {
      for (const bad of ['8am', '25:00', '19:60', '1900']) {
        assert.equal(parseHeartbeatTime(bad).invalid, true);
        const result = await runHeartbeatCycle({
          now: SLOT,
          dir: process.env.STATUS_DATA_DIR,
          fetchSnapshot: async () => live(),
          sendLines: async (lines) => sent.push(lines),
          config: baseConfig({ heartbeatTime: bad }),
        });
        assert.equal(result.reason, 'invalid-time');
      }
    } finally {
      console.log = original;
    }
    assert.equal(sent.length, 0);
    assert.equal(logs.filter((line) => line.includes('daily heartbeat is off')).length, 1);
  });

  it('fires once at the configured time and not before or after the catch-up window', async () => {
    const sent = [];
    const dir = tempDir();
    const options = {
      dir,
      fetchSnapshot: async () => live(),
      sendLines: async (lines) => sent.push(lines),
      config: baseConfig(),
    };
    assert.equal((await runHeartbeatCycle({ ...options, now: SLOT - MIN })).reason, 'not-due');
    assert.equal(sent.length, 0);

    const fired = await runHeartbeatCycle({ ...options, now: SLOT });
    assert.equal(fired.sent, true);
    assert.equal(sent.length, 1);
    assert.equal(loadAlertState(dir).heartbeatLastSentDate, '2026-12-22');

    await runHeartbeatCycle({ ...options, now: SLOT + MIN });
    await runHeartbeatCycle({ ...options, now: SLOT + 30 * MIN });
    assert.equal(sent.length, 1);

    // Next day it fires again.
    const next = await runHeartbeatCycle({ ...options, now: SLOT + 24 * 60 * MIN });
    assert.equal(next.sent, true);
    assert.equal(sent.length, 2);
    assert.equal(loadAlertState(dir).heartbeatLastSentDate, '2026-12-23');
  });

  it('catches up within an hour after a late start, but not later', async () => {
    const sent = [];
    const late = {
      dir: tempDir(),
      fetchSnapshot: async () => live(),
      sendLines: async (lines) => sent.push(lines),
      config: baseConfig(),
    };
    assert.equal((await runHeartbeatCycle({ ...late, now: SLOT + 45 * MIN })).sent, true);
    assert.equal(sent.length, 1);

    const tooLate = { ...late, dir: tempDir() };
    assert.equal((await runHeartbeatCycle({ ...tooLate, now: SLOT + 61 * MIN })).reason, 'not-due');
    assert.equal(sent.length, 1);
  });

  it('does not send twice after a restart', async () => {
    const sent = [];
    const dir = tempDir();
    const options = {
      dir,
      fetchSnapshot: async () => live(),
      sendLines: async (lines) => sent.push(lines),
      config: baseConfig(),
    };
    await runHeartbeatCycle({ ...options, now: SLOT });
    assert.equal(sent.length, 1);

    // Simulate a restart: reload the module fresh and read the persisted state.
    delete require.cache[require.resolve('../src/heartbeat')];
    delete require.cache[require.resolve('../src/alerts')];
    const restarted = require('../src/heartbeat');
    const again = await restarted.runHeartbeatCycle({ ...options, now: SLOT + 10 * MIN });
    assert.equal(again.sent, false);
    assert.equal(again.reason, 'already-sent');
    assert.equal(sent.length, 1);
  });

  it('keeps the heartbeat date when the alert cycle writes state', async () => {
    const dir = tempDir();
    await runHeartbeatCycle({
      now: SLOT,
      dir,
      fetchSnapshot: async () => live(),
      sendLines: async () => {},
      config: baseConfig(),
    });
    await runAlertCycle({
      now: SLOT + MIN,
      dir,
      fetchSnapshot: async () => ({ monitors: [{ id: '2', name: 'Australia', latestStatus: 1 }] }),
      sendAlert: async () => {},
      config: { webhookUrl: 'https://example.invalid/hook', enabled: 'true' },
    });
    assert.equal(loadAlertState(dir).heartbeatLastSentDate, '2026-12-22');
  });

  it('retries within the window when Kuma is unavailable or the send fails', async () => {
    const dir = tempDir();
    let reachable = false;
    let fail = true;
    const sent = [];
    const options = {
      dir,
      fetchSnapshot: async () => {
        if (!reachable) throw new Error('Uptime Kuma status API did not respond.');
        return live();
      },
      sendLines: async (lines) => {
        if (fail) throw new Error('Teams webhook returned HTTP 500');
        sent.push(lines);
      },
      config: baseConfig(),
    };
    const originalError = console.error;
    console.error = () => {};
    try {
      assert.equal((await runHeartbeatCycle({ ...options, now: SLOT })).reason, 'kuma-unavailable');
      reachable = true;
      assert.equal((await runHeartbeatCycle({ ...options, now: SLOT + MIN })).reason, 'send-failed');
      assert.equal(loadAlertState(dir).heartbeatLastSentDate, null);
      fail = false;
      assert.equal((await runHeartbeatCycle({ ...options, now: SLOT + 2 * MIN })).sent, true);
    } finally {
      console.error = originalError;
    }
    assert.equal(sent.length, 1);
    assert.equal(loadAlertState(dir).heartbeatLastSentDate, '2026-12-22');
  });

  it('does not send when Teams delivery is disabled', async () => {
    const sent = [];
    for (const overrides of [{ webhookUrl: '' }, { enabled: 'false' }]) {
      const result = await runHeartbeatCycle({
        now: SLOT,
        dir: tempDir(),
        fetchSnapshot: async () => live(),
        sendLines: async (lines) => sent.push(lines),
        config: baseConfig(overrides),
      });
      assert.equal(result.reason, 'delivery-disabled');
    }
    assert.equal(sent.length, 0);
  });

  it('formats uptime ratios as percentages with two decimals', () => {
    assert.equal(formatUptime(1), '100.00%');
    assert.equal(formatUptime(0.9972202918693537), '99.72%');
    assert.equal(formatUptime(0), '0.00%');
    assert.equal(formatUptime(null), 'n/a');
    assert.equal(formatUptime(undefined), 'n/a');
  });

  it('adds the group name only when monitors share a name', () => {
    const entries = heartbeatEntries([
      monitor(2, 'Australia', 'ProcessPro Instances', 1, 1),
      monitor(11, 'Australia', 'ProcessPro Databases', 1, 1),
      monitor(3, 'Europe (eu.processpro.io)', 'ProcessPro Instances', 1, 1),
    ]);
    assert.deepEqual(entries.map((e) => e.label), [
      'Australia (ProcessPro Instances)',
      'Australia (ProcessPro Databases)',
      'Europe (eu.processpro.io)',
    ]);
  });

  it('builds a short grouped message with uptime and status in the alert time zone', () => {
    const lines = buildHeartbeatLines(live().monitors, SLOT, 'UTC').map((l) => l.text);
    assert.deepEqual(lines, [
      '💚 Daily heartbeat (22 Dec, 19:00 UTC) https://status.processpro.io/',
      'Uptime over the last 24 hours:',
      'ProcessPro Instances',
      '✅ Australia (au.processpro.io): 100.00% (up)',
      '✅ Canada (ca.processpro.io): 99.72% (up)',
      'ProcessPro Databases',
      '✅ Australia: 100.00% (up)',
      '🔴 Canada: 95.00% (down)',
    ]);
    const nz = buildHeartbeatLines(live().monitors, SLOT, 'Pacific/Auckland')[0].text;
    assert.equal(nz, '💚 Daily heartbeat (23 Dec, 08:00 NZDT) https://status.processpro.io/');

    const payload = buildTeamsLinesPayload(buildHeartbeatLines(live().monitors, SLOT, 'UTC'));
    assert.equal(payload.type, 'message');
    assert.equal(payload.attachments[0].contentType, 'application/vnd.microsoft.card.adaptive');
    assert.equal(payload.attachments[0].content.body.length, lines.length);
  });
});
