import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createStatsServer, DEFAULT_PORT, SERVICE_NAME, SERVICE_VERSION } from './server.mjs';
import { DEFAULT_ANNOUNCEMENT_URLS } from './announcement-client.mjs';

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"'))
      || (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadDotEnv(path.join(process.cwd(), '.env'));

const announcementUrls = process.env.ANNOUNCEMENT_URLS
  ? process.env.ANNOUNCEMENT_URLS.split(',').map((u) => u.trim()).filter(Boolean)
  : [...DEFAULT_ANNOUNCEMENT_URLS];

const features = process.env.ENABLED_FEATURES
  ? process.env.ENABLED_FEATURES.split(',').map((f) => f.trim()).filter(Boolean)
  : undefined;

const app = createStatsServer({
  host: process.env.HOST || '127.0.0.1',
  port: process.env.PORT !== undefined ? Number(process.env.PORT) : DEFAULT_PORT,
  serverLabel: process.env.SERVER_LABEL || '',
  serverDomain: process.env.SERVER_DOMAIN || '',
  announcementUrls,
  dynastioApiUrl: process.env.DYNASTIO_API_URL || '',
  dataFile: process.env.DATA_FILE || path.join(process.cwd(), 'data', 'stats.json'),
  retentionHours: process.env.HISTORY_RETENTION_HOURS
    ? Number(process.env.HISTORY_RETENTION_HOURS)
    : 168,
  statsSecret: process.env.STATS_SECRET || '',
  edition: process.env.EDITION || 'free',
  features,
  discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL || '',
  discordMessageId: process.env.DISCORD_MESSAGE_ID || '',
  discordWebhookEnabled: process.env.DISCORD_WEBHOOK_ENABLED !== 'false',
});

const addr = await app.start();
console.log(`[${SERVICE_NAME}] v${SERVICE_VERSION} listening on http://${addr.host}:${addr.port}`);

const pollIntervalMs = process.env.POLL_INTERVAL_MS !== undefined
  ? Number(process.env.POLL_INTERVAL_MS)
  : 60000;

if (pollIntervalMs > 0) {
  app.pollNow().catch((err) => {
    console.error(`[${SERVICE_NAME}] initial poll error: ${err.message}`);
  });
  app.startPolling(pollIntervalMs);
}

async function shutdown(signal) {
  console.log(`[${SERVICE_NAME}] received ${signal}, shutting down...`);
  await app.stop();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
