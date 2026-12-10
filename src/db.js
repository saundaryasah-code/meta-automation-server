import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Persistent SQLite store for duplicate prevention, conversation history,
 * 24-hour Meta window tracking, and audit logs.
 */
export class AutomationStore {
  constructor(dbPath = './data/automation.sqlite') {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.init();
  }

  init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS handled_events (
        event_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        event_type TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversations (
        conv_key TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        user_id TEXT NOT NULL,
        active_video_id TEXT,
        active_keyword TEXT,
        last_user_message_at TEXT,
        escalated INTEGER NOT NULL DEFAULT 0,
        escalation_reason TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conv_key TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        meta_message_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS automation_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        event_type TEXT NOT NULL,
        target_id TEXT,
        video_id TEXT,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_video_cache (
        cache_key TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        media_id TEXT NOT NULL,
        video_id TEXT NOT NULL,
        caption_snippet TEXT,
        created_at TEXT NOT NULL
      );
    `);
  }

  isEventHandled(eventId) {
    if (!eventId) return false;
    const row = this.db
      .prepare('SELECT event_id FROM handled_events WHERE event_id = ?')
      .get(eventId);
    return Boolean(row);
  }

  markEventHandled(eventId, clientId, platform, eventType) {
    if (!eventId) return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO handled_events (event_id, client_id, platform, event_type, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(eventId, clientId, platform, eventType, new Date().toISOString());
  }

  static makeConvKey(clientId, platform, userId) {
    return `${clientId}:${platform}:${userId}`;
  }

  getConversation(clientId, platform, userId) {
    const key = AutomationStore.makeConvKey(clientId, platform, userId);
    return (
      this.db
        .prepare('SELECT * FROM conversations WHERE conv_key = ?')
        .get(key) || null
    );
  }

  upsertConversation({
    clientId,
    platform,
    userId,
    activeVideoId = undefined,
    activeKeyword = undefined,
    lastUserMessageAt = undefined,
    escalated = undefined,
    escalationReason = undefined
  }) {
    const key = AutomationStore.makeConvKey(clientId, platform, userId);
    const existing = this.getConversation(clientId, platform, userId);
    const now = new Date().toISOString();

    const nextVideo =
      activeVideoId !== undefined ? activeVideoId : existing?.active_video_id ?? null;
    const nextKeyword =
      activeKeyword !== undefined ? activeKeyword : existing?.active_keyword ?? null;
    const nextLastMsg =
      lastUserMessageAt !== undefined
        ? lastUserMessageAt
        : existing?.last_user_message_at ?? null;
    const nextEscalated =
      escalated !== undefined ? (escalated ? 1 : 0) : existing?.escalated ?? 0;
    const nextReason =
      escalationReason !== undefined
        ? escalationReason
        : existing?.escalation_reason ?? null;

    this.db
      .prepare(
        `INSERT INTO conversations (
          conv_key, client_id, platform, user_id,
          active_video_id, active_keyword, last_user_message_at,
          escalated, escalation_reason, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conv_key) DO UPDATE SET
          active_video_id = excluded.active_video_id,
          active_keyword = excluded.active_keyword,
          last_user_message_at = excluded.last_user_message_at,
          escalated = excluded.escalated,
          escalation_reason = excluded.escalation_reason,
          updated_at = excluded.updated_at`
      )
      .run(
        key,
        clientId,
        platform,
        userId,
        nextVideo,
        nextKeyword,
        nextLastMsg,
        nextEscalated,
        nextReason,
        now
      );

    return this.getConversation(clientId, platform, userId);
  }

  addMessage(clientId, platform, userId, role, text, metaMessageId = null) {
    const key = AutomationStore.makeConvKey(clientId, platform, userId);
    this.db
      .prepare(
        `INSERT INTO messages (conv_key, role, text, meta_message_id, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(key, role, text, metaMessageId, new Date().toISOString());
  }

  getHistory(clientId, platform, userId, limit = 20) {
    const key = AutomationStore.makeConvKey(clientId, platform, userId);
    const rows = this.db
      .prepare(
        `SELECT role, text, created_at FROM messages
         WHERE conv_key = ?
         ORDER BY id DESC LIMIT ?`
      )
      .all(key, limit);
    return rows.reverse();
  }

  logAction({
    clientId,
    platform,
    eventType,
    targetId = null,
    videoId = null,
    action,
    status,
    detail = null
  }) {
    this.db
      .prepare(
        `INSERT INTO automation_logs (
          client_id, platform, event_type, target_id, video_id, action, status, detail, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        clientId,
        platform,
        eventType,
        targetId,
        videoId,
        action,
        status,
        detail ? String(detail) : null,
        new Date().toISOString()
      );
  }

  getRecentLogs(limit = 50) {
    return this.db
      .prepare('SELECT * FROM automation_logs ORDER BY id DESC LIMIT ?')
      .all(limit);
  }

  getEscalations(limit = 50) {
    return this.db
      .prepare(
        'SELECT * FROM conversations WHERE escalated = 1 ORDER BY updated_at DESC LIMIT ?'
      )
      .all(limit);
  }

  getCachedVideoId(clientId, mediaId) {
    if (!clientId || !mediaId) return null;
    const row = this.db
      .prepare('SELECT video_id FROM media_video_cache WHERE cache_key = ?')
      .get(`${clientId}:${mediaId}`);
    return row?.video_id || null;
  }

  cacheMediaVideo(clientId, mediaId, videoId, captionSnippet = '') {
    if (!clientId || !mediaId || !videoId) return;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO media_video_cache
         (cache_key, client_id, media_id, video_id, caption_snippet, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        `${clientId}:${mediaId}`,
        String(clientId),
        String(mediaId),
        String(videoId),
        String(captionSnippet || '').slice(0, 200),
        new Date().toISOString()
      );
  }

  close() {
    this.db.close();
  }
}
