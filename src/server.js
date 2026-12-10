import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AutomationStore } from './db.js';
import { ClientRegistry } from './clients.js';
import { MetaGraphClient, verifyMetaSignature } from './metaClient.js';
import { WebhookProcessor } from './processor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

export function createApp({
  clientsDir = path.join(ROOT_DIR, 'clients'),
  dbPath = process.env.DB_PATH || path.join(ROOT_DIR, 'data', 'automation.sqlite'),
  dryRun = process.env.DRY_RUN !== 'false',
  appSecret = process.env.META_APP_SECRET || '',
  verifyToken = process.env.META_VERIFY_TOKEN || 'star_media_verify_token_2026',
  adminSecret = process.env.ADMIN_SECRET || '',
  transport = null,
  captionFetcher = null,
  customAiResponder = null
} = {}) {
  const store = new AutomationStore(dbPath);
  const registry = new ClientRegistry(clientsDir);
  const metaClient = new MetaGraphClient({ dryRun, transport, captionFetcher });
  const processor = new WebhookProcessor({
    registry,
    store,
    metaClient,
    customAiResponder
  });

  function sendJson(res, statusCode, data) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }

  function isAdminAuthorized(req) {
    if (!adminSecret) return true;
    return req.headers['x-admin-secret'] === adminSecret;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        dryRun,
        clients: registry.listClients().map((c) => ({
          clientId: c.clientId,
          brandName: c.brandName,
          enabled: c.enabled !== false,
          videosConfigured: (c.videos || []).length
        }))
      });
    }

    if (req.method === 'GET' && url.pathname === '/privacy') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><title>Privacy Policy</title></head><body style="font-family:sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.6"><h1>Privacy Policy</h1><p>This service processes Instagram and Facebook comments and direct messages solely to send automated replies requested by users interacting with authorized business pages.</p><p>We do not sell or share personal data with third parties. For privacy or data deletion requests, contact <a href="mailto:saundaryasah@gmail.com">saundaryasah@gmail.com</a>.</p></body></html>'
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/data-deletion') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><title>Data Deletion Instructions</title></head><body style="font-family:sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.6"><h1>User Data Deletion Instructions</h1><p>To request deletion of any stored comment or message interaction data, email <a href="mailto:saundaryasah@gmail.com">saundaryasah@gmail.com</a> with your Instagram or Facebook username. All matching records are deleted within 48 hours.</p></body></html>'
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/webhook') {
      const mode = url.searchParams.get('hub.mode');
      const token = url.searchParams.get('hub.verify_token');
      const challenge = url.searchParams.get('hub.challenge');
      if (mode === 'subscribe' && token === verifyToken) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end(challenge || '');
      }
      return sendJson(res, 403, { error: 'Verification token mismatch' });
    }

    if (req.method === 'POST' && url.pathname === '/webhook') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks);

      const sig = req.headers['x-hub-signature-256'];
      if (!verifyMetaSignature(rawBody, sig, appSecret)) {
        return sendJson(res, 401, { error: 'Invalid X-Hub-Signature-256' });
      }

      try {
        const payload = JSON.parse(rawBody.toString('utf8'));
        const results = await processor.handleWebhookPayload(payload);
        console.log(
          `[${new Date().toISOString()}] POST /webhook object=${payload?.object} results=${JSON.stringify(results)}`
        );
        return sendJson(res, 200, { ok: true, results });
      } catch (err) {
        console.error(`[${new Date().toISOString()}] POST /webhook ERROR:`, err.message);
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }

    if (req.method === 'GET' && url.pathname === '/admin/logs') {
      if (!isAdminAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized' });
      return sendJson(res, 200, { logs: store.getRecentLogs(100) });
    }

    if (req.method === 'GET' && url.pathname === '/admin/escalations') {
      if (!isAdminAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized' });
      return sendJson(res, 200, { escalations: store.getEscalations(50) });
    }

    return sendJson(res, 404, { error: 'Not found' });
  });

  return { server, store, registry, processor };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const envPath = path.join(ROOT_DIR, '.env');
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }
  const port = Number(process.env.PORT || 3000);
  const { server } = createApp();
  server.listen(port, () => {
    console.log(`Meta multi-client automation server listening on http://localhost:${port}`);
  });
}
