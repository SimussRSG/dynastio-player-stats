import http from 'node:http';
import crypto from 'node:crypto';
import { AnnouncementClient } from './announcement-client.mjs';
import { ServerAdapter, mergeSnapshots } from './server-adapter.mjs';
import { StatsStore } from './store.mjs';
import { EditionGuard } from './edition-guard.mjs';
import { DiscordWebhookPublisher } from './webhook.mjs';

export const SERVICE_NAME = 'dynastio-player-stats';
export const SERVICE_VERSION = '1.0.0';
export const DEFAULT_PORT = 3101;
const MAX_BODY_BYTES = 256 * 1024;

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function safeSecretEqual(expected, provided) {
  if (typeof expected !== 'string' || typeof provided !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Creates the dynastio-player-stats HTTP server and wired components.
 * @param {object} [options]
 */
export function createStatsServer(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = options.port !== undefined ? Number(options.port) : DEFAULT_PORT;
  const statsSecret = String(options.statsSecret || '').trim();

  const editionGuard = options.editionGuard || new EditionGuard({
    edition: options.edition || 'free',
    features: options.features,
  });

  const store = options.store || new StatsStore({
    filePath: options.dataFile,
    retentionHours: options.retentionHours,
    maxHistoryPoints: options.maxHistoryPoints,
  });

  const announcementClient = options.announcementClient || new AnnouncementClient({
    urls: options.announcementUrls,
    serverLabel: options.serverLabel,
    serverDomain: options.serverDomain,
    timeoutMs: options.announcementTimeoutMs,
    fetchImpl: options.fetchImpl,
  });

  const serverAdapter = options.serverAdapter || new ServerAdapter({
    apiUrl: options.dynastioApiUrl,
    timeoutMs: options.localTimeoutMs,
    fetchImpl: options.fetchImpl,
  });

  const webhook = options.webhook || new DiscordWebhookPublisher({
    webhookUrl: options.discordWebhookUrl,
    messageId: options.discordMessageId,
    enabled: options.discordWebhookEnabled !== false,
    editionGuard,
    store,
    maxRetries: options.webhookMaxRetries,
    timeoutMs: options.webhookTimeoutMs,
    fetchImpl: options.fetchImpl,
    sleepImpl: options.sleepImpl,
  });

  /**
   * Executes a live poll against announcement endpoints + optional local server adapter,
   * updates the store, and publishes to Discord webhook if enabled & licensed.
   */
  async function pollNow(nowMs = Date.now()) {
    let announcementSnap = null;
    let announcementErr = null;

    const [annResult, localSnap] = await Promise.all([
      announcementClient.fetchSnapshot(nowMs).catch((err) => {
        announcementErr = err;
        return null;
      }),
      serverAdapter.fetchLocalState(nowMs).catch(() => null),
    ]);

    announcementSnap = annResult;
    const merged = mergeSnapshots(announcementSnap, localSnap, nowMs);

    if (!merged) {
      if (announcementErr) {
        throw announcementErr;
      }
      return {
        ok: false,
        error: 'Target server not found in announcement endpoints',
      };
    }

    const saved = store.recordSnapshot(merged, nowMs);
    const leaderboard = store.getLeaderboard(5);
    const webhookResult = await webhook.publish(saved, leaderboard);

    return {
      ok: true,
      snapshot: saved,
      webhook: webhookResult,
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = reqUrl.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // GET /health
      if (pathname === '/health') {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
        });
        return;
      }

      // GET /api/v1/stats/current
      if (pathname === '/api/v1/stats/current') {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' });
          return;
        }
        const current = store.getCurrent();
        sendJson(res, 200, {
          ok: true,
          online: current.online,
          max_players: current.max_players,
          label: current.label,
          uptime_sec: current.uptime_sec,
          top_player: current.top_player,
          players: current.players,
          updated_at: current.updated_at,
        });
        return;
      }

      // GET /api/v1/stats/leaderboard?limit=10
      if (pathname === '/api/v1/stats/leaderboard') {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' });
          return;
        }
        const limitParam = reqUrl.searchParams.get('limit');
        const limit = limitParam !== null ? Number(limitParam) : 10;
        const leaderboard = store.getLeaderboard(limit);
        sendJson(res, 200, {
          ok: true,
          leaderboard,
        });
        return;
      }

      // GET /api/v1/stats/history?hours=24
      if (pathname === '/api/v1/stats/history') {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' });
          return;
        }
        const hoursParam = reqUrl.searchParams.get('hours');
        const hours = hoursParam !== null ? Number(hoursParam) : 24;
        const points = store.getHistory(hours);
        sendJson(res, 200, {
          ok: true,
          points,
        });
        return;
      }

      // POST /api/v1/stats/poll
      if (pathname === '/api/v1/stats/poll') {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' });
          return;
        }
        const result = await pollNow();
        if (!result.ok) {
          sendJson(res, 404, result);
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      // POST /api/v1/stats/ingest
      if (pathname === '/api/v1/stats/ingest') {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' });
          return;
        }
        if (statsSecret) {
          const provided = String(req.headers['x-stats-secret'] || '');
          if (!safeSecretEqual(statsSecret, provided)) {
            sendJson(res, 401, { ok: false, error: 'Unauthorized' });
            return;
          }
        }

        const body = await readJsonBody(req);
        const hasValidField = (
          body.online !== undefined
          || body.max_players !== undefined
          || body.players !== undefined
          || body.top_player !== undefined
          || body.label !== undefined
        );
        if (!hasValidField) {
          sendJson(res, 400, { ok: false, error: 'At least one snapshot field is required' });
          return;
        }

        const saved = store.recordSnapshot(body);
        const webhookResult = body.publish_webhook === true
          ? await webhook.publish(saved, store.getLeaderboard(5))
          : { ok: false, skipped: true, reason: 'not_requested' };

        sendJson(res, 200, {
          ok: true,
          snapshot: saved,
          webhook: webhookResult,
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const status = err.statusCode || (err.code === 'ANNOUNCEMENT_UNAVAILABLE' ? 502 : 500);
      sendJson(res, status, {
        ok: false,
        error: err.message || 'Internal server error',
      });
    }
  });

  let pollTimer = null;

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        const addr = server.address();
        resolve({
          host: typeof addr === 'object' && addr ? addr.address : host,
          port: typeof addr === 'object' && addr ? addr.port : port,
        });
      });
    });
  }

  function startPolling(intervalMs) {
    const ms = Number(intervalMs);
    if (!Number.isFinite(ms) || ms <= 0) return;
    stopPolling();
    pollTimer = setInterval(() => {
      pollNow().catch((err) => {
        console.error(`[${SERVICE_NAME}] poll error: ${err.message}`);
      });
    }, ms);
    pollTimer.unref();
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function stop() {
    stopPolling();
    return new Promise((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  return {
    server,
    store,
    announcementClient,
    serverAdapter,
    webhook,
    editionGuard,
    pollNow,
    start,
    startPolling,
    stopPolling,
    stop,
  };
}
