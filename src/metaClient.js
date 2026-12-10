import crypto from 'node:crypto';

const GRAPH_VERSION = 'v21.0';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Verifies Meta X-Hub-Signature-256 webhook header using timing-safe HMAC-SHA256.
 */
export function verifyMetaSignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret) return true; // Only skipped when secret is unset in local dry-run tests
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;

  const expected =
    'sha256=' +
    crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');

  const a = Buffer.from(signatureHeader);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function isWithin24HourWindow(lastUserMessageIso, now = Date.now()) {
  if (!lastUserMessageIso) return false;
  const ts = Date.parse(lastUserMessageIso);
  if (Number.isNaN(ts)) return false;
  return now - ts <= DAY_MS;
}

export function isWithinPrivateReplyWindow(commentCreatedIso, now = Date.now()) {
  if (!commentCreatedIso) return true;
  const ts = Date.parse(commentCreatedIso);
  if (Number.isNaN(ts)) return true;
  return now - ts <= 7 * DAY_MS;
}

export class MetaGraphClient {
  constructor({ dryRun = true, transport = null, captionFetcher = null } = {}) {
    this.dryRun = dryRun;
    this.transport = transport;
    this.captionFetcher = captionFetcher;
  }

  async fetchMediaCaption(mediaId, accessToken, isInstagram = true) {
    if (typeof this.captionFetcher === 'function') {
      return this.captionFetcher({ mediaId, accessToken, isInstagram });
    }
    if (this.dryRun || !accessToken || !mediaId) return null;

    const field = isInstagram ? 'caption' : 'message';
    const url = `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(
      mediaId
    )}?fields=${field}&access_token=${encodeURIComponent(accessToken)}`;

    const res = await fetch(url);
    if (!res.ok) return null;
    const json = await res.json().catch(() => ({}));
    return json[field] || null;
  }

  async postGraph(endpointPath, body, accessToken) {
    if (typeof this.transport === 'function') {
      return this.transport({ endpointPath, body, accessToken });
    }

    if (this.dryRun) {
      return {
        dryRun: true,
        endpointPath,
        body,
        id: `dry_${crypto.randomUUID()}`
      };
    }

    if (!accessToken) {
      throw new Error(`Missing Meta access token for call to ${endpointPath}`);
    }

    const url = `https://graph.facebook.com/${GRAPH_VERSION}/${endpointPath}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`
      },
      body: JSON.stringify(body)
    });

    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        `Meta Graph API error ${res.status} on ${endpointPath}: ${JSON.stringify(json)}`
      );
    }
    return json;
  }

  async sendInstagramCommentReply(commentId, message, accessToken) {
    return this.postGraph(
      `${encodeURIComponent(commentId)}/replies`,
      { message },
      accessToken
    );
  }

  async sendInstagramPrivateReply(igId, commentId, message, accessToken) {
    return this.postGraph(
      `${encodeURIComponent(igId)}/messages`,
      {
        recipient: { comment_id: commentId },
        message: { text: message }
      },
      accessToken
    );
  }

  formatQuickReplies(quickReplies) {
    if (!Array.isArray(quickReplies) || quickReplies.length === 0) return undefined;
    return quickReplies.slice(0, 13).map((q) => {
      const title = typeof q === 'string' ? q : q.title;
      const payload = typeof q === 'string' ? q : q.payload || q.title;
      return {
        content_type: 'text',
        title: String(title).slice(0, 20),
        payload: String(payload)
      };
    });
  }

  async sendInstagramDm(igId, recipientUserId, message, accessToken, quickReplies = null) {
    const formatted = this.formatQuickReplies(quickReplies);
    const msgObj = formatted ? { text: message, quick_replies: formatted } : { text: message };
    return this.postGraph(
      `${encodeURIComponent(igId)}/messages`,
      {
        recipient: { id: recipientUserId },
        message: msgObj
      },
      accessToken
    );
  }

  async sendInstagramTemplate(igId, recipientUserId, elements, accessToken) {
    return this.postGraph(
      `${encodeURIComponent(igId)}/messages`,
      {
        recipient: { id: recipientUserId },
        message: {
          attachment: {
            type: 'template',
            payload: {
              template_type: 'generic',
              elements
            }
          }
        }
      },
      accessToken
    );
  }

  async sendFacebookCommentReply(commentId, message, accessToken) {
    return this.postGraph(
      `${encodeURIComponent(commentId)}/comments`,
      { message },
      accessToken
    );
  }

  async sendFacebookPrivateReply(pageId, commentId, message, accessToken) {
    return this.postGraph(
      `${encodeURIComponent(pageId)}/messages`,
      {
        recipient: { comment_id: commentId },
        message: { text: message }
      },
      accessToken
    );
  }

  async sendFacebookMessengerMessage(pageId, recipientPsid, message, accessToken, quickReplies = null) {
    const formatted = this.formatQuickReplies(quickReplies);
    const msgObj = formatted ? { text: message, quick_replies: formatted } : { text: message };
    return this.postGraph(
      `${encodeURIComponent(pageId)}/messages`,
      {
        recipient: { id: recipientPsid },
        messaging_type: 'RESPONSE',
        message: msgObj
      },
      accessToken
    );
  }

  async sendFacebookTemplate(pageId, recipientPsid, elements, accessToken) {
    return this.postGraph(
      `${encodeURIComponent(pageId)}/messages`,
      {
        recipient: { id: recipientPsid },
        messaging_type: 'RESPONSE',
        message: {
          attachment: {
            type: 'template',
            payload: {
              template_type: 'generic',
              elements
            }
          }
        }
      },
      accessToken
    );
  }
}
