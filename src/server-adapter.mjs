import { calculateUptimeSec, normalizeTopPlayer } from './announcement-client.mjs';

/**
 * Normalizes a local Dynast.io server HTTP state payload.
 * @param {object} payload
 * @param {number} [nowMs=Date.now()]
 * @returns {object | null}
 */
export function parseLocalServerPayload(payload, nowMs = Date.now()) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const hasKnownField = (
    payload.client_count !== undefined
    || payload.online !== undefined
    || payload.connections_limit !== undefined
    || payload.max_players !== undefined
    || payload.players !== undefined
    || payload.label !== undefined
    || payload.top_player !== undefined
  );

  if (!hasKnownField) {
    return null;
  }

  const players = Array.isArray(payload.players)
    ? payload.players
        .filter((p) => p && typeof p === 'object' && String(p.name ?? p.nickname ?? '').trim() !== '')
        .map((p) => ({
          name: String(p.name ?? p.nickname).trim(),
          score: Number.isFinite(Number(p.score ?? 0)) ? Math.max(0, Math.floor(Number(p.score ?? 0))) : 0,
        }))
    : [];

  const onlineRaw = payload.client_count ?? payload.online ?? (players.length > 0 ? players.length : undefined);
  const maxRaw = payload.connections_limit ?? payload.max_players;

  let topPlayer = normalizeTopPlayer(payload);
  if (!topPlayer && players.length > 0) {
    const sorted = [...players].sort((a, b) => b.score - a.score);
    topPlayer = { name: sorted[0].name, score: sorted[0].score };
  }

  return {
    online: onlineRaw !== undefined && Number.isFinite(Number(onlineRaw))
      ? Math.max(0, Math.floor(Number(onlineRaw)))
      : null,
    max_players: maxRaw !== undefined && Number.isFinite(Number(maxRaw))
      ? Math.max(0, Math.floor(Number(maxRaw)))
      : null,
    label: typeof payload.label === 'string' && payload.label.trim()
      ? payload.label.trim()
      : null,
    uptime_sec: (payload.uptime !== undefined || payload.uptime_sec !== undefined || payload.created_at !== undefined)
      ? calculateUptimeSec(payload, nowMs)
      : null,
    top_player: topPlayer,
    players,
    source: 'local',
    updated_at: new Date(nowMs).toISOString(),
  };
}

/**
 * Merges announcement snapshot with optional local server state.
 * Gracefully falls back to announcement data when local state is unavailable or partial.
 * @param {object | null} announcementSnap
 * @param {object | null} localSnap
 * @param {number} [nowMs=Date.now()]
 * @returns {object | null}
 */
export function mergeSnapshots(announcementSnap, localSnap, nowMs = Date.now()) {
  if (!announcementSnap && !localSnap) return null;

  if (!localSnap) {
    return {
      ...announcementSnap,
      updated_at: announcementSnap.updated_at || new Date(nowMs).toISOString(),
    };
  }

  if (!announcementSnap) {
    return {
      online: localSnap.online ?? 0,
      max_players: localSnap.max_players ?? 0,
      label: localSnap.label ?? '',
      domain: '',
      uptime_sec: localSnap.uptime_sec ?? 0,
      top_player: localSnap.top_player ?? null,
      players: localSnap.players || [],
      source: 'local',
      updated_at: localSnap.updated_at || new Date(nowMs).toISOString(),
    };
  }

  const players = localSnap.players && localSnap.players.length > 0
    ? localSnap.players
    : (announcementSnap.players || []);

  return {
    online: localSnap.online ?? announcementSnap.online ?? 0,
    max_players: localSnap.max_players ?? announcementSnap.max_players ?? 0,
    label: localSnap.label || announcementSnap.label || '',
    domain: announcementSnap.domain || '',
    uptime_sec: localSnap.uptime_sec ?? announcementSnap.uptime_sec ?? 0,
    top_player: localSnap.top_player || announcementSnap.top_player || null,
    players,
    source: 'merged',
    updated_at: new Date(nowMs).toISOString(),
  };
}

/**
 * Optional local Dynast.io server HTTP adapter (`DYNASTIO_API_URL`).
 * Probes `/server_state` and `/` with graceful fallback returning `null` on failure.
 */
export class ServerAdapter {
  /**
   * @param {object} [options]
   * @param {string} [options.apiUrl]
   * @param {number} [options.timeoutMs=4000]
   * @param {typeof fetch} [options.fetchImpl]
   */
  constructor(options = {}) {
    this.apiUrl = String(options.apiUrl || '').trim().replace(/\/+$/, '');
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 4000;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
  }

  isConfigured() {
    return this.apiUrl.length > 0;
  }

  /**
   * @param {number} [nowMs=Date.now()]
   * @returns {Promise<object | null>}
   */
  async fetchLocalState(nowMs = Date.now()) {
    if (!this.isConfigured()) return null;

    const candidates = this.apiUrl.endsWith('/server_state')
      ? [this.apiUrl]
      : [`${this.apiUrl}/server_state`, `${this.apiUrl}/`];

    for (const url of candidates) {
      try {
        const res = await this.fetchImpl(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) continue;

        const payload = await res.json();
        const parsed = parseLocalServerPayload(payload, nowMs);
        if (parsed) {
          return parsed;
        }
      } catch {
        // Graceful fallback to next candidate or announcement data
      }
    }

    return null;
  }
}
