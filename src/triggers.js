const EMOJI_CHAR_REGEX = /\p{Extended_Pictographic}/u;
const STRIP_EMOJI_AND_SPACE_REGEX =
  /[\p{Extended_Pictographic}\uFE0E\uFE0F\u200D\p{Emoji_Modifier}\s]/gu;

export function hasEmoji(text = '') {
  return EMOJI_CHAR_REGEX.test(String(text));
}

export function isEmojiOnlyComment(text = '') {
  const raw = String(text).trim();
  if (!raw) return false;
  if (!EMOJI_CHAR_REGEX.test(raw)) return false;
  const remaining = raw.replace(STRIP_EMOJI_AND_SPACE_REGEX, '');
  return remaining.length === 0;
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchKeyword(text = '', keywords = []) {
  const clean = String(text || '').trim();
  if (!clean || !Array.isArray(keywords) || keywords.length === 0) return null;

  for (const kw of keywords) {
    const trimmed = String(kw || '').trim();
    if (!trimmed) continue;
    const regex = new RegExp(`(^|[^a-zA-Z0-9_])${escapeRegex(trimmed)}([^a-zA-Z0-9_]|$)`, 'i');
    if (regex.test(clean)) {
      return trimmed.toUpperCase();
    }
  }
  return null;
}

export function findVideoByMediaId(client, mediaId) {
  if (!client || !mediaId || !Array.isArray(client.videos)) return null;
  const target = String(mediaId);
  return (
    client.videos.find(
      (v) => Array.isArray(v.mediaIds) && v.mediaIds.map(String).includes(target)
    ) || null
  );
}

/**
 * Auto-detects which configured video/keyword rule applies to a newly published
 * scheduled post/Reel by inspecting its caption for assigned CTA keywords.
 */
export function findVideoByCaption(client, captionText = '') {
  const caption = String(captionText || '').trim();
  if (!client || !caption || !Array.isArray(client.videos)) return null;

  // Pass 1: Prefer explicit quoted CTA keywords in caption (e.g., "CREATORS", "JOIN")
  for (const v of client.videos) {
    for (const kw of v.keywords || []) {
      const escaped = escapeRegex(String(kw).trim());
      const quotedRegex = new RegExp(`["'“”]${escaped}["'“”]`, 'i');
      if (quotedRegex.test(caption)) return v;
    }
  }

  // Pass 2: Explicit captionHints substring match (for scheduled posts without quoted keywords, e.g., Day 04, Day 07)
  const lowerCaption = caption.toLowerCase();
  for (const v of client.videos) {
    for (const hint of v.captionHints || []) {
      const h = String(hint || '').trim().toLowerCase();
      if (h && lowerCaption.includes(h)) return v;
    }
  }

  // Pass 3: General word-boundary keyword match in caption
  for (const v of client.videos) {
    if (matchKeyword(caption, v.keywords || [])) return v;
  }
  return null;
}

/**
 * Classifies an incoming comment strictly against the matched video's config.
 * Never borrows keywords or default replies from another video.
 */
export function classifyComment(client, mediaId, commentText, resolvedVideo = null) {
  const video = resolvedVideo || findVideoByMediaId(client, mediaId);
  const text = String(commentText || '').trim();
  const emojiPresent = hasEmoji(text);
  const emojiOnly = isEmojiOnlyComment(text);

  if (!video) {
    return {
      type: emojiOnly ? 'UNMAPPED_EMOJI_IGNORE' : 'UNMAPPED_QUESTION',
      video: null,
      keyword: null,
      reason: emojiOnly ? 'unmapped_video_emoji' : 'unmapped_video_question'
    };
  }

  const matchedKeyword = matchKeyword(text, video.keywords || []);

  if (matchedKeyword && emojiPresent) {
    return {
      type: 'DEFAULT_TRIGGER',
      reason: 'keyword_and_emoji',
      video,
      keyword: matchedKeyword
    };
  }

  if (matchedKeyword) {
    return {
      type: 'DEFAULT_TRIGGER',
      reason: 'keyword',
      video,
      keyword: matchedKeyword
    };
  }

  if (emojiOnly && video.allowEmojiTrigger !== false) {
    return {
      type: 'DEFAULT_TRIGGER',
      reason: 'emoji_only',
      video,
      keyword: video.keywords?.[0] || null
    };
  }

  return {
    type: 'FOLLOWUP_QUESTION',
    reason: 'question_or_discussion',
    video,
    keyword: null
  };
}
