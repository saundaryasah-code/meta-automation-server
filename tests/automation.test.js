import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createApp } from '../src/server.js';

function setupTestHarness({ enableLaliSah = false, captionFetcher = null } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-auto-test-'));
  const clientsDir = path.join(tmpDir, 'clients');
  fs.mkdirSync(clientsDir, { recursive: true });

  const srcClientsDir = path.resolve('clients');
  for (const file of fs.readdirSync(srcClientsDir)) {
    if (!file.endsWith('.json')) continue;
    const data = JSON.parse(fs.readFileSync(path.join(srcClientsDir, file), 'utf8'));

    if (data.clientId === 'star-media-influencer') {
      data.meta.facebookPageId = 'SM_FB_PAGE_001';
      data.meta.instagramAccountId = 'SM_IG_001';
      const setIds = (vid, ids) => {
        const v = data.videos.find((item) => item.videoId === vid);
        if (v) v.mediaIds = ids;
      };
      setIds('day01_creator_fraud_reel', ['SM_DAY01_IG_MEDIA', 'SM_DAY01_FB_POST']);
      setIds('day03_ugc_engine_reel', ['SM_DAY03_IG_MEDIA', 'SM_DAY03_FB_POST']);
      setIds('day05_creator_onboarding_reel', ['SM_DAY05_IG_MEDIA', 'SM_DAY05_FB_POST']);
      setIds('day09_trending_audio_reel', ['SM_DAY09_IG_MEDIA', 'SM_DAY09_FB_POST']);
    }

    if (data.clientId === 'lali-sah' && enableLaliSah) {
      data.enabled = true;
      data.videos = [
        {
          videoId: 'lali_day02_why_insurance',
          title: 'Day 2 - Why Understand Life Insurance',
          mediaIds: ['LALI_DAY02_IG_MEDIA'],
          topic: 'Why Life Insurance Matters for Family Protection',
          keywords: ['PROTECT'],
          allowEmojiTrigger: true,
          defaultCommentReply: 'Sent you simple life insurance basics in DM!',
          defaultDmReply:
            'Namaste! Thanks for reaching out to Lali Sah (Life Insurance Advisor, Rourkela). Life insurance helps protect your family lifestyle in simple terms. Call/WhatsApp +91 78489 78277 or ask your basic questions here!',
          approvedDetails:
            'Explains life insurance basics, cover amount, policy term, exclusions, and children future planning. Phone/WhatsApp +91 78489 78277.'
        }
      ];
    }

    fs.writeFileSync(path.join(clientsDir, file), JSON.stringify(data, null, 2));
  }

  const outboundCalls = [];
  const transport = async (call) => {
    outboundCalls.push(call);
    return { ok: true, id: `sent_${outboundCalls.length}` };
  };

  const app = createApp({
    clientsDir,
    dbPath: path.join(tmpDir, 'test.sqlite'),
    dryRun: false,
    appSecret: 'test_app_secret',
    verifyToken: 'test_verify_token',
    transport,
    captionFetcher
  });

  return {
    ...app,
    outboundCalls,
    cleanup: () => {
      app.store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };
}

test('Scenario 1: Keyword-only comment triggers exact video default reply (Star Media Day 01)', async () => {
  const h = setupTestHarness();
  try {
    const res = await h.processor.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'SM_IG_001',
          changes: [
            {
              field: 'comments',
              value: {
                id: 'cmt_kw_1',
                text: 'CREATORS',
                from: { id: 'ig_user_1' },
                media: { id: 'SM_DAY01_IG_MEDIA' },
                timestamp: new Date().toISOString()
              }
            }
          ]
        }
      ]
    });

    assert.equal(res[0].status, 'sent_default_reply');
    assert.equal(res[0].videoId, 'day01_creator_fraud_reel');
    assert.equal(res[0].reason, 'keyword');
    assert.equal(h.outboundCalls.length, 2); // Private Reply DM + Public Comment Reply
    assert.match(h.outboundCalls[0].body.message.text, /fake-follower check/i);
    assert.match(h.outboundCalls[1].body.message, /DM/i);
  } finally {
    h.cleanup();
  }
});

test('Scenario 2: Emoji-only comment (❤️ / 🔥 / 👏) triggers assigned video default reply', async () => {
  const h = setupTestHarness();
  try {
    for (const [idx, emoji] of ['❤️', '🔥', '👏'].entries()) {
      const res = await h.processor.handleWebhookPayload({
        object: 'instagram',
        entry: [
          {
            id: 'SM_IG_001',
            changes: [
              {
                field: 'comments',
                value: {
                  id: `cmt_emoji_${idx}`,
                  text: emoji,
                  from: { id: `ig_user_emoji_${idx}` },
                  media: { id: 'SM_DAY05_IG_MEDIA' },
                  timestamp: new Date().toISOString()
                }
              }
            ]
          }
        ]
      });
      assert.equal(res[0].status, 'sent_default_reply');
      assert.equal(res[0].videoId, 'day05_creator_onboarding_reel');
      assert.equal(res[0].reason, 'emoji_only');
    }
    assert.equal(h.outboundCalls.length, 6);
    assert.match(h.outboundCalls[0].body.message.text, /Verified Creator Network/i);
  } finally {
    h.cleanup();
  }
});

test('Scenario 3: Keyword + Emoji comment triggers exact video default reply', async () => {
  const h = setupTestHarness();
  try {
    const res = await h.processor.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'SM_IG_001',
          changes: [
            {
              field: 'comments',
              value: {
                id: 'cmt_kw_emoji_1',
                text: 'TREND 🔥👏',
                from: { id: 'ig_user_3' },
                media: { id: 'SM_DAY09_IG_MEDIA' },
                timestamp: new Date().toISOString()
              }
            }
          ]
        }
      ]
    });
    assert.equal(res[0].status, 'sent_default_reply');
    assert.equal(res[0].videoId, 'day09_trending_audio_reel');
    assert.equal(res[0].reason, 'keyword_and_emoji');
    assert.match(h.outboundCalls[0].body.message.text, /Trending Audio Forensics/i);
  } finally {
    h.cleanup();
  }
});

test('Scenario 4 & 5: Video isolation + AI follow-up question in comments', async () => {
  const h = setupTestHarness();
  try {
    // Question on Day 01 Reel
    const qRes = await h.processor.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'SM_IG_001',
          changes: [
            {
              field: 'comments',
              value: {
                id: 'cmt_q_1',
                text: 'Do you check fake followers for D2C tech brands?',
                from: { id: 'ig_user_4' },
                media: { id: 'SM_DAY01_IG_MEDIA' },
                timestamp: new Date().toISOString()
              }
            }
          ]
        }
      ]
    });
    assert.equal(qRes[0].status, 'sent_ai_comment_reply');
    assert.equal(qRes[0].videoId, 'day01_creator_fraud_reel');
    assert.match(h.outboundCalls[0].body.message, /10,000\+|10K\+/i);

    // Keyword belonging to Day 01 ("CREATORS") commented on Day 05 Reel MUST NOT trigger Day 01 reply
    const crossRes = await h.processor.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'SM_IG_001',
          changes: [
            {
              field: 'comments',
              value: {
                id: 'cmt_cross_1',
                text: 'CREATORS',
                from: { id: 'ig_user_5' },
                media: { id: 'SM_DAY05_IG_MEDIA' },
                timestamp: new Date().toISOString()
              }
            }
          ]
        }
      ]
    });
    assert.equal(crossRes[0].status, 'sent_ai_comment_reply');
    assert.equal(crossRes[0].videoId, 'day05_creator_onboarding_reel');
    assert.doesNotMatch(crossRes[0].reply, /Creator Fraud Reel/i);
  } finally {
    h.cleanup();
  }
});

test('Scenario 6, 7 & 9: Comment Private Reply -> IG DM Follow-up -> Multi-turn Memory -> No Duplicates', async () => {
  const h = setupTestHarness();
  try {
    // Step A: User comments JOIN on Day 05 Reel
    await h.processor.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'SM_IG_001',
          changes: [
            {
              field: 'comments',
              value: {
                id: 'cmt_join_101',
                text: 'JOIN',
                from: { id: 'ig_user_101' },
                media: { id: 'SM_DAY05_IG_MEDIA' },
                timestamp: new Date().toISOString()
              }
            }
          ]
        }
      ]
    });

    // Step B: User opens IG DM and asks a follow-up question
    const dm1 = await h.processor.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'SM_IG_001',
          messaging: [
            {
              sender: { id: 'ig_user_101' },
              recipient: { id: 'SM_IG_001' },
              timestamp: Date.now(),
              message: {
                mid: 'mid_ig_1',
                text: 'I have 45K followers in tech, how do payouts work?'
              }
            }
          ]
        }
      ]
    });

    assert.equal(dm1[0].status, 'sent_ai_dm_reply');
    assert.equal(dm1[0].videoId, 'day05_creator_onboarding_reel');
    assert.match(dm1[0].reply, /escrow/i);

    // Step C: Same user sends a 2nd follow-up DM — must remember context & NOT repeat welcome
    const dm2 = await h.processor.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'SM_IG_001',
          messaging: [
            {
              sender: { id: 'ig_user_101' },
              recipient: { id: 'SM_IG_001' },
              timestamp: Date.now(),
              message: {
                mid: 'mid_ig_2',
                text: 'What is the website to apply?'
              }
            }
          ]
        }
      ]
    });

    assert.equal(dm2[0].status, 'sent_ai_dm_reply');
    assert.doesNotMatch(dm2[0].reply, /Thanks for messaging Star Media/i);
    assert.match(dm2[0].reply, /starmediainfluencer\.com/i);

    // Step D: Duplicate webhook delivery of mid_ig_2 MUST be skipped
    const dup = await h.processor.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'SM_IG_001',
          messaging: [
            {
              sender: { id: 'ig_user_101' },
              recipient: { id: 'SM_IG_001' },
              timestamp: Date.now(),
              message: {
                mid: 'mid_ig_2',
                text: 'What is the website to apply?'
              }
            }
          ]
        }
      ]
    });
    assert.equal(dup[0].status, 'duplicate_skipped');

    // Step E: Echo message MUST be ignored (no infinite loop)
    const echo = await h.processor.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'SM_IG_001',
          messaging: [
            {
              sender: { id: 'SM_IG_001' },
              recipient: { id: 'ig_user_101' },
              timestamp: Date.now(),
              message: {
                mid: 'mid_echo_1',
                is_echo: true,
                text: 'Echo'
              }
            }
          ]
        }
      ]
    });
    assert.equal(echo[0].status, 'ignored_echo_dm');
  } finally {
    h.cleanup();
  }
});

test('Scenario 8: Facebook Page Comment -> Private Reply -> Facebook Messenger Follow-Up', async () => {
  const h = setupTestHarness();
  try {
    // User comments UGC on Star Media Facebook Post
    const fbCmt = await h.processor.handleWebhookPayload({
      object: 'page',
      entry: [
        {
          id: 'SM_FB_PAGE_001',
          changes: [
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: 'fb_cmt_202',
                post_id: 'SM_DAY03_FB_POST',
                from: { id: 'fb_user_202' },
                message: 'UGC',
                created_time: Math.floor(Date.now() / 1000)
              }
            }
          ]
        }
      ]
    });
    assert.equal(fbCmt[0].status, 'sent_default_reply');
    assert.equal(fbCmt[0].videoId, 'day03_ugc_engine_reel');

    // User follows up in Facebook Messenger
    const fbDm = await h.processor.handleWebhookPayload({
      object: 'page',
      entry: [
        {
          id: 'SM_FB_PAGE_001',
          messaging: [
            {
              sender: { id: 'fb_user_202' },
              recipient: { id: 'SM_FB_PAGE_001' },
              timestamp: Date.now(),
              message: {
                mid: 'fb_mid_202',
                text: 'Does your UGC help Meta Ads CTR?'
              }
            }
          ]
        }
      ]
    });
    assert.equal(fbDm[0].status, 'sent_ai_dm_reply');
    assert.equal(fbDm[0].platform, 'facebook_messenger');
    assert.equal(fbDm[0].videoId, 'day03_ugc_engine_reel');
    assert.match(fbDm[0].reply, /68%|CTR/i);
  } finally {
    h.cleanup();
  }
});

test('Scenario 10: Two different clients receiving messages simultaneously stay strictly isolated', async () => {
  const h = setupTestHarness({ enableLaliSah: true });
  try {
    const res = await h.processor.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'SM_IG_001',
          changes: [
            {
              field: 'comments',
              value: {
                id: 'cmt_dual_sm',
                text: '❤️',
                from: { id: 'user_sm_99' },
                media: { id: 'SM_DAY01_IG_MEDIA' },
                timestamp: new Date().toISOString()
              }
            }
          ]
        },
        {
          id: '17841480341719096', // Lali Sah IG ID
          messaging: [
            {
              sender: { id: 'user_lali_88' },
              recipient: { id: '17841480341719096' },
              timestamp: Date.now(),
              message: {
                mid: 'mid_lali_88',
                text: 'What is exact premium and guaranteed return for 20 lakh policy?'
              }
            }
          ]
        }
      ]
    });

    assert.equal(res[0].clientId, 'star-media-influencer');
    assert.equal(res[0].status, 'sent_default_reply');
    assert.equal(res[1].clientId, 'lali-sah');
    assert.equal(res[1].status, 'sent_ai_dm_reply');
    assert.equal(res[1].needsHumanAttention, true);
    assert.match(res[1].reply, /78489 78277/);
    assert.doesNotMatch(res[1].reply, /Star Media/i);
    assert.equal(h.store.getEscalations(10).length, 1);

    // Also test simultaneous live AI DMs for both clients without escalation
    const aiDual = await h.processor.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'SM_IG_001',
          messaging: [
            {
              sender: { id: 'user_sm_budget' },
              recipient: { id: 'SM_IG_001' },
              timestamp: Date.now(),
              message: {
                mid: 'mid_sm_budget_1',
                text: 'What are your campaign budget tiers?'
              }
            }
          ]
        },
        {
          id: '17841480341719096',
          messaging: [
            {
              sender: { id: 'user_lali_basics' },
              recipient: { id: '17841480341719096' },
              timestamp: Date.now(),
              message: {
                mid: 'mid_lali_basics_1',
                text: 'What 3 things should I check before choosing a life insurance policy?'
              }
            }
          ]
        }
      ]
    });

    assert.equal(aiDual[0].clientId, 'star-media-influencer');
    assert.match(aiDual[0].reply, /Starter|Growth|Scale/i);
    assert.doesNotMatch(aiDual[0].reply, /Lali|78489/i);
    assert.equal(aiDual[1].clientId, 'lali-sah');
    assert.match(aiDual[1].reply, /cover amount|term|exclusion/i);
    assert.doesNotMatch(aiDual[1].reply, /Star Media|63765/i);
  } finally {
    h.cleanup();
  }
});

test('HTTP Server: /webhook verification and X-Hub-Signature-256 enforcement', async () => {
  const h = setupTestHarness();
  await new Promise((resolve) => h.server.listen(0, resolve));
  const { port } = h.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const verifyOk = await fetch(
      `${baseUrl}/webhook?hub.mode=subscribe&hub.verify_token=test_verify_token&hub.challenge=CHALLENGE_123`
    );
    assert.equal(verifyOk.status, 200);
    assert.equal(await verifyOk.text(), 'CHALLENGE_123');

    const body = JSON.stringify({ object: 'instagram', entry: [] });
    const badSigRes = await fetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-hub-signature-256': 'sha256=deadbeef'
      },
      body
    });
    assert.equal(badSigRes.status, 401);

    const validSig =
      'sha256=' + crypto.createHmac('sha256', 'test_app_secret').update(body).digest('hex');
    const goodSigRes = await fetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-hub-signature-256': validSig
      },
      body
    });
    assert.equal(goodSigRes.status, 200);
  } finally {
    h.server.close();
    h.cleanup();
  }
});

test('Scenario 11: Scheduled Reel auto-matches via caption without pre-configured mediaId and caches result', async () => {
  let captionFetchCount = 0;
  const h = setupTestHarness({
    captionFetcher: async ({ mediaId }) => {
      captionFetchCount += 1;
      if (mediaId === 'IG_SCHEDULED_999') {
        return 'Creator ho? Abhi comment karo "JOIN" aur verified roster mein aao!';
      }
      return null;
    }
  });

  try {
    // 1st comment on brand-new scheduled Reel (emoji-only 🔥)
    const r1 = await h.processor.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'SM_IG_001',
          changes: [
            {
              field: 'comments',
              value: {
                id: 'cmt_sched_1',
                text: '🔥',
                from: { id: 'ig_sched_user_1' },
                media: { id: 'IG_SCHEDULED_999' },
                timestamp: new Date().toISOString()
              }
            }
          ]
        }
      ]
    });

    assert.equal(r1[0].status, 'sent_default_reply');
    assert.equal(r1[0].videoId, 'day05_creator_onboarding_reel');
    assert.equal(r1[0].reason, 'emoji_only');
    assert.equal(captionFetchCount, 1);

    // 2nd comment on same scheduled Reel hits SQLite cache (no extra caption fetch!)
    const r2 = await h.processor.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'SM_IG_001',
          changes: [
            {
              field: 'comments',
              value: {
                id: 'cmt_sched_2',
                text: 'JOIN',
                from: { id: 'ig_sched_user_2' },
                media: { id: 'IG_SCHEDULED_999' },
                timestamp: new Date().toISOString()
              }
            }
          ]
        }
      ]
    });

    assert.equal(r2[0].status, 'sent_default_reply');
    assert.equal(r2[0].videoId, 'day05_creator_onboarding_reel');
    assert.equal(captionFetchCount, 1);
  } finally {
    h.cleanup();
  }
});

test('Scenario 12: All 10-day scheduled posts/Reels match via captionHints or quoted keywords with short Hinglish DMs', async () => {
  const captionsByMedia = {
    IG_DAY03: 'Aapke Meta Ads par click nahi aa rahe? Abhi DM karo "UGC"',
    IG_DAY04: 'Pehli line weak = poori Reel dead. Creative Hook Engineering se Reels viral banayein!',
    IG_DAY06: 'Views aa gaye, par sales kitni aayi? DM "ROAS" to scale!',
    IG_DAY07: '20 se 50 influencers ko ek saath handle karne mein tension? 100% On-Time Delivery SLA!',
    IG_DAY08: '10,000+ hand-verified Indian creators har category mein. DM "ROSTER"!',
    IG_DAY10: '50K budget ho ya 15L+? Check karein aur DM "SCALE"!'
  };

  const h = setupTestHarness({
    captionFetcher: async ({ mediaId }) => captionsByMedia[mediaId] || null
  });

  try {
    const cases = [
      ['IG_DAY03', 'UGC', 'day03_ugc_engine_reel', /\+68% Ad CTR Lift/i],
      ['IG_DAY04', 'HOOK', 'day04_hook_rule_static', /Pehle 2 seconds/i],
      ['IG_DAY06', 'ROAS', 'day06_performance_roi_carousel', /32% Lower CAC/i],
      ['IG_DAY07', 'SLA', 'day07_campaign_management_reel', /100% On-Time SLA/i],
      ['IG_DAY08', 'ROSTER', 'day08_creator_ecosystem_static', /12\+ niches/i],
      ['IG_DAY10', 'SCALE', 'day10_budget_blueprint_carousel', /Starter, Growth aur Scale/i]
    ];

    for (const [idx, [mediaId, commentText, expectedVideoId, expectedDmRegex]] of cases.entries()) {
      const beforeCalls = h.outboundCalls.length;
      const res = await h.processor.handleWebhookPayload({
        object: 'instagram',
        entry: [
          {
            id: 'SM_IG_001',
            changes: [
              {
                field: 'comments',
                value: {
                  id: `cmt_10day_${idx}`,
                  text: commentText,
                  from: { id: `ig_10day_user_${idx}` },
                  media: { id: mediaId },
                  timestamp: new Date().toISOString()
                }
              }
            ]
          }
        ]
      });

      assert.equal(res[0].status, 'sent_default_reply');
      assert.equal(res[0].videoId, expectedVideoId);
      assert.equal(h.outboundCalls.length - beforeCalls, 2);
      assert.match(h.outboundCalls[beforeCalls].body.message.text, expectedDmRegex);
    }
  } finally {
    h.cleanup();
  }
});
