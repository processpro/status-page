'use strict';

const { config } = require('./config');

const STATUS_PAGE_URL = 'https://status.processpro.io/';
const DEFAULT_TIME_ZONE = 'UTC';

let invalidTimeZoneLogged = false;

function isValidTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
    return true;
  } catch {
    return false;
  }
}

// Returns a usable IANA zone: the requested one, else ALERT_TIME_ZONE, else UTC.
// An invalid zone falls back to UTC and is logged once.
function resolveTimeZone(requested) {
  const candidate = requested ?? config.alertTimeZone ?? DEFAULT_TIME_ZONE;
  const zone = String(candidate).trim();
  if (!zone) {
    return DEFAULT_TIME_ZONE;
  }
  if (isValidTimeZone(zone)) {
    return zone;
  }
  if (!invalidTimeZoneLogged) {
    invalidTimeZoneLogged = true;
    console.log(`Alert time zone "${zone}" is not a valid IANA time zone; using UTC.`);
  }
  return DEFAULT_TIME_ZONE;
}

function resetTimeZoneLogging() {
  invalidTimeZoneLogged = false;
}

function formatAlertTime(at, timeZone) {
  const zone = resolveTimeZone(timeZone);
  const date = at instanceof Date ? at : new Date(at);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const value = (type) => parts.find((part) => part.type === type)?.value || '';
  // en-NZ gives short names such as NZDT/NZST; zones without one come back as GMT+13 style.
  const label = new Intl.DateTimeFormat('en-NZ', {
    timeZone: zone,
    timeZoneName: 'short',
  })
    .formatToParts(date)
    .find((part) => part.type === 'timeZoneName')?.value || 'UTC';
  return `${value('day')} ${value('month')}, ${value('hour')}:${value('minute')} ${label}`;
}

function formatAlertLine(event, timeZone) {
  const when = formatAlertTime(event.at, timeZone);
  if (event.kind === 'recovery') {
    return `✅ Recovered: ${event.name} (${when}) ${STATUS_PAGE_URL}`;
  }
  if (event.kind === 'kuma-recovery') {
    return `✅ Recovered: Uptime Kuma (${when}) ${STATUS_PAGE_URL}`;
  }
  if (event.kind === 'kuma-down') {
    return `🔴 ProcessPro down: Uptime Kuma unreachable (${when}) ${STATUS_PAGE_URL}`;
  }
  return `🔴 ProcessPro down: ${event.name} (${when}) ${STATUS_PAGE_URL}`;
}

function buildTeamsPayload(events, { timeZone } = {}) {
  const zone = resolveTimeZone(timeZone);
  const lines = events.map((event) => formatAlertLine(event, zone));
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body: lines.map((text) => ({
            type: 'TextBlock',
            text,
            wrap: true,
          })),
        },
      },
    ],
  };
}

function buildTeamsLinesPayload(lines) {
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body: lines.map((line) => ({
            type: 'TextBlock',
            text: line.text,
            wrap: true,
            ...(line.bold ? { weight: 'Bolder' } : {}),
            ...(line.spacing ? { spacing: line.spacing } : {}),
          })),
        },
      },
    ],
  };
}

async function postTeamsPayload(webhookUrl, payload, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Teams webhook returned HTTP ${response.status}`);
  }
  return payload;
}

async function postTeamsLines(webhookUrl, lines, options = {}) {
  return postTeamsPayload(webhookUrl, buildTeamsLinesPayload(lines), options);
}

function redactWebhook(message, webhookUrl) {
  let text = String(message || '');
  if (webhookUrl) {
    text = text.split(webhookUrl).join('[redacted]');
  }
  return text.replace(/https?:\/\/[^\s]+/gi, (match) => (
    /webhook|logic\.azure|powerautomate|powerplatform/i.test(match) ? '[redacted]' : match
  ));
}

async function postTeamsAlert(webhookUrl, events, { timeoutMs = 8000, timeZone, fetchImpl = fetch } = {}) {
  return postTeamsPayload(webhookUrl, buildTeamsPayload(events, { timeZone }), { timeoutMs, fetchImpl });
}

module.exports = {
  STATUS_PAGE_URL,
  buildTeamsLinesPayload,
  buildTeamsPayload,
  formatAlertLine,
  formatAlertTime,
  postTeamsAlert,
  postTeamsLines,
  redactWebhook,
  resetTimeZoneLogging,
  resolveTimeZone,
};
