'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  loadAlertState,
  resetAlertLogging,
  runAlertCycle,
} = require('../src/alerts');
const { latestBeatStatus } = require('../src/kuma');
const {
  buildTeamsPayload,
  formatAlertLine,
  formatAlertTime,
  postTeamsAlert,
  redactWebhook,
  resetTimeZoneLogging,
} = require('../src/teams');

const DOWN_AT = Date.parse('2026-12-21T08:28:00Z');
const LATER = DOWN_AT + 60 * 1000;
const RECOVER_AT = Date.parse('2026-12-21T08:52:00Z');
const REALERT_AT = DOWN_AT + 60 * 60 * 1000;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'status-alerts-'));
}

function snapshot(monitors) {
  return { monitors };
}

function monitor(id, name, latestStatus) {
  return { id: String(id), name, latestStatus };
}

function enabledConfig(overrides = {}) {
  return {
    webhookUrl: 'https://example.invalid/teams-webhook',
    enabled: 'true',
    failedChecks: 2,
    realertMinutes: 60,
    timeoutMs: 50,
    ...overrides,
  };
}

describe('Teams down and recovery alerts', () => {
  beforeEach(() => {
    resetAlertLogging();
    process.env.STATUS_DATA_DIR = tempDir();
  });

  it('keeps the raw Kuma heartbeat status, including pending and maintenance', () => {
    assert.equal(latestBeatStatus([
      { status: 1, time: '2026-12-21 08:00:00' },
      { status: 2, time: '2026-12-21 08:01:00' },
    ]), 2);
    assert.equal(latestBeatStatus([
      { status: 0, time: '2026-12-21 08:02:00' },
      { status: 3, time: '2026-12-21 08:03:00' },
    ]), 3);
    assert.equal(latestBeatStatus([]), null);
  });

  it('does not alert for monitors that are up on the first run', async () => {
    const sent = [];
    const result = await runAlertCycle({
      now: DOWN_AT,
      dir: process.env.STATUS_DATA_DIR,
      fetchSnapshot: async () => snapshot([monitor(1, 'Europe', 1)]),
      sendAlert: async (events) => sent.push(events),
      config: enabledConfig(),
    });
    assert.equal(result.sent, false);
    assert.equal(sent.length, 0);
    const state = loadAlertState(process.env.STATUS_DATA_DIR);
    assert.equal(state.monitors['1'].confirmedDown, false);
  });

  it('alerts only after N consecutive down checks', async () => {
    const sent = [];
    const dir = process.env.STATUS_DATA_DIR;
    const options = {
      dir,
      fetchSnapshot: async () => snapshot([monitor(1, 'Europe', 0)]),
      sendAlert: async (events) => sent.push(events),
      config: enabledConfig({ failedChecks: 2 }),
    };

    const first = await runAlertCycle({ ...options, now: DOWN_AT });
    assert.equal(first.sent, false);
    assert.equal(sent.length, 0);
    assert.equal(loadAlertState(dir).monitors['1'].consecutiveFailures, 1);

    const second = await runAlertCycle({ ...options, now: LATER });
    assert.equal(second.sent, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0].kind, 'down');
    assert.equal(sent[0][0].name, 'Europe');
    assert.equal(loadAlertState(dir).monitors['1'].confirmedDown, true);
  });

  it('does not treat pending or maintenance as down', async () => {
    const sent = [];
    const dir = process.env.STATUS_DATA_DIR;
    let status = 0;
    const options = {
      dir,
      fetchSnapshot: async () => snapshot([monitor(1, 'Europe', status)]),
      sendAlert: async (events) => sent.push(events),
      config: enabledConfig({ failedChecks: 2 }),
    };

    await runAlertCycle({ ...options, now: DOWN_AT });
    status = 2;
    await runAlertCycle({ ...options, now: LATER });
    status = 0;
    await runAlertCycle({ ...options, now: LATER + 1000 });
    assert.equal(sent.length, 0);
    assert.equal(loadAlertState(dir).monitors['1'].confirmedDown, false);

    status = 3;
    await runAlertCycle({ ...options, now: LATER + 2000 });
    status = 0;
    await runAlertCycle({ ...options, now: LATER + 3000 });
    await runAlertCycle({ ...options, now: LATER + 4000 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0].kind, 'down');
  });

  it('does not recover or re-alert while a confirmed-down monitor is pending or in maintenance', async () => {
    const sent = [];
    const dir = process.env.STATUS_DATA_DIR;
    let status = 0;
    const options = {
      dir,
      fetchSnapshot: async () => snapshot([monitor(1, 'Europe', status)]),
      sendAlert: async (events) => sent.push(events),
      config: enabledConfig({ failedChecks: 2, realertMinutes: 60 }),
    };

    await runAlertCycle({ ...options, now: DOWN_AT });
    await runAlertCycle({ ...options, now: LATER });
    assert.equal(sent.length, 1);

    status = 3;
    await runAlertCycle({ ...options, now: REALERT_AT });
    assert.equal(sent.length, 1);
    assert.equal(loadAlertState(dir).monitors['1'].confirmedDown, true);

    status = 2;
    await runAlertCycle({ ...options, now: REALERT_AT + 1000 });
    assert.equal(sent.length, 1);

    status = 1;
    const recovered = await runAlertCycle({ ...options, now: RECOVER_AT });
    assert.equal(recovered.sent, true);
    assert.equal(sent[1][0].kind, 'recovery');
    assert.equal(loadAlertState(dir).monitors['1'].confirmedDown, false);
  });

  it('re-alerts at most once per configured interval while a monitor stays down', async () => {
    const sent = [];
    const dir = process.env.STATUS_DATA_DIR;
    const options = {
      dir,
      fetchSnapshot: async () => snapshot([monitor(1, 'Europe', 0)]),
      sendAlert: async (events) => sent.push(events),
      config: enabledConfig({ failedChecks: 2, realertMinutes: 60 }),
    };

    await runAlertCycle({ ...options, now: DOWN_AT });
    await runAlertCycle({ ...options, now: LATER });
    await runAlertCycle({ ...options, now: LATER + 30 * 60 * 1000 });
    assert.equal(sent.length, 1);

    await runAlertCycle({ ...options, now: LATER + 60 * 60 * 1000 });
    assert.equal(sent.length, 2);
    assert.equal(sent[1][0].kind, 'down');
  });

  it('sends a recovery note when a confirmed-down monitor is up again', async () => {
    const sent = [];
    const dir = process.env.STATUS_DATA_DIR;
    let status = 0;
    const options = {
      dir,
      fetchSnapshot: async () => snapshot([monitor(1, 'Europe', status)]),
      sendAlert: async (events) => sent.push(events),
      config: enabledConfig(),
    };

    await runAlertCycle({ ...options, now: DOWN_AT });
    await runAlertCycle({ ...options, now: LATER });
    status = 1;
    await runAlertCycle({ ...options, now: RECOVER_AT });
    assert.equal(sent.length, 2);
    assert.equal(sent[1][0].kind, 'recovery');
    assert.equal(
      formatAlertLine(sent[1][0]),
      '✅ Recovered: Europe (21 Dec, 08:52 UTC) https://status.processpro.io/'
    );
  });

  it('alerts when Kuma is unreachable for N checks and notes recovery', async () => {
    const sent = [];
    const dir = process.env.STATUS_DATA_DIR;
    let reachable = false;
    const options = {
      dir,
      fetchSnapshot: async () => {
        if (!reachable) {
          throw new Error('Uptime Kuma status API did not respond.');
        }
        return snapshot([monitor(1, 'Europe', 1)]);
      },
      sendAlert: async (events) => sent.push(events),
      config: enabledConfig({ failedChecks: 2 }),
    };

    await runAlertCycle({ ...options, now: DOWN_AT });
    assert.equal(sent.length, 0);
    await runAlertCycle({ ...options, now: LATER });
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0].kind, 'kuma-down');
    assert.equal(
      formatAlertLine(sent[0][0]),
      '🔴 ProcessPro down: Uptime Kuma unreachable (21 Dec, 08:29 UTC) https://status.processpro.io/'
    );

    reachable = true;
    await runAlertCycle({ ...options, now: RECOVER_AT });
    assert.equal(sent.length, 2);
    assert.equal(sent[1][0].kind, 'kuma-recovery');
    assert.equal(loadAlertState(dir).kuma.confirmedUnreachable, false);
  });

  it('does not re-alert after restart and still sends a missed recovery', async () => {
    const sent = [];
    const dir = process.env.STATUS_DATA_DIR;
    let status = 0;
    const fetchSnapshot = async () => snapshot([monitor(1, 'Europe', status)]);
    const sendAlert = async (events) => sent.push(events);
    const config = enabledConfig({ failedChecks: 2, realertMinutes: 60 });

    await runAlertCycle({ now: DOWN_AT, dir, fetchSnapshot, sendAlert, config });
    await runAlertCycle({ now: LATER, dir, fetchSnapshot, sendAlert, config });
    assert.equal(sent.length, 1);

    const persisted = loadAlertState(dir);
    assert.equal(persisted.monitors['1'].confirmedDown, true);
    assert.ok(persisted.monitors['1'].lastAlerted);

    await runAlertCycle({ now: LATER + 5 * 60 * 1000, dir, fetchSnapshot, sendAlert, config });
    assert.equal(sent.length, 1);

    status = 1;
    await runAlertCycle({ now: RECOVER_AT, dir, fetchSnapshot, sendAlert, config });
    assert.equal(sent.length, 2);
    assert.equal(sent[1][0].kind, 'recovery');
    assert.equal(loadAlertState(dir).monitors['1'].confirmedDown, false);
  });

  it('retries a failed send on the next cycle without losing state', async () => {
    const sent = [];
    const dir = process.env.STATUS_DATA_DIR;
    let fail = true;
    const options = {
      dir,
      fetchSnapshot: async () => snapshot([monitor(1, 'Europe', 0)]),
      sendAlert: async (events) => {
        if (fail) {
          throw new Error('Teams webhook returned HTTP 500');
        }
        sent.push(events);
      },
      config: enabledConfig(),
    };

    await runAlertCycle({ ...options, now: DOWN_AT });
    const failed = await runAlertCycle({ ...options, now: LATER });
    assert.equal(failed.sent, false);
    assert.equal(loadAlertState(dir).monitors['1'].confirmedDown, true);
    assert.equal(loadAlertState(dir).pending.length, 1);

    fail = false;
    const retried = await runAlertCycle({ ...options, now: LATER + 1000 });
    assert.equal(retried.sent, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0].kind, 'down');
    assert.equal(loadAlertState(dir).pending.length, 0);
  });

  it('batches events from one check into one message', async () => {
    const sent = [];
    const dir = process.env.STATUS_DATA_DIR;
    const options = {
      dir,
      fetchSnapshot: async () => snapshot([
        monitor(1, 'Europe', 0),
        monitor(2, 'Australia', 0),
      ]),
      sendAlert: async (events) => sent.push(events),
      config: enabledConfig(),
    };

    await runAlertCycle({ ...options, now: DOWN_AT });
    await runAlertCycle({ ...options, now: LATER });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].length, 2);
    const payload = buildTeamsPayload(sent[0]);
    assert.equal(payload.type, 'message');
    assert.equal(payload.attachments[0].contentType, 'application/vnd.microsoft.card.adaptive');
    assert.equal(payload.attachments[0].content.type, 'AdaptiveCard');
    assert.equal(payload.attachments[0].content.body.length, 2);
  });

  it('formats timestamps in UTC by default', () => {
    assert.equal(formatAlertTime(DOWN_AT), '21 Dec, 08:28 UTC');
    assert.equal(
      formatAlertLine({ kind: 'down', name: 'Europe', at: DOWN_AT }),
      '🔴 ProcessPro down: Europe (21 Dec, 08:28 UTC) https://status.processpro.io/'
    );
    const payload = buildTeamsPayload([
      { kind: 'recovery', name: 'Europe', at: RECOVER_AT },
    ]);
    assert.equal(
      payload.attachments[0].content.body[0].text,
      '✅ Recovered: Europe (21 Dec, 08:52 UTC) https://status.processpro.io/'
    );
  });

  it('formats timestamps in Pacific/Auckland with the daylight saving label', () => {
    assert.equal(formatAlertTime(DOWN_AT, 'Pacific/Auckland'), '21 Dec, 21:28 NZDT');
    assert.equal(
      formatAlertLine({ kind: 'down', name: 'Europe', at: DOWN_AT }, 'Pacific/Auckland'),
      '🔴 ProcessPro down: Europe (21 Dec, 21:28 NZDT) https://status.processpro.io/'
    );
    const winter = Date.parse('2026-07-21T08:28:00Z');
    assert.equal(formatAlertTime(winter, 'Pacific/Auckland'), '21 Jul, 20:28 NZST');
    const payload = buildTeamsPayload([
      { kind: 'recovery', name: 'Europe', at: RECOVER_AT },
    ], { timeZone: 'Pacific/Auckland' });
    assert.equal(
      payload.attachments[0].content.body[0].text,
      '✅ Recovered: Europe (21 Dec, 21:52 NZDT) https://status.processpro.io/'
    );
  });

  it('uses a GMT offset label when the zone has no short name', () => {
    assert.equal(formatAlertTime(DOWN_AT, 'Asia/Kolkata'), '21 Dec, 13:58 GMT+5:30');
  });

  it('falls back to UTC for an invalid time zone and logs it once', () => {
    resetTimeZoneLogging();
    const logs = [];
    const original = console.log;
    console.log = (line) => logs.push(String(line));
    try {
      assert.equal(formatAlertTime(DOWN_AT, 'Not/AZone'), '21 Dec, 08:28 UTC');
      assert.equal(
        formatAlertLine({ kind: 'down', name: 'Europe', at: DOWN_AT }, 'Not/AZone'),
        '🔴 ProcessPro down: Europe (21 Dec, 08:28 UTC) https://status.processpro.io/'
      );
    } finally {
      console.log = original;
    }
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Not\/AZone/);
    assert.match(logs[0], /using UTC/);
  });

  it('posts the Adaptive Card payload with a timeout and never needs a real webhook', async () => {
    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push({ url, options });
      return { ok: true, status: 202 };
    };
    await postTeamsAlert('https://example.invalid/hook', [
      { kind: 'down', name: 'Europe', at: DOWN_AT },
    ], { timeoutMs: 25, fetchImpl });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.method, 'POST');
    assert.ok(calls[0].options.signal);
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.type, 'message');
    assert.equal(body.attachments[0].contentType, 'application/vnd.microsoft.card.adaptive');
  });

  it('redacts the webhook URL from error text', () => {
    const url = 'https://example.invalid/secret-hook';
    assert.equal(
      redactWebhook(`failed to POST ${url}`, url),
      'failed to POST [redacted]'
    );
  });

  it('stays disabled when the webhook URL is unset', async () => {
    const sent = [];
    const result = await runAlertCycle({
      now: DOWN_AT,
      dir: process.env.STATUS_DATA_DIR,
      fetchSnapshot: async () => snapshot([monitor(1, 'Europe', 0)]),
      sendAlert: async (events) => sent.push(events),
      config: { webhookUrl: '', enabled: 'true', failedChecks: 2 },
    });
    assert.equal(result.disabled, true);
    assert.equal(sent.length, 0);
  });
});
