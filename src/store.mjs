import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT_RETENTION_HOURS = 168; // 7 days
const DEFAULT_MAX_HISTORY_POINTS = 10080; // 1 point/min for 7 days

function createEmptyState() {
  return {
    version: 1,
    updated_at: null,
    current: {
      online: 0,
      max_players: 0,
      label: '',
      uptime_sec: 0,
      top_player: null,
      players: [],
      updated_at: null,
    },
    history: [],
    players: {},
    webhook: {
      message_id: null,
      last_sent_at: null,
    },
  };
}

/**
 * Atomic JSON time-series history and leaderboard store (`data/stats.json`).
 */
export class StatsStore {
  /**
   * @param {object} [options]
   * @param {string} [options.filePath]
   * @param {number} [options.retentionHours=168]
   * @param {number} [options.maxHistoryPoints=10080]
   */
  constructor(options = {}) {
    this.filePath = options.filePath || path.join(process.cwd(), 'data', 'stats.json');
    this.retentionHours = Number(options.retentionHours) > 0
      ? Number(options.retentionHours)
      : DEFAULT_RETENTION_HOURS;
    this.maxHistoryPoints = Number(options.maxHistoryPoints) > 0
      ? Number(options.maxHistoryPoints)
      : DEFAULT_MAX_HISTORY_POINTS;
    this.state = this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) {
        return createEmptyState();
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const base = createEmptyState();
      return {
        ...base,
        ...parsed,
        current: { ...base.current, ...(parsed.current || {}) },
        history: Array.isArray(parsed.history) ? parsed.history : [],
        players: parsed.players && typeof parsed.players === 'object' ? parsed.players : {},
        webhook: { ...base.webhook, ...(parsed.webhook || {}) },
      };
    } catch {
      return createEmptyState();
    }
  }

  /**
   * Atomically persists store state using a temp file + rename.
   */
  save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpName = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    const serialized = JSON.stringify(this.state, null, 2);
    fs.writeFileSync(tmpName, serialized, 'utf8');
    fs.renameSync(tmpName, this.filePath);
  }

  /**
   * Updates player session & peak score stats.
   * @param {string} name
   * @param {number} score
   * @param {string} isoNow
   * @param {boolean} isTopPlayer
   */
  _upsertPlayer(name, score, isoNow, isTopPlayer) {
    const cleanName = String(name || '').trim();
    if (!cleanName) return;

    const key = cleanName.toLowerCase();
    const numericScore = Number.isFinite(Number(score)) ? Math.max(0, Math.floor(Number(score))) : 0;
    const existing = this.state.players[key];

    if (!existing) {
      this.state.players[key] = {
        name: cleanName,
        best_score: numericScore,
        last_score: numericScore,
        peak_seen_at: isoNow,
        last_seen_at: isoNow,
        sessions: 1,
        times_top_player: isTopPlayer ? 1 : 0,
      };
      return;
    }

    existing.name = cleanName;
    existing.last_score = numericScore;
    existing.last_seen_at = isoNow;
    existing.sessions = (existing.sessions || 0) + 1;
    if (isTopPlayer) {
      existing.times_top_player = (existing.times_top_player || 0) + 1;
    }
    if (numericScore >= (existing.best_score || 0)) {
      existing.best_score = numericScore;
      existing.peak_seen_at = isoNow;
    }
  }

  /**
   * Trims history points older than `retentionHours` or exceeding `maxHistoryPoints`.
   * @param {number} [nowMs=Date.now()]
   */
  trimHistory(nowMs = Date.now()) {
    const cutoffMs = nowMs - this.retentionHours * 3600 * 1000;
    this.state.history = this.state.history.filter((point) => {
      const tsMs = Date.parse(point.ts);
      return Number.isFinite(tsMs) && tsMs >= cutoffMs;
    });

    if (this.state.history.length > this.maxHistoryPoints) {
      this.state.history = this.state.history.slice(-this.maxHistoryPoints);
    }
  }

  /**
   * Records a new stats snapshot, updates history and player leaderboard, and saves atomically.
   * @param {object} snapshot
   * @param {number} [nowMs=Date.now()]
   * @returns {object}
   */
  recordSnapshot(snapshot, nowMs = Date.now()) {
    const isoNow = snapshot.updated_at || new Date(nowMs).toISOString();
    const online = Number.isFinite(Number(snapshot.online))
      ? Math.max(0, Math.floor(Number(snapshot.online)))
      : 0;
    const maxPlayers = Number.isFinite(Number(snapshot.max_players))
      ? Math.max(0, Math.floor(Number(snapshot.max_players)))
      : 0;
    const uptimeSec = Number.isFinite(Number(snapshot.uptime_sec))
      ? Math.max(0, Math.floor(Number(snapshot.uptime_sec)))
      : 0;
    const label = String(snapshot.label || this.state.current.label || '').trim();
    const players = Array.isArray(snapshot.players)
      ? snapshot.players
          .filter((p) => p && typeof p === 'object' && String(p.name || '').trim() !== '')
          .map((p) => ({
            name: String(p.name).trim(),
            score: Number.isFinite(Number(p.score)) ? Math.max(0, Math.floor(Number(p.score))) : 0,
          }))
      : [];

    let topPlayer = snapshot.top_player && typeof snapshot.top_player === 'object' && snapshot.top_player.name
      ? {
          name: String(snapshot.top_player.name).trim(),
          score: Number.isFinite(Number(snapshot.top_player.score))
            ? Math.max(0, Math.floor(Number(snapshot.top_player.score)))
            : 0,
        }
      : null;

    if (!topPlayer && players.length > 0) {
      const sorted = [...players].sort((a, b) => b.score - a.score);
      topPlayer = { name: sorted[0].name, score: sorted[0].score };
    }

    const normalized = {
      online,
      max_players: maxPlayers,
      label,
      uptime_sec: uptimeSec,
      top_player: topPlayer,
      players,
      updated_at: isoNow,
    };

    this.state.current = normalized;
    this.state.updated_at = isoNow;

    this.state.history.push({
      ts: isoNow,
      online,
      max_players: maxPlayers,
      top_player: topPlayer,
    });
    this.trimHistory(nowMs);

    const seenKeys = new Set();
    const topKey = topPlayer ? topPlayer.name.toLowerCase() : null;

    for (const player of players) {
      const key = player.name.toLowerCase();
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      this._upsertPlayer(player.name, player.score, isoNow, key === topKey);
    }

    if (topPlayer && !seenKeys.has(topKey)) {
      this._upsertPlayer(topPlayer.name, topPlayer.score, isoNow, true);
    }

    this.save();
    return normalized;
  }

  /**
   * Returns current snapshot.
   */
  getCurrent() {
    return { ...this.state.current };
  }

  /**
   * Returns sorted leaderboard entries.
   * @param {number} [limit=10]
   */
  getLeaderboard(limit = 10) {
    const clamped = Math.min(100, Math.max(1, Math.floor(Number(limit) || 10)));
    const entries = Object.values(this.state.players);

    entries.sort((a, b) => {
      if ((b.best_score || 0) !== (a.best_score || 0)) {
        return (b.best_score || 0) - (a.best_score || 0);
      }
      if ((b.times_top_player || 0) !== (a.times_top_player || 0)) {
        return (b.times_top_player || 0) - (a.times_top_player || 0);
      }
      if ((b.sessions || 0) !== (a.sessions || 0)) {
        return (b.sessions || 0) - (a.sessions || 0);
      }
      return String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' });
    });

    return entries.slice(0, clamped).map((entry, idx) => ({
      rank: idx + 1,
      name: entry.name,
      best_score: entry.best_score,
      last_score: entry.last_score,
      sessions: entry.sessions,
      times_top_player: entry.times_top_player,
      peak_seen_at: entry.peak_seen_at,
      last_seen_at: entry.last_seen_at,
    }));
  }

  /**
   * Returns history points within the last `hours` hours.
   * @param {number} [hours=24]
   * @param {number} [nowMs=Date.now()]
   */
  getHistory(hours = 24, nowMs = Date.now()) {
    const clampedHours = Math.min(720, Math.max(1, Number(hours) || 24));
    const cutoffMs = nowMs - clampedHours * 3600 * 1000;
    return this.state.history.filter((point) => {
      const tsMs = Date.parse(point.ts);
      return Number.isFinite(tsMs) && tsMs >= cutoffMs;
    });
  }

  getWebhookMessageId() {
    return this.state.webhook?.message_id || null;
  }

  setWebhookMessageId(messageId) {
    this.state.webhook = {
      message_id: messageId || null,
      last_sent_at: new Date().toISOString(),
    };
    this.save();
  }
}
