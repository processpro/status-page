'use strict';

const STATUS_PAGE_URL = 'https://status.processpro.io/';

function formatSast(at) {
  const date = at instanceof Date ? at : new Date(at);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Johannesburg',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const value = (type) => parts.find((part) => part.type === type)?.value || '';
  return `${value('day')} ${value('month')}, ${value('hour')}:${value('minute')} SAST`;
}

function formatAlertLine(event) {
  const when = formatSast(event.at);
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

function buildTeamsPayload(events) {
  const lines = events.map((event) => formatAlertLine(event));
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

function redactWebhook(message, webhookUrl) {
  let text = String(message || '');
  if (webhookUrl) {
    text = text.split(webhookUrl).join('[redacted]');
  }
  return text.replace(/https?:\/\/[^\s]+/gi, (match) => (
    /webhook|logic\.azure|powerautomate|powerplatform/i.test(match) ? '[redacted]' : match
  ));
}

async function postTeamsAlert(webhookUrl, events, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const payload = buildTeamsPayload(events);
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

module.exports = {
  STATUS_PAGE_URL,
  buildTeamsPayload,
  formatAlertLine,
  formatSast,
  postTeamsAlert,
  redactWebhook,
};
