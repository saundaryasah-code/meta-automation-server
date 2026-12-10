import fs from 'node:fs';
import path from 'node:path';

/**
 * Loads per-client JSON configs and builds isolated lookup maps
 * by Facebook Page ID and Instagram Account ID.
 */
export class ClientRegistry {
  constructor(clientsDir) {
    this.clientsDir = clientsDir;
    this.clientsById = new Map();
    this.clientsByPageId = new Map();
    this.clientsByIgId = new Map();
    this.reload();
  }

  reload() {
    this.clientsById.clear();
    this.clientsByPageId.clear();
    this.clientsByIgId.clear();

    if (!fs.existsSync(this.clientsDir)) return;
    const files = fs
      .readdirSync(this.clientsDir)
      .filter((f) => f.endsWith('.json') && !f.startsWith('_'));

    for (const file of files) {
      const full = path.join(this.clientsDir, file);
      const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (!raw.clientId) {
        throw new Error(`Missing clientId in ${full}`);
      }
      this.clientsById.set(raw.clientId, raw);

      if (raw.meta?.facebookPageId) {
        this.clientsByPageId.set(String(raw.meta.facebookPageId), raw);
      }
      if (raw.meta?.instagramAccountId) {
        this.clientsByIgId.set(String(raw.meta.instagramAccountId), raw);
      }
    }
  }

  getByClientId(clientId) {
    return this.clientsById.get(clientId) || null;
  }

  resolveByPageId(pageId) {
    return this.clientsByPageId.get(String(pageId)) || null;
  }

  resolveByInstagramId(igId) {
    return this.clientsByIgId.get(String(igId)) || null;
  }

  listClients() {
    return Array.from(this.clientsById.values());
  }

  getAccessToken(client, isInstagram = false) {
    if (isInstagram) {
      const igEnv = client?.meta?.instagramAccessTokenEnv;
      if (igEnv && process.env[igEnv]) return process.env[igEnv];
      if (client?.meta?.instagramAccessToken) return client.meta.instagramAccessToken;
    }
    const envName = client?.meta?.accessTokenEnv;
    if (envName && process.env[envName]) {
      return process.env[envName];
    }
    return client?.meta?.accessToken || null;
  }
}
