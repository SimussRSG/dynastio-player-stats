import { EditionGuard } from './edition-guard.mjs';

const EMERALD_COLOR = 0x10b981;

/**
 * Formats seconds into human-readable uptime (e.g. `2d 4h 15m`).
 * @param {number} uptimeSec
 * @returns {string}
 */
export function formatUptime(uptimeSec) {
  const total = Math.max(0, Math.floor(Number(uptimeSec) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;

  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

/**
 * Builds a Discord webhook embed payload for a Dynast.io server snapshot.
 * @param {object} snapshot
 * @param {object[]} [leaderboard=[]]
 * @returns {object}
 */
export function buildDiscordPayload(snapshot, leaderboard = []) {
  const label = snapshot.label || 'Dynast.io Server';
  const online = snapshot.online ?? 0;
  const maxPlayers = snapshot.max_players ?? 0;
  const topPlayerText = snapshot.top_player
    ? `${snapshot.top_player.name} (${snapshot.top_player.score})`
    : 'None';

  const fields = [
    {
      name: 'Players',
      value: `${online} / ${maxPlayers}`,
      inline: true,
    },
    {
      name: 'Uptime',
      value: formatUptime(snapshot.uptime_sec),
      inline: true,
    },
    {
      name: 'Top Player',
      value: topPlayerText,
      inline: true,
    },
  ];

  if (Array.isArray(leaderboard) && leaderboard.length > 0) {
    const lines = leaderboard
      .slice(0, 5)
      .map((entry) => `**#${entry.rank}** ${entry.name} — ${entry.best_score}`);
    fields.push({
      name: 'Leaderboard (Top 5)',
      value: lines.join('\n'),
      inline: false,
    });
  }

  return {
    embeds: [
      {
        title: `${label} — Live Stats`,
        color: EMERALD_COLOR,
        fields,
        footer: { text: 'dynastio-player-stats' },
        timestamp: snapshot.updated_at || new Date().toISOString(),
      },
    ],
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parses Retry-After delay in milliseconds from a Discord 429 response.
 * @param {Response} res
 * @returns {Promise<number>}
 */
async function extractRetryAfterMs(res) {
  const headerVal = res.headers?.get?.('retry-after');
  if (headerVal !== null && headerVal !== undefined) {
    const parsed = Number(headerVal);
    if (Number.isFinite(parsed) && parsed >= 0) {
      // Discord Retry-After header is in seconds (can be float)
      return Math.ceil(parsed * 1000);
    }
  }

  try {
    const body = await res.json();
    if (body && Number.isFinite(Number(body.retry_after))) {
      return Math.ceil(Number(body.retry_after) * 1000);
    }
  } catch {
    // Ignore JSON parse errors on 429 body
  }

  return 1000;
}

/**
 * Discord Webhook publisher with persistent message PATCH support,
 * HTTP 429 Retry-After handling, and EditionGuard integration (`stats.webhooks`).
 */
export class DiscordWebhookPublisher {
  /**
   * @param {object} [options]
   * @param {string} [options.webhookUrl]
   * @param {string} [options.messageId]
   * @param {boolean} [options.enabled=true]
   * @param {EditionGuard} [options.editionGuard]
   * @param {import('./store.mjs').StatsStore} [options.store]
   * @param {number} [options.maxRetries=3]
   * @param {number} [options.timeoutMs=8000]
   * @param {typeof fetch} [options.fetchImpl]
   * @param {(ms: number) => Promise<void>} [options.sleepImpl]
   */
  constructor(options = {}) {
    this.webhookUrl = String(options.webhookUrl || '').trim().replace(/\/+$/, '');
    this.messageId = options.messageId || null;
    this.enabled = options.enabled !== false;
    this.editionGuard = options.editionGuard || new EditionGuard({ edition: 'free' });
    this.store = options.store || null;
    this.maxRetries = Number.isInteger(options.maxRetries) && options.maxRetries >= 0
      ? options.maxRetries
      : 3;
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 8000;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.sleepImpl = options.sleepImpl || defaultSleep;
  }

  _getCurrentMessageId() {
    if (this.messageId) return this.messageId;
    if (this.store) return this.store.getWebhookMessageId();
    return null;
  }

  _saveMessageId(id) {
    this.messageId = id;
    if (this.store) {
      this.store.setWebhookMessageId(id);
    }
  }

  async _sendWithRetry(url, method, payload) {
    let attempts = 0;

    while (true) {
      attempts += 1;
      const res = await this.fetchImpl(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.status === 429 && attempts <= this.maxRetries) {
        const retryMs = await extractRetryAfterMs(res);
        await this.sleepImpl(Math.min(retryMs, 30000));
        continue;
      }

      return { res, attempts };
    }
  }

  /**
   * Publishes or edits the persistent Discord status message.
   * @param {object} snapshot
   * @param {object[]} [leaderboard=[]]
   * @returns {Promise<object>}
   */
  async publish(snapshot, leaderboard = []) {
    if (!this.enabled || !this.webhookUrl) {
      return { ok: false, skipped: true, reason: 'not_configured' };
    }

    if (!this.editionGuard.hasFeature('stats.webhooks')) {
      return {
        ok: false,
        skipped: true,
        reason: 'feature_locked',
        feature: 'stats.webhooks',
      };
    }

    const payload = buildDiscordPayload(snapshot, leaderboard);
    const existingId = this._getCurrentMessageId();

    if (existingId) {
      const patchUrl = `${this.webhookUrl}/messages/${encodeURIComponent(existingId)}`;
      const { res, attempts } = await this._sendWithRetry(patchUrl, 'PATCH', payload);

      if (res.ok) {
        return {
          ok: true,
          mode: 'edit',
          message_id: existingId,
          attempts,
        };
      }

      // If the persistent message was deleted in Discord, fall through to create a new one
      if (res.status !== 404) {
        return {
          ok: false,
          mode: 'edit',
          status: res.status,
          attempts,
        };
      }
    }

    const createUrl = this.webhookUrl.includes('?')
      ? `${this.webhookUrl}&wait=true`
      : `${this.webhookUrl}?wait=true`;

    const { res, attempts } = await this._sendWithRetry(createUrl, 'POST', payload);
    if (!res.ok) {
      return {
        ok: false,
        mode: 'create',
        status: res.status,
        attempts,
      };
    }

    let createdId = null;
    try {
      const data = await res.json();
      if (data && data.id) {
        createdId = String(data.id);
        this._saveMessageId(createdId);
      }
    } catch {
      // Webhook may return 204 if wait=true is ignored by a proxy
    }

    return {
      ok: true,
      mode: 'create',
      message_id: createdId,
      attempts,
    };
  }
}
