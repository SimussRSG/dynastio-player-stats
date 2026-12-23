export const DEFAULT_ANNOUNCEMENT_URLS = Object.freeze([
  'https://announcement-silicon-valley-0-alpaca.dynast.cloud/all',
  'https://announcement-amsterdam-0-alpaca.dynast.cloud/all',
]);

/**
 * Strips protocol, path, and optional port from a domain/host string for comparison.
 * @param {string} value
 * @returns {string}
 */
export function normalizeDomain(value) {
  if (!value || typeof value !== 'string') return '';
  let cleaned = value.trim().toLowerCase();
  cleaned = cleaned.replace(/^[a-z]+:\/\//i, '');
  cleaned = cleaned.split('/')[0] || '';
  cleaned = cleaned.split(':')[0] || '';
  return cleaned;
}

/**
 * Normalizes announcement responses from Dynast.io endpoints.
 * Supports both array responses and keyed object / wrapper formats.
 * @param {unknown} payload
 * @returns {object[]}
 */
export function normalizeAnnouncementPayload(payload) {
  if (!payload) return [];

  if (Array.isArray(payload)) {
    return payload.filter((item) => item && typeof item === 'object');
  }

  if (typeof payload === 'object') {
    if (Array.isArray(payload.servers)) {
      return payload.servers.filter((item) => item && typeof item === 'object');
    }
    if (Array.isArray(payload.data)) {
      return payload.data.filter((item) => item && typeof item === 'object');
    }
    if (payload.servers && typeof payload.servers === 'object') {
      return normalizeAnnouncementPayload(payload.servers);
    }
    if (payload.data && typeof payload.data === 'object') {
      return normalizeAnnouncementPayload(payload.data);
    }

    // Keyed object format: { "<id>": { label, client_count, ... }, ... }
    const entries = [];
    for (const [key, val] of Object.entries(payload)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        entries.push({ _key: key, ...val });
      }
    }
    return entries;
  }

  return [];
}

/**
 * Calculates server uptime in whole seconds from `uptime`, `uptime_sec`, or `created_at`.
 * @param {object} entry
 * @param {number} [nowMs=Date.now()]
 * @returns {number}
 */
export function calculateUptimeSec(entry, nowMs = Date.now()) {
  if (!entry || typeof entry !== 'object') return 0;

  const direct = entry.uptime_sec ?? entry.uptime;
  if (typeof direct === 'number' && Number.isFinite(direct) && direct >= 0) {
    return Math.floor(direct);
  }
  if (typeof direct === 'string' && direct.trim() !== '') {
    const parsed = Number(direct);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }

  const created = entry.created_at ?? entry.createdAt ?? entry.started_at;
  if (created !== undefined && created !== null && created !== '') {
    let createdMs = NaN;
    if (typeof created === 'number' && Number.isFinite(created)) {
      createdMs = created < 1e12 ? created * 1000 : created;
    } else if (typeof created === 'string') {
      const trimmed = created.trim();
      const asNum = Number(trimmed);
      if (trimmed !== '' && Number.isFinite(asNum)) {
        createdMs = asNum < 1e12 ? asNum * 1000 : asNum;
      } else {
        createdMs = Date.parse(trimmed);
      }
    }
    if (Number.isFinite(createdMs)) {
      return Math.max(0, Math.floor((nowMs - createdMs) / 1000));
    }
  }

  return 0;
}

/**
 * Extracts normalized `{ name, score }` from a Dynast.io server entry.
 * @param {object} entry
 * @returns {{ name: string, score: number } | null}
 */
export function normalizeTopPlayer(entry) {
  if (!entry || typeof entry !== 'object') return null;

  const raw = entry.top_player ?? entry.topPlayer ?? null;
  if (raw && typeof raw === 'object') {
    const name = String(raw.name ?? raw.nickname ?? raw.player ?? '').trim();
    const scoreNum = Number(raw.score ?? raw.points ?? 0);
    if (!name) return null;
    return {
      name,
      score: Number.isFinite(scoreNum) ? Math.max(0, Math.floor(scoreNum)) : 0,
    };
  }

  if (typeof raw === 'string' && raw.trim()) {
    const scoreNum = Number(entry.top_player_score ?? entry.top_score ?? 0);
    return {
      name: raw.trim(),
      score: Number.isFinite(scoreNum) ? Math.max(0, Math.floor(scoreNum)) : 0,
    };
  }

  if (typeof entry.top_player_name === 'string' && entry.top_player_name.trim()) {
    const scoreNum = Number(entry.top_player_score ?? 0);
    return {
      name: entry.top_player_name.trim(),
      score: Number.isFinite(scoreNum) ? Math.max(0, Math.floor(scoreNum)) : 0,
    };
  }

  return null;
}

/**
 * Matches a server entry by `serverLabel` or `serverDomain`.
 * @param {object[]} servers
 * @param {{ serverLabel?: string, serverDomain?: string }} criteria
 * @returns {object | null}
 */
export function matchServer(servers, criteria = {}) {
  if (!Array.isArray(servers) || servers.length === 0) return null;

  const targetLabel = String(criteria.serverLabel || '').trim().toLowerCase();
  const targetDomain = normalizeDomain(criteria.serverDomain || '');

  if (!targetLabel && !targetDomain) {
    return servers[0];
  }

  for (const srv of servers) {
    const srvLabel = String(srv.label ?? srv.name ?? '').trim().toLowerCase();
    const srvDomains = [
      srv.domain,
      srv.host,
      srv.address,
      srv.url,
      srv.ip,
    ]
      .filter((v) => typeof v === 'string' && v.trim() !== '')
      .map((v) => normalizeDomain(v));

    if (targetLabel && srvLabel && srvLabel === targetLabel) {
      return srv;
    }
    if (targetDomain && srvDomains.includes(targetDomain)) {
      return srv;
    }
  }

  return null;
}

/**
 * Parses a raw Dynast.io announcement server object into a normalized stats snapshot.
 * @param {object} entry
 * @param {number} [nowMs=Date.now()]
 * @returns {object}
 */
export function parseServerEntry(entry, nowMs = Date.now()) {
  const onlineRaw = Number(entry.client_count ?? entry.clients_count ?? entry.online ?? 0);
  const maxRaw = Number(entry.connections_limit ?? entry.max_players ?? entry.max_clients ?? 0);
  const players = Array.isArray(entry.players)
    ? entry.players
        .filter((p) => p && typeof p === 'object' && String(p.name ?? p.nickname ?? '').trim() !== '')
        .map((p) => ({
          name: String(p.name ?? p.nickname).trim(),
          score: Number.isFinite(Number(p.score ?? 0)) ? Math.max(0, Math.floor(Number(p.score ?? 0))) : 0,
        }))
    : [];

  return {
    online: Number.isFinite(onlineRaw) ? Math.max(0, Math.floor(onlineRaw)) : 0,
    max_players: Number.isFinite(maxRaw) ? Math.max(0, Math.floor(maxRaw)) : 0,
    label: String(entry.label ?? entry.name ?? '').trim(),
    domain: String(entry.domain ?? entry.host ?? entry.address ?? '').trim(),
    uptime_sec: calculateUptimeSec(entry, nowMs),
    top_player: normalizeTopPlayer(entry),
    players,
    source: 'announcement',
    updated_at: new Date(nowMs).toISOString(),
  };
}

/**
 * Client for confirmed Dynast.io announcement endpoints.
 */
export class AnnouncementClient {
  /**
   * @param {object} [options]
   * @param {string[]} [options.urls]
   * @param {string} [options.serverLabel]
   * @param {string} [options.serverDomain]
   * @param {number} [options.timeoutMs=8000]
   * @param {typeof fetch} [options.fetchImpl]
   */
  constructor(options = {}) {
    this.urls = Array.isArray(options.urls) && options.urls.length > 0
      ? options.urls
      : [...DEFAULT_ANNOUNCEMENT_URLS];
    this.serverLabel = options.serverLabel || '';
    this.serverDomain = options.serverDomain || '';
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 8000;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
  }

  /**
   * Queries announcement endpoints in order and returns the first matched server snapshot.
   * @param {number} [nowMs=Date.now()]
   * @returns {Promise<object | null>}
   */
  async fetchSnapshot(nowMs = Date.now()) {
    const errors = [];

    for (const url of this.urls) {
      try {
        const res = await this.fetchImpl(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (!res.ok) {
          errors.push(`${url}: HTTP ${res.status}`);
          continue;
        }

        const payload = await res.json();
        const servers = normalizeAnnouncementPayload(payload);
        const matched = matchServer(servers, {
          serverLabel: this.serverLabel,
          serverDomain: this.serverDomain,
        });

        if (matched) {
          return parseServerEntry(matched, nowMs);
        }
      } catch (err) {
        errors.push(`${url}: ${err.message}`);
      }
    }

    if (errors.length === this.urls.length && errors.length > 0) {
      const error = new Error(`All announcement endpoints failed: ${errors.join('; ')}`);
      error.code = 'ANNOUNCEMENT_UNAVAILABLE';
      throw error;
    }

    return null;
  }
}
