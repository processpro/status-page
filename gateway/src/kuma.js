'use strict';

const { config } = require('./config');

let cache = { at: 0, value: null };

function parseKumaTime(value) {
  if (!value) {
    return null;
  }
  const iso = String(value).replace(' ', 'T').replace(/Z$/, '') + 'Z';
  const time = Date.parse(iso);
  return Number.isNaN(time) ? null : time;
}

function latestBeatStatus(beatList) {
  let latestStatus = null;
  let latestTime = -Infinity;
  for (const beat of beatList || []) {
    if (beat == null || beat.status === undefined || beat.status === null) {
      continue;
    }
    const time = parseKumaTime(beat.time);
    if (time != null) {
      if (time >= latestTime) {
        latestTime = time;
        latestStatus = Number(beat.status);
      }
    } else if (latestStatus == null) {
      latestStatus = Number(beat.status);
    }
  }
  if (latestStatus == null && beatList && beatList.length) {
    const last = beatList[beatList.length - 1];
    if (last && last.status !== undefined && last.status !== null) {
      latestStatus = Number(last.status);
    }
  }
  return Number.isFinite(latestStatus) ? latestStatus : null;
}

async function fetchKumaSnapshot(now = Date.now(), options = {}) {
  const bypassCache = options === true || Boolean(options && options.bypassCache);
  if (!bypassCache && cache.value && now - cache.at < 20000) {
    return cache.value;
  }
  const base = config.kumaUpstream.replace(/\/$/, '');
  const [pageResponse, beatResponse] = await Promise.all([
    fetch(`${base}/api/status-page/default`, { signal: AbortSignal.timeout(8000) }),
    fetch(`${base}/api/status-page/heartbeat/default`, { signal: AbortSignal.timeout(8000) }),
  ]);
  if (!pageResponse.ok || !beatResponse.ok) {
    throw new Error('Uptime Kuma status API did not respond.');
  }
  const page = await pageResponse.json();
  const beats = await beatResponse.json();
  const monitors = [];
  for (const group of page.publicGroupList || []) {
    for (const monitor of group.monitorList || []) {
      const beatList = (beats.heartbeatList && beats.heartbeatList[monitor.id]) || [];
      const samples = beatList
        .map((beat) => ({
          t: parseKumaTime(beat.time),
          ok: beat.status === 1 ? 1 : 0,
          status: beat.status,
          ms: beat.ping ?? null,
          code: null,
        }))
        .filter((sample) => sample.t);
      const uptimeKey = `${monitor.id}_24`;
      monitors.push({
        id: String(monitor.id),
        name: monitor.name,
        type: monitor.type,
        groupName: String(group.name || '').trim(),
        samples,
        latestStatus: latestBeatStatus(beatList),
        uptime24: beats.uptimeList ? beats.uptimeList[uptimeKey] : null,
        url: monitor.url || '',
      });
    }
  }
  cache = { at: now, value: { monitors, fetchedAt: new Date(now).toISOString() } };
  return cache.value;
}

function kumaMonitor(snapshot, id) {
  if (!snapshot) {
    return null;
  }
  return snapshot.monitors.find((monitor) => monitor.id === String(id)) || null;
}

module.exports = {
  fetchKumaSnapshot,
  kumaMonitor,
  latestBeatStatus,
  parseKumaTime,
};
