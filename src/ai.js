/**
 * Client-isolated AI responder using Google Gemini API (or deterministic grounded
 * fallback when running offline/unit tests without GEMINI_API_KEY).
 */

function matchesEscalationTrigger(client, text) {
  const lower = String(text || '').toLowerCase();
  const rules = Array.isArray(client?.escalationKeywords) ? client.escalationKeywords : [];
  for (const kw of rules) {
    if (lower.includes(String(kw).toLowerCase())) {
      return kw;
    }
  }
  return null;
}

export function buildSystemPrompt({ client, video, channel, mode, history }) {
  const info = client.businessInfo || {};
  const videoSection = video
    ? `ACTIVE VIDEO / POST CONTEXT:
- Video Title: ${video.title}
- Topic: ${video.topic}
- Trigger Keyword: ${(video.keywords || []).join(', ') || 'None'}
- Approved Video Facts: ${video.approvedDetails || 'Use general brand info only.'}`
    : 'ACTIVE VIDEO / POST CONTEXT: General brand inquiry (no specific video matched).';

  const guardrails = Array.isArray(client.guardrails) ? client.guardrails : [];
  const hasPriorTurns = Array.isArray(history) && history.length > 0;

  return `You are the official automated ${channel} assistant for "${client.brandName}".

STRICT RULES:
1. Use ONLY the approved client information below. NEVER mix data from any other business or client.
2. NEVER invent prices, discounts, offers, return guarantees, claim outcomes, or promises not explicitly stated below.
3. If the user asks for something unavailable in the approved info (or custom enterprise pricing, personal account/policy specifics, premiums, claims, or legal commitments), set "needsHumanAttention": true, explain briefly that our team/advisor will follow up personally, and include the official contact details below.
4. Keep the reply concise, polite, natural, and professional (match the user's English or Hinglish tone naturally).
5. ${hasPriorTurns ? 'This is an ongoing conversation. Do NOT repeat welcome greetings or previously sent full introductions. Answer the latest message directly using conversation context.' : 'This is the first direct reply in this conversation.'}
6. Reply mode: ${mode === 'comment_reply' ? 'Public social comment reply (strictly 1 short sentence, max 10-12 words, natural Hinglish, invite them to DM if needed).' : 'Direct Message / Messenger follow-up (helpful, crisp, natural Hinglish, max 2-3 short lines).'}
${guardrails.map((g, i) => `${i + 7}. ${g}`).join('\n')}

APPROVED CLIENT BUSINESS INFORMATION:
- Brand: ${client.brandName}
- Website: ${info.website || 'Not specified'}
- Phone / WhatsApp: ${info.phone || 'Not specified'}
- Email: ${info.email || 'Not specified'}
- Address: ${info.address || 'Not specified'}
- Summary & Services: ${info.summary || ''}
- Approved FAQs / Facts:
${(info.approvedFacts || []).map((f) => `  * ${f}`).join('\n')}

${videoSection}

Respond strictly as JSON with keys:
{
  "reply": "string",
  "needsHumanAttention": boolean,
  "escalationReason": "string or null"
}`;
}

export async function generateGroundedReply({
  client,
  video = null,
  channel,
  mode,
  userText,
  history = [],
  customResponder = null
}) {
  const escTrigger = matchesEscalationTrigger(client, userText);
  if (escTrigger) {
    return {
      reply:
        client.escalationMessage ||
        `Thanks for reaching out to ${client.brandName}! For this specific request, our team will assist you personally. You can also reach us at ${client.businessInfo?.phone || ''} or ${client.businessInfo?.email || ''}.`,
      needsHumanAttention: true,
      escalationReason: `Matched escalation rule: "${escTrigger}"`
    };
  }

  if (typeof customResponder === 'function') {
    return customResponder({ client, video, channel, mode, userText, history });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return buildOfflineGroundedFallback({ client, video, mode, userText, history });
  }

  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const systemInstruction = buildSystemPrompt({ client, video, channel, mode, history });
  const contents = [
    ...history.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.text }]
    })),
    { role: 'user', parts: [{ text: userText }] }
  ];

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const payload = JSON.stringify({
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents,
    generationConfig: {
      temperature: 0.25,
      responseMimeType: 'application/json'
    }
  });

  let data = null;
  let lastErr = null;
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload
    });

    if (res.ok) {
      data = await res.json();
      break;
    }

    const errText = await res.text();
    lastErr = new Error(`Gemini API error ${res.status}: ${errText}`);
    const retryable = [429, 500, 502, 503, 504].includes(res.status);
    if (!retryable || attempt === maxAttempts) {
      throw lastErr;
    }
    await new Promise((r) => setTimeout(r, 700 * attempt));
  }

  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  const parsed = JSON.parse(rawText);
  return {
    reply: String(parsed.reply || '').trim(),
    needsHumanAttention: Boolean(parsed.needsHumanAttention),
    escalationReason: parsed.escalationReason || null
  };
}

/**
 * Deterministic safe fallback when GEMINI_API_KEY is not set (e.g. local offline tests).
 */
function buildOfflineGroundedFallback({ client, video, mode, userText, history }) {
  const lower = String(userText || '').toLowerCase();
  const info = client.businessInfo || {};
  const hasPrior = Array.isArray(history) && history.length > 0;

  if (
    lower.includes('discount') ||
    lower.includes('custom quote') ||
    lower.includes('exact price') ||
    lower.includes('refund') ||
    lower.includes('guarantee') ||
    lower.includes('claim') ||
    lower.includes('premium')
  ) {
    return {
      reply: `We don't have a custom quote or guarantee available automatically for that request. Our ${client.brandName} team will review this and get back to you directly—you can also message/call ${info.phone || info.email || info.website}.`,
      needsHumanAttention: true,
      escalationReason: 'Query requires human verification or unavailable pricing/policy details'
    };
  }

  const contactBits = [info.website, info.phone, info.email].filter(Boolean).join(' | ');
  if (mode === 'comment_reply') {
    const topicPart = video ? `Regarding "${video.topic}": ` : '';
    const detail = video?.approvedDetails || info.summary || '';
    return {
      reply: `${topicPart}${detail} Feel free to DM us or check ${info.website || info.phone || 'our profile'} for more details!`,
      needsHumanAttention: false,
      escalationReason: null
    };
  }

  if (video) {
    const prefix = hasPrior ? '' : `Thanks for messaging ${client.brandName}! `;
    return {
      reply: `${prefix}Here are the details on ${video.topic}: ${video.approvedDetails} If you'd like to proceed or have another question, let us know or reach us at ${contactBits}.`,
      needsHumanAttention: false,
      escalationReason: null
    };
  }

  return {
    reply: `${hasPrior ? '' : `Hi from ${client.brandName}! `}${info.summary || ''} You can reach us at ${contactBits}.`.trim(),
    needsHumanAttention: false,
    escalationReason: null
  };
}
