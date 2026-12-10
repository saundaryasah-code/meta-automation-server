import {
  classifyComment,
  findVideoByCaption,
  findVideoByMediaId
} from './triggers.js';
import { generateGroundedReply } from './ai.js';
import {
  isWithin24HourWindow,
  isWithinPrivateReplyWindow
} from './metaClient.js';

/**
 * Orchestrates incoming Meta webhook payloads for Instagram and Facebook Pages.
 * Enforces strict client separation, duplicate prevention, self-loop protection,
 * video-specific keyword/emoji rules, and multi-turn AI DM follow-ups.
 */
export class WebhookProcessor {
  constructor({ registry, store, metaClient, customAiResponder = null }) {
    this.registry = registry;
    this.store = store;
    this.metaClient = metaClient;
    this.customAiResponder = customAiResponder;
    this.inFlightEvents = new Set();
    this.recentDmKeys = new Map();
  }

  async handleWebhookPayload(payload) {
    const results = [];
    const objectType = payload?.object;
    const entries = Array.isArray(payload?.entry) ? payload.entry : [];

    for (const entry of entries) {
      const accountId = String(entry.id || '');
      const client =
        objectType === 'instagram'
          ? this.registry.resolveByInstagramId(accountId)
          : this.registry.resolveByPageId(accountId);

      if (!client) {
        this.store.logAction({
          clientId: 'unknown',
          platform: objectType || 'unknown',
          eventType: 'webhook_entry',
          targetId: accountId,
          action: 'ignored',
          status: 'skipped',
          detail: `No client mapped to accountId=${accountId}`
        });
        results.push({ status: 'ignored_unmapped_account', accountId });
        continue;
      }

      if (client.enabled === false) {
        this.store.logAction({
          clientId: client.clientId,
          platform: objectType,
          eventType: 'webhook_entry',
          targetId: accountId,
          action: 'ignored',
          status: 'disabled',
          detail: 'Client automation is disabled'
        });
        results.push({ status: 'client_disabled', clientId: client.clientId });
        continue;
      }

      if (Array.isArray(entry.changes)) {
        for (const change of entry.changes) {
          if (objectType === 'instagram' && change.field === 'comments') {
            results.push(await this.processInstagramComment(client, change.value));
          } else if (
            objectType === 'page' &&
            change.field === 'feed' &&
            change.value?.item === 'comment' &&
            change.value?.verb === 'add'
          ) {
            results.push(await this.processFacebookComment(client, change.value));
          }
        }
      }

      if (Array.isArray(entry.messaging)) {
        const platform = objectType === 'instagram' ? 'instagram_dm' : 'facebook_messenger';
        for (const msgEvent of entry.messaging) {
          if (msgEvent.message || msgEvent.postback) {
            results.push(await this.processDirectMessage(client, platform, msgEvent));
          }
        }
      }
    }

    return results;
  }

  async processInstagramComment(client, value) {
    const commentId = String(value?.id || '');
    const mediaId = String(value?.media?.id || '');
    const text = String(value?.text || '');
    const senderId = String(value?.from?.id || '');
    const createdIso = value?.timestamp || null;

    if (!commentId) return { status: 'ignored_missing_comment_id' };
    if (senderId && senderId === String(client.meta?.instagramAccountId)) {
      return { status: 'ignored_self_comment', commentId };
    }
    if (this.store.isEventHandled(`ig_comment:${commentId}`)) {
      return { status: 'duplicate_skipped', commentId };
    }

    return this.executeCommentFlow({
      client,
      platform: 'instagram_comment',
      dmPlatform: 'instagram_dm',
      eventKey: `ig_comment:${commentId}`,
      commentId,
      mediaId,
      senderId,
      text,
      createdIso
    });
  }

  async processFacebookComment(client, value) {
    const commentId = String(value?.comment_id || '');
    const mediaId = String(value?.post_id || value?.parent_id || '');
    const text = String(value?.message || '');
    const senderId = String(value?.from?.id || '');
    const createdIso = value?.created_time
      ? new Date(Number(value.created_time) * 1000).toISOString()
      : null;

    if (!commentId) return { status: 'ignored_missing_comment_id' };
    if (senderId && senderId === String(client.meta?.facebookPageId)) {
      return { status: 'ignored_self_comment', commentId };
    }
    if (this.store.isEventHandled(`fb_comment:${commentId}`)) {
      return { status: 'duplicate_skipped', commentId };
    }

    return this.executeCommentFlow({
      client,
      platform: 'facebook_comment',
      dmPlatform: 'facebook_messenger',
      eventKey: `fb_comment:${commentId}`,
      commentId,
      mediaId,
      senderId,
      text,
      createdIso
    });
  }

  async resolveVideoForMedia(client, mediaId, isIg, token) {
    const direct = findVideoByMediaId(client, mediaId);
    if (direct) return direct;

    const cachedVideoId = this.store.getCachedVideoId(client.clientId, mediaId);
    if (cachedVideoId) {
      return (client.videos || []).find((v) => v.videoId === cachedVideoId) || null;
    }

    const caption = await this.metaClient.fetchMediaCaption(mediaId, token, isIg);
    if (!caption) return null;

    const matched = findVideoByCaption(client, caption);
    if (matched) {
      this.store.cacheMediaVideo(client.clientId, mediaId, matched.videoId, caption);
    }
    return matched;
  }

  async executeCommentFlow({
    client,
    platform,
    dmPlatform,
    eventKey,
    commentId,
    mediaId,
    senderId,
    text,
    createdIso
  }) {
    const isIg = platform === 'instagram_comment';
    const token = this.registry.getAccessToken(client, isIg);
    const resolvedVideo = await this.resolveVideoForMedia(client, mediaId, isIg, token);
    const classification = classifyComment(client, mediaId, text, resolvedVideo);

    try {
      if (classification.type === 'UNMAPPED_EMOJI_IGNORE') {
        this.store.markEventHandled(eventKey, client.clientId, platform, 'comment');
        this.store.logAction({
          clientId: client.clientId,
          platform,
          eventType: 'comment',
          targetId: commentId,
          videoId: mediaId,
          action: 'ignored_unmapped_emoji',
          status: 'skipped',
          detail: 'Post/Reel ID not configured in client videos; avoided sending wrong video reply.'
        });
        return { status: 'skipped_unmapped_video', clientId: client.clientId, commentId };
      }

      if (classification.type === 'DEFAULT_TRIGGER') {
        const video = classification.video;
        let dmSent = false;

        if (video.defaultDmReply) {
          if (!isWithinPrivateReplyWindow(createdIso)) {
            this.store.logAction({
              clientId: client.clientId,
              platform,
              eventType: 'private_reply',
              targetId: commentId,
              videoId: video.videoId,
              action: 'private_reply_expired',
              status: 'warning',
              detail: 'Comment is older than Meta 7-day Private Reply window'
            });
          } else {
            if (isIg) {
              await this.metaClient.sendInstagramPrivateReply(
                client.meta.instagramAccountId,
                commentId,
                video.defaultDmReply,
                token
              );
            } else {
              await this.metaClient.sendFacebookPrivateReply(
                client.meta.facebookPageId,
                commentId,
                video.defaultDmReply,
                token
              );
            }
            dmSent = true;
          }
        }

        if (video.defaultCommentReply) {
          if (isIg) {
            await this.metaClient.sendInstagramCommentReply(
              commentId,
              video.defaultCommentReply,
              token
            );
          } else {
            await this.metaClient.sendFacebookCommentReply(
              commentId,
              video.defaultCommentReply,
              token
            );
          }
        }

        if (senderId && dmSent) {
          this.store.upsertConversation({
            clientId: client.clientId,
            platform: dmPlatform,
            userId: senderId,
            activeVideoId: video.videoId,
            activeKeyword: classification.keyword
          });
          this.store.addMessage(
            client.clientId,
            dmPlatform,
            senderId,
            'assistant',
            video.defaultDmReply,
            `private_reply:${commentId}`
          );
        }

        this.store.markEventHandled(eventKey, client.clientId, platform, 'comment');
        this.store.logAction({
          clientId: client.clientId,
          platform,
          eventType: 'comment',
          targetId: commentId,
          videoId: video.videoId,
          action: `default_reply:${classification.reason}`,
          status: 'sent',
          detail: `Keyword=${classification.keyword}`
        });

        return {
          status: 'sent_default_reply',
          clientId: client.clientId,
          videoId: video.videoId,
          keyword: classification.keyword,
          reason: classification.reason,
          dmSent,
          commentReplySent: Boolean(video.defaultCommentReply)
        };
      }

      // FOLLOWUP_QUESTION or UNMAPPED_QUESTION in comments -> grounded AI comment reply
      const aiResult = await generateGroundedReply({
        client,
        video: classification.video,
        channel: platform,
        mode: 'comment_reply',
        userText: text,
        history: [],
        customResponder: this.customAiResponder
      });

      if (isIg) {
        await this.metaClient.sendInstagramCommentReply(commentId, aiResult.reply, token);
      } else {
        await this.metaClient.sendFacebookCommentReply(commentId, aiResult.reply, token);
      }

      this.store.markEventHandled(eventKey, client.clientId, platform, 'comment');
      this.store.logAction({
        clientId: client.clientId,
        platform,
        eventType: 'comment',
        targetId: commentId,
        videoId: classification.video?.videoId || mediaId,
        action: 'ai_comment_reply',
        status: aiResult.needsHumanAttention ? 'escalated' : 'sent',
        detail: aiResult.escalationReason || aiResult.reply
      });

      return {
        status: 'sent_ai_comment_reply',
        clientId: client.clientId,
        videoId: classification.video?.videoId || null,
        reply: aiResult.reply,
        needsHumanAttention: aiResult.needsHumanAttention
      };
    } catch (err) {
      this.store.logAction({
        clientId: client.clientId,
        platform,
        eventType: 'comment',
        targetId: commentId,
        videoId: mediaId,
        action: 'comment_error',
        status: 'error',
        detail: err.message
      });
      throw err;
    }
  }

  async processDirectMessage(client, platform, msgEvent) {
    const message = msgEvent?.message;
    const postback = msgEvent?.postback;
    const senderId = String(msgEvent?.sender?.id || '');
    const recipientId = String(msgEvent?.recipient?.id || '');
    const mid = String(message?.mid || postback?.mid || '');
    const text = String(message?.text || postback?.title || '').trim();

    if (!senderId || !text) return { status: 'ignored_empty_dm' };
    if (message?.is_echo) return { status: 'ignored_echo_dm', mid };
    if (
      senderId === String(client.meta?.instagramAccountId) ||
      senderId === String(client.meta?.facebookPageId) ||
      senderId === recipientId
    ) {
      return { status: 'ignored_self_dm', mid };
    }
    const eventKey = mid ? `dm:${mid}` : '';
    if (eventKey && (this.inFlightEvents.has(eventKey) || this.store.isEventHandled(eventKey))) {
      return { status: 'duplicate_skipped', mid };
    }
    const recentKey = `${client.clientId}:${platform}:${senderId}:${text.toLowerCase()}`;
    const lastSeenMs = this.recentDmKeys.get(recentKey) || 0;
    if (Date.now() - lastSeenMs < 15000) {
      return { status: 'duplicate_skipped', mid };
    }
    if (eventKey) this.inFlightEvents.add(eventKey);
    this.recentDmKeys.set(recentKey, Date.now());
    if (eventKey) this.store.markEventHandled(eventKey, client.clientId, platform, 'dm');

    const token = this.registry.getAccessToken(client, platform === 'instagram_dm');
    const msgTimestampIso = msgEvent.timestamp
      ? new Date(Number(msgEvent.timestamp)).toISOString()
      : new Date().toISOString();

    // Check if incoming DM explicitly mentions a client keyword and maps to a video
    const existingConv = this.store.getConversation(client.clientId, platform, senderId);
    let activeVideo = existingConv?.active_video_id
      ? (client.videos || []).find((v) => v.videoId === existingConv.active_video_id) || null
      : null;

    if (!activeVideo && Array.isArray(client.videos)) {
      for (const v of client.videos) {
        if (
          Array.isArray(v.keywords) &&
          v.keywords.some((kw) => new RegExp(`\\b${kw}\\b`, 'i').test(text))
        ) {
          activeVideo = v;
          break;
        }
      }
    }

    const history = this.store.getHistory(client.clientId, platform, senderId, 20);
    this.store.upsertConversation({
      clientId: client.clientId,
      platform,
      userId: senderId,
      activeVideoId: activeVideo?.videoId || existingConv?.active_video_id || null,
      lastUserMessageAt: msgTimestampIso
    });
    this.store.addMessage(client.clientId, platform, senderId, 'user', text, mid);

    if (!isWithin24HourWindow(msgTimestampIso)) {
      this.store.logAction({
        clientId: client.clientId,
        platform,
        eventType: 'dm',
        targetId: senderId,
        videoId: activeVideo?.videoId || null,
        action: 'dm_window_expired',
        status: 'warning',
        detail: 'Outside Meta 24-hour standard messaging window'
      });
      if (mid) this.store.markEventHandled(`dm:${mid}`, client.clientId, platform, 'dm');
      return { status: 'blocked_24h_window', clientId: client.clientId, senderId };
    }

    try {
      const dmMenu = client.dmMenu || null;
      const quickPayload = String(message?.quick_reply?.payload || postback?.payload || '').trim();
      const lowerText = text.toLowerCase();
      const isGreeting = /^(hi|hii+|hello|hey|namaste|start|menu|services|other services)$/i.test(lowerText);

      let replyText = null;
      let quickRepliesToSend = null;
      let templateElementsToSend = null;
      let needsHumanAttention = false;
      let escalationReason = null;
      let usedAi = false;

      if (dmMenu) {
        const tapKey = quickPayload || text;
        const matchedTap = dmMenu.responses?.[tapKey] || dmMenu.responses?.[lowerText] || null;
        const digitsOnly = text.replace(/\D/g, '');
        const lastAssistantMsg = [...history].reverse().find((m) => m.role === 'assistant')?.content || '';
        const waitingForPhone = /10-digit|whatsapp|mobile number/i.test(lastAssistantMsg);
        const isPureNumericAttempt = /^\+?[\d\s()-]{4,}$/.test(text);
        const isValid10Digit = /^\d{10}$/.test(digitsOnly) || (/^91\d{10}$/.test(digitsOnly) && text.trim().startsWith('+91'));

        if (matchedTap) {
          replyText = matchedTap.text || String(matchedTap);
          quickRepliesToSend = matchedTap.quickReplies !== undefined ? matchedTap.quickReplies : dmMenu.followUpQuickReplies || null;
          templateElementsToSend = matchedTap.templateElements !== undefined ? matchedTap.templateElements : dmMenu.followUpTemplateElements || null;
          needsHumanAttention = Boolean(matchedTap.needsHumanAttention);
          escalationReason = matchedTap.escalationReason || null;
        } else if (isValid10Digit && dmMenu.phoneCapturedText) {
          replyText = dmMenu.phoneCapturedText;
          quickRepliesToSend = null;
          templateElementsToSend = dmMenu.afterPhoneTemplateElements || null;
          needsHumanAttention = true;
          escalationReason = `User shared valid 10-digit number: ${digitsOnly.slice(-10)}`;
        } else if ((waitingForPhone || isPureNumericAttempt) && !isValid10Digit && dmMenu.invalidPhoneText) {
          replyText = dmMenu.invalidPhoneText;
          quickRepliesToSend = null;
          templateElementsToSend = null;
        } else if (isGreeting || (history.length === 0 && !activeVideo)) {
          replyText = dmMenu.welcomeText;
          quickRepliesToSend = dmMenu.quickReplies || null;
          templateElementsToSend = dmMenu.templateElements || null;
        }
      }

      if (!replyText) {
        const aiResult = await generateGroundedReply({
          client,
          video: activeVideo,
          channel: platform,
          mode: 'dm_followup',
          userText: text,
          history,
          customResponder: this.customAiResponder
        });
        replyText = aiResult.reply;
        needsHumanAttention = aiResult.needsHumanAttention;
        escalationReason = aiResult.escalationReason;
        usedAi = true;
        if (dmMenu?.followUpQuickReplies) {
          quickRepliesToSend = dmMenu.followUpQuickReplies;
        }
        if (dmMenu?.followUpTemplateElements) {
          templateElementsToSend = dmMenu.followUpTemplateElements;
        }
      }

      if (platform === 'instagram_dm') {
        await this.metaClient.sendInstagramDm(
          client.meta.instagramAccountId,
          senderId,
          replyText,
          token,
          templateElementsToSend ? null : quickRepliesToSend
        );
        if (Array.isArray(templateElementsToSend) && templateElementsToSend.length > 0) {
          await this.metaClient.sendInstagramTemplate(
            client.meta.instagramAccountId,
            senderId,
            templateElementsToSend,
            token
          ).catch(() => {});
        }
      } else {
        await this.metaClient.sendFacebookMessengerMessage(
          client.meta.facebookPageId,
          senderId,
          replyText,
          token,
          templateElementsToSend ? null : quickRepliesToSend
        );
        if (Array.isArray(templateElementsToSend) && templateElementsToSend.length > 0) {
          await this.metaClient.sendFacebookTemplate(
            client.meta.facebookPageId,
            senderId,
            templateElementsToSend,
            token
          ).catch(() => {});
        }
      }

      this.store.addMessage(
        client.clientId,
        platform,
        senderId,
        'assistant',
        replyText
      );

      if (needsHumanAttention) {
        this.store.upsertConversation({
          clientId: client.clientId,
          platform,
          userId: senderId,
          escalated: true,
          escalationReason
        });
      }

      if (mid) this.store.markEventHandled(`dm:${mid}`, client.clientId, platform, 'dm');
      this.store.logAction({
        clientId: client.clientId,
        platform,
        eventType: 'dm',
        targetId: senderId,
        videoId: activeVideo?.videoId || null,
        action: usedAi ? 'ai_dm_reply' : 'menu_dm_reply',
        status: needsHumanAttention ? 'escalated' : 'sent',
        detail: escalationReason || replyText
      });

      return {
        status: 'sent_ai_dm_reply',
        clientId: client.clientId,
        platform,
        videoId: activeVideo?.videoId || null,
        reply: replyText,
        needsHumanAttention
      };
    } catch (err) {
      this.store.logAction({
        clientId: client.clientId,
        platform,
        eventType: 'dm',
        targetId: senderId,
        videoId: activeVideo?.videoId || null,
        action: 'dm_error',
        status: 'error',
        detail: err.message
      });
      throw err;
    }
  }
}
