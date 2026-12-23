import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_ANNOUNCEMENT_URLS,
  normalizeAnnouncementPayload,
  calculateUptimeSec,
  matchServer,
  parseServerEntry,
} from '../src/announcement-client.mjs';
import { ServerAdapter, mergeSnapshots } from '../src/server-adapter.mjs';
import { StatsStore } from '../src/store.mjs';
import { EditionGuard } from '../src/edition-guard.mjs';
import { createStatsServer } from '../src/server.mjs';

function createTempDataFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dynastio-stats-test-'));
  return {
    dir,
    filePath: path.join(dir, 'stats.json'),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

test('announcement endpoints include confirmed Silicon Valley and Amsterdam URLs', () => {
  assert.deepEqual(DEFAULT_ANNOUNCEMENT_URLS, [
    'https://announcement-silicon-valley-0-alpaca.dynast.cloud/all',
    'https://announcement-amsterdam-0-alpaca.dynast.cloud/all',
  ]);
});

test('announcement parsing handles Silicon Valley array format and Amsterdam object format', () => {
  const nowMs = Date.parse('2026-05-01T12:00:00.000Z');

  // Silicon Valley array format
  const svPayload = [
    {
      label: 'EU Vanilla #1',
      domain: 'eu1.example.dynast.cloud',
      client_count: 14,
      connections_limit: 50,
      created_at: '2026-05-01T10:00:00.000Z',
      top_player: { name: 'Alpha', score: 4200 },
    },
    {
      label: 'US West #2',
      domain: 'us2.example.dynast.cloud',
      client_count: 27,
      connections_limit: 80,
      uptime: 9123,
      top_player: { name: 'Bravo', score: 8800 },
    },
  ];

  const svServers = normalizeAnnouncementPayload(svPayload);
  assert.equal(svServers.length, 2);
  const matchedByLabel = matchServer(svServers, { serverLabel: 'us west #2' });
  assert.ok(matchedByLabel);
  const parsedSv = parseServerEntry(matchedByLabel, nowMs);
  assert.equal(parsedSv.online, 27);
  assert.equal(parsedSv.max_players, 80);
  assert.equal(parsedSv.label, 'US West #2');
  assert.equal(parsedSv.uptime_sec, 9123);
  assert.deepEqual(parsedSv.top_player, { name: 'Bravo', score: 8800 });

  // Amsterdam keyed object format
  const amsPayload = {
    'ams-node-01': {
      label: 'Amsterdam Custom',
      domain: 'https://ams-custom.dynast.io:443/',
      client_count: 33,
      connections_limit: 60,
      created_at: '2026-05-01T11:30:00.000Z',
      top_player: { nickname: 'NordicKing', score: 15050 },
    },
    'ams-node-02': {
      label: 'Other Server',
      domain: 'other.dynast.io',
      client_count: 3,
      connections_limit: 40,
    },
  };

  const amsServers = normalizeAnnouncementPayload(amsPayload);
  assert.equal(amsServers.length, 2);
  const matchedByDomain = matchServer(amsServers, { serverDomain: 'ams-custom.dynast.io' });
  assert.ok(matchedByDomain);
  const parsedAms = parseServerEntry(matchedByDomain, nowMs);
  assert.equal(parsedAms.online, 33);
  assert.equal(parsedAms.max_players, 60);
  assert.equal(parsedAms.label, 'Amsterdam Custom');
  assert.equal(parsedAms.uptime_sec, 1800);
  assert.deepEqual(parsedAms.top_player, { name: 'NordicKing', score: 15050 });
});

test('uptime calculation supports direct uptime, ISO created_at, Unix seconds/ms, and edge cases', () => {
  const nowMs = Date.parse('2026-05-01T12:00:00.000Z');
  const nowSec = Math.floor(nowMs / 1000);

  assert.equal(calculateUptimeSec({ uptime: 3661.9 }, nowMs), 3661);
  assert.equal(calculateUptimeSec({ created_at: '2026-05-01T11:00:00.000Z' }, nowMs), 3600);
  assert.equal(calculateUptimeSec({ created_at: nowSec - 600 }, nowMs), 600);
  assert.equal(calculateUptimeSec({ created_at: nowMs - 45000 }, nowMs), 45);
  assert.equal(calculateUptimeSec({ created_at: '2026-05-01T13:00:00.000Z' }, nowMs), 0);
  assert.equal(calculateUptimeSec({}, nowMs), 0);
});

test('store sorts leaderboard accurately, tracks peak scores, trims history retention, and persists atomically', () => {
  const tmp = createTempDataFile();
  try {
    const store = new StatsStore({ filePath: tmp.filePath, retentionHours: 24 });
    const t0 = Date.parse('2026-05-01T00:00:00.000Z');
    const tOld = t0 - 30 * 3600 * 1000; // 30 hours ago (should be trimmed once t0 is recorded)

    store.recordSnapshot({
      online: 5,
      max_players: 50,
      label: 'Test Server',
      uptime_sec: 100,
      top_player: { name: 'Charlie', score: 500 },
      players: [
        { name: 'Charlie', score: 500 },
        { name: 'Alice', score: 400 },
      ],
      updated_at: new Date(tOld).toISOString(),
    }, tOld);

    store.recordSnapshot({
      online: 12,
      max_players: 50,
      label: 'Test Server',
      uptime_sec: 500,
      top_player: { name: 'Alice', score: 1500 },
      players: [
        { name: 'Alice', score: 1500 },
        { name: 'Bob', score: 1500 },
        { name: 'Charlie', score: 200 }, // lower than Charlie's peak 500
      ],
      updated_at: new Date(t0).toISOString(),
    }, t0);

    // Retention check: tOld point should be trimmed, only t0 remains
    const history = store.getHistory(24, t0);
    assert.equal(history.length, 1);
    assert.equal(history[0].online, 12);

    // Leaderboard check: Alice & Bob tied at 1500, Alice has times_top_player=1 > Bob's 0
    // Charlie keeps peak score 500 despite last_score 200
    const lb = store.getLeaderboard(10);
    assert.equal(lb.length, 3);
    assert.equal(lb[0].name, 'Alice');
    assert.equal(lb[0].rank, 1);
    assert.equal(lb[0].best_score, 1500);
    assert.equal(lb[0].times_top_player, 1);
    assert.equal(lb[1].name, 'Bob');
    assert.equal(lb[1].best_score, 1500);
    assert.equal(lb[2].name, 'Charlie');
    assert.equal(lb[2].best_score, 500);
    assert.equal(lb[2].last_score, 200);
    assert.equal(lb[2].sessions, 2);

    // Reload from disk verifies atomic persistence
    const reloaded = new StatsStore({ filePath: tmp.filePath, retentionHours: 24 });
    assert.equal(reloaded.getCurrent().online, 12);
    assert.equal(reloaded.getLeaderboard(10)[0].name, 'Alice');
  } finally {
    tmp.cleanup();
  }
});

test('server adapter gracefully falls back to announcement data when local endpoint is unavailable', async () => {
  const adapter = new ServerAdapter({
    apiUrl: 'http://127.0.0.1:1',
    timeoutMs: 250,
  });
  const localSnap = await adapter.fetchLocalState();
  assert.equal(localSnap, null);

  const announcementSnap = {
    online: 18,
    max_players: 60,
    label: 'Fallback Server',
    domain: 'fallback.dynast.io',
    uptime_sec: 4200,
    top_player: { name: 'SoloKing', score: 3100 },
    players: [],
    source: 'announcement',
    updated_at: '2026-05-01T12:00:00.000Z',
  };

  const merged = mergeSnapshots(announcementSnap, localSnap);
  assert.equal(merged.online, 18);
  assert.equal(merged.label, 'Fallback Server');
  assert.deepEqual(merged.top_player, { name: 'SoloKing', score: 3100 });
});

test('EditionGuard gates stats.webhooks to premium edition', () => {
  const freeGuard = new EditionGuard({ edition: 'free' });
  assert.equal(freeGuard.hasFeature('stats.basic'), true);
  assert.equal(freeGuard.hasFeature('stats.webhooks'), false);
  assert.throws(() => freeGuard.assertFeature('stats.webhooks'), (err) => err.code === 'FEATURE_LOCKED');

  const proGuard = new EditionGuard({ edition: 'premium' });
  assert.equal(proGuard.hasFeature('stats.basic'), true);
  assert.equal(proGuard.hasFeature('stats.webhooks'), true);
});

// ---------------------------------------------------------------------------
// Integration HTTP Tests
// ---------------------------------------------------------------------------

test('full HTTP integration: mock announcement + mock Discord webhook (429 retry & PATCH edit) + stats API', async () => {
  const tmp = createTempDataFile();

  let pollCount = 0;
  const mockAnnouncementServer = http.createServer((req, res) => {
    if (req.url === '/all') {
      pollCount += 1;
      const body = JSON.stringify([
        {
          label: 'Dynast.io Prod EU',
          domain: 'prod-eu.dynast.cloud',
          client_count: pollCount === 1 ? 22 : 25,
          connections_limit: 64,
          uptime: pollCount === 1 ? 7200 : 7260,
          top_player: { name: 'Valkyrie', score: pollCount === 1 ? 9500 : 10200 },
        },
      ]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const webhookRequests = [];
  let postAttempt = 0;
  const mockDiscordServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const parsedBody = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      webhookRequests.push({
        method: req.method,
        url: req.url,
        body: parsedBody,
      });

      if (req.method === 'POST' && req.url?.startsWith('/api/webhooks/12345/secret')) {
        postAttempt += 1;
        if (postAttempt === 1) {
          // Simulate Discord HTTP 429 rate limit
          res.writeHead(429, {
            'Content-Type': 'application/json',
            'Retry-After': '0.02',
          });
          res.end(JSON.stringify({ message: 'You are being rate limited.', retry_after: 0.02 }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'discord-msg-999' }));
        return;
      }

      if (req.method === 'PATCH' && req.url === '/api/webhooks/12345/secret/messages/discord-msg-999') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'discord-msg-999' }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  const announcementBase = await listenServer(mockAnnouncementServer);
  const discordBase = await listenServer(mockDiscordServer);

  const statsApp = createStatsServer({
    host: '127.0.0.1',
    port: 0,
    serverLabel: 'Dynast.io Prod EU',
    announcementUrls: [`${announcementBase}/all`],
    dataFile: tmp.filePath,
    statsSecret: 'top-secret-ingest-key',
    edition: 'premium',
    discordWebhookUrl: `${discordBase}/api/webhooks/12345/secret`,
    sleepImpl: async () => {},
  });

  const addr = await statsApp.start();
  const baseUrl = `http://${addr.host}:${addr.port}`;

  try {
    // 1. GET /health
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), {
      ok: true,
      service: 'dynastio-player-stats',
      version: '1.0.0',
    });

    // 2. POST /api/v1/stats/poll (triggers announcement poll + Discord POST with 429 retry)
    const poll1Res = await fetch(`${baseUrl}/api/v1/stats/poll`, { method: 'POST' });
    assert.equal(poll1Res.status, 200);
    const poll1Json = await poll1Res.json();
    assert.equal(poll1Json.ok, true);
    assert.equal(poll1Json.snapshot.online, 22);
    assert.equal(poll1Json.snapshot.max_players, 64);
    assert.equal(poll1Json.snapshot.label, 'Dynast.io Prod EU');
    assert.equal(poll1Json.snapshot.uptime_sec, 7200);
    assert.deepEqual(poll1Json.snapshot.top_player, { name: 'Valkyrie', score: 9500 });
    assert.equal(poll1Json.webhook.ok, true);
    assert.equal(poll1Json.webhook.mode, 'create');
    assert.equal(poll1Json.webhook.message_id, 'discord-msg-999');
    assert.equal(poll1Json.webhook.attempts, 2);

    // 3. GET /api/v1/stats/current
    const currentRes = await fetch(`${baseUrl}/api/v1/stats/current`);
    assert.equal(currentRes.status, 200);
    const currentJson = await currentRes.json();
    assert.equal(currentJson.ok, true);
    assert.equal(currentJson.online, 22);
    assert.equal(currentJson.max_players, 64);
    assert.equal(currentJson.label, 'Dynast.io Prod EU');
    assert.equal(currentJson.uptime_sec, 7200);
    assert.deepEqual(currentJson.top_player, { name: 'Valkyrie', score: 9500 });
    assert.ok(Array.isArray(currentJson.players));
    assert.ok(typeof currentJson.updated_at === 'string');

    // 4. GET /api/v1/stats/leaderboard?limit=10
    const lbRes = await fetch(`${baseUrl}/api/v1/stats/leaderboard?limit=10`);
    assert.equal(lbRes.status, 200);
    const lbJson = await lbRes.json();
    assert.equal(lbJson.ok, true);
    assert.equal(lbJson.leaderboard.length, 1);
    assert.equal(lbJson.leaderboard[0].name, 'Valkyrie');
    assert.equal(lbJson.leaderboard[0].best_score, 9500);

    // 5. GET /api/v1/stats/history?hours=24
    const histRes = await fetch(`${baseUrl}/api/v1/stats/history?hours=24`);
    assert.equal(histRes.status, 200);
    const histJson = await histRes.json();
    assert.equal(histJson.ok, true);
    assert.equal(histJson.points.length, 1);
    assert.equal(histJson.points[0].online, 22);

    // 6. Second POST /api/v1/stats/poll -> edits persistent Discord message via PATCH
    const poll2Res = await fetch(`${baseUrl}/api/v1/stats/poll`, { method: 'POST' });
    assert.equal(poll2Res.status, 200);
    const poll2Json = await poll2Res.json();
    assert.equal(poll2Json.snapshot.online, 25);
    assert.equal(poll2Json.webhook.ok, true);
    assert.equal(poll2Json.webhook.mode, 'edit');
    assert.equal(poll2Json.webhook.message_id, 'discord-msg-999');

    // Verify exact Discord HTTP calls: 2 POSTs (429 + retry) then 1 PATCH
    assert.equal(webhookRequests.length, 3);
    assert.equal(webhookRequests[0].method, 'POST');
    assert.equal(webhookRequests[1].method, 'POST');
    assert.equal(webhookRequests[2].method, 'PATCH');
    assert.equal(webhookRequests[2].url, '/api/webhooks/12345/secret/messages/discord-msg-999');
    assert.match(webhookRequests[2].body.embeds[0].title, /Dynast\.io Prod EU/);

    // 7. POST /api/v1/stats/ingest (unauthorized without secret, authorized with X-Stats-Secret)
    const unauthRes = await fetch(`${baseUrl}/api/v1/stats/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ online: 30 }),
    });
    assert.equal(unauthRes.status, 401);

    const ingestRes = await fetch(`${baseUrl}/api/v1/stats/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Stats-Secret': 'top-secret-ingest-key',
      },
      body: JSON.stringify({
        online: 30,
        max_players: 64,
        label: 'Dynast.io Prod EU',
        uptime_sec: 7300,
        players: [
          { name: 'Titan', score: 12500 },
          { name: 'Valkyrie', score: 10200 },
        ],
      }),
    });
    assert.equal(ingestRes.status, 200);
    const ingestJson = await ingestRes.json();
    assert.equal(ingestJson.ok, true);
    assert.equal(ingestJson.snapshot.top_player.name, 'Titan');

    const lbAfterRes = await fetch(`${baseUrl}/api/v1/stats/leaderboard?limit=5`);
    const lbAfterJson = await lbAfterRes.json();
    assert.equal(lbAfterJson.leaderboard[0].name, 'Titan');
    assert.equal(lbAfterJson.leaderboard[0].best_score, 12500);
    assert.equal(lbAfterJson.leaderboard[1].name, 'Valkyrie');
    assert.equal(lbAfterJson.leaderboard[1].best_score, 10200);
  } finally {
    await statsApp.stop();
    await closeServer(mockAnnouncementServer);
    await closeServer(mockDiscordServer);
    tmp.cleanup();
  }
});

test('free edition blocks Discord webhook delivery via EditionGuard without calling webhook endpoint', async () => {
  const tmp = createTempDataFile();
  let webhookHits = 0;

  const mockAnnouncementServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([
      {
        label: 'Free Tier Server',
        domain: 'free.dynast.cloud',
        client_count: 8,
        connections_limit: 40,
        uptime: 1200,
        top_player: { name: 'Scout', score: 900 },
      },
    ]));
  });

  const mockDiscordServer = http.createServer((req, res) => {
    webhookHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'should-not-happen' }));
  });

  const announcementBase = await listenServer(mockAnnouncementServer);
  const discordBase = await listenServer(mockDiscordServer);

  const statsApp = createStatsServer({
    host: '127.0.0.1',
    port: 0,
    serverLabel: 'Free Tier Server',
    announcementUrls: [`${announcementBase}/all`],
    dataFile: tmp.filePath,
    edition: 'free',
    discordWebhookUrl: `${discordBase}/api/webhooks/1/tok`,
  });

  const addr = await statsApp.start();
  const baseUrl = `http://${addr.host}:${addr.port}`;

  try {
    const pollRes = await fetch(`${baseUrl}/api/v1/stats/poll`, { method: 'POST' });
    assert.equal(pollRes.status, 200);
    const pollJson = await pollRes.json();
    assert.equal(pollJson.ok, true);
    assert.equal(pollJson.webhook.ok, false);
    assert.equal(pollJson.webhook.skipped, true);
    assert.equal(pollJson.webhook.reason, 'feature_locked');
    assert.equal(pollJson.webhook.feature, 'stats.webhooks');
    assert.equal(webhookHits, 0);
  } finally {
    await statsApp.stop();
    await closeServer(mockAnnouncementServer);
    await closeServer(mockDiscordServer);
    tmp.cleanup();
  }
});
