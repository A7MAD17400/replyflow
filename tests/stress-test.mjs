/**
 * ReplyFlow — Isolated Production Stress & Resilience Test Suite
 * Uses real Node 24 built-in SQLite (node:sqlite) emulating Cloudflare D1 + Mock Meta Graph API.
 * Exercises the ACTUAL src/worker.js fetch() & scheduled() handlers with ZERO production side effects.
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.js';
import { runPeriodicRetention } from '../src/d1-store.js';
import { parseMetaUsageHeaders } from '../src/meta-rate-limiter.js';

// =========================================================================
// 1. REAL SQLITE-BACKED CLOUDFLARE D1 ADAPTER (With Query & Row Telemetry)
// =========================================================================
class MockD1Database {
  constructor() {
    this.sqlite = new DatabaseSync(':memory:');
    this.stats = { totalQueries: 0, maxQueriesInTick: 0, tickQueries: 0, rowsWritten: 0 };
  }
  resetTick() {
    this.stats.tickQueries = 0;
  }
  _recordQuery(writes = 0) {
    this.stats.totalQueries += 1;
    this.stats.tickQueries += 1;
    this.stats.rowsWritten += writes;
    if (this.stats.tickQueries > this.stats.maxQueriesInTick) {
      this.stats.maxQueriesInTick = this.stats.tickQueries;
    }
  }
  prepare(sql) {
    const self = this;
    const makeStmt = (params = []) => ({
      sql,
      params,
      bind(...args) {
        return makeStmt(args.map(v => (v === undefined ? null : v)));
      },
      async first() {
        self._recordQuery(0);
        const row = self.sqlite.prepare(sql).get(...params);
        return row || null;
      },
      async all() {
        self._recordQuery(0);
        const results = self.sqlite.prepare(sql).all(...params);
        return { results, success: true };
      },
      async run() {
        const info = self.sqlite.prepare(sql).run(...params);
        const changes = Number(info?.changes || 0);
        self._recordQuery(changes);
        return { success: true, meta: { changes, last_row_id: info?.lastInsertRowid || 0 } };
      }
    });
    return makeStmt([]);
  }
  async batch(stmts) {
    // Execute atomically and synchronously just like Cloudflare D1's SQLite batch transaction!
    const results = [];
    this.sqlite.exec('BEGIN');
    try {
      for (const s of stmts) {
        const trimmed = s.sql.trim().toUpperCase();
        if (trimmed.startsWith('SELECT')) {
          this._recordQuery(0);
          const rows = this.sqlite.prepare(s.sql).all(...s.params);
          results.push({ results: rows, success: true });
        } else {
          const info = this.sqlite.prepare(s.sql).run(...s.params);
          const changes = Number(info?.changes || 0);
          this._recordQuery(changes);
          results.push({ success: true, meta: { changes, last_row_id: info?.lastInsertRowid || 0 } });
        }
      }
      this.sqlite.exec('COMMIT');
    } catch (e) {
      this.sqlite.exec('ROLLBACK');
      throw e;
    }
    return results;
  }
}

class MockKV {
  constructor() { this.map = new Map(); this.writes = 0; }
  async get(k) { return this.map.get(k) ?? null; }
  async put(k, v) { this.writes += 1; this.map.set(k, v); }
  async delete(k) { this.map.delete(k); }
}

// =========================================================================
// 2. MOCK META GRAPH API SERVER (Tracks every call, template, rate limit)
// =========================================================================
function createMockMeta() {
  const state = {
    calls: [],
    publicRepliesByComment: new Map(),
    privateRepliesByComment: new Map(),
    dmsByRecipient: new Map(),
    profileCalls: 0,
    templateCounts: { generic: 0, button: 0, text: 0, quick_replies: 0 },
    injectRateLimitForAccount: new Map(), // externalId -> { code, headers }
    injectAppRateLimit: null,
    injectTransientFailuresRemaining: 0,
    failAfterPublicReplyForComment: new Set(),
    followerMap: new Map(), // senderId -> boolean
    tickFetches: 0,
    maxFetchesInTick: 0
  };

  const resetTick = () => { state.tickFetches = 0; };

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    state.tickFetches += 1;
    if (state.tickFetches > state.maxFetchesInTick) state.maxFetchesInTick = state.tickFetches;

    const method = init.method || 'GET';
    const bodyObj = init.body ? JSON.parse(init.body) : null;
    state.calls.push({ url: u, method, body: bodyObj });

    // 1. Injected App-Level Rate Limit (#4)
    if (state.injectAppRateLimit) {
      const cfg = state.injectAppRateLimit;
      return new Response(JSON.stringify({ error: { code: 4, message: '(#4) Application request limit reached' } }), {
        status: 400,
        headers: {
          'content-type': 'application/json',
          'x-app-usage': JSON.stringify(cfg.appUsage || { call_count: 98, total_cputime: 92, total_time: 95 })
        }
      });
    }

    // 2. Injected Transient 503 Network/Server Error
    if (state.injectTransientFailuresRemaining > 0) {
      state.injectTransientFailuresRemaining -= 1;
      return new Response(JSON.stringify({ error: { code: 2, message: 'Temporary Meta outage' } }), {
        status: 503,
        headers: { 'content-type': 'application/json', 'retry-after': '1' }
      });
    }

    // 3. Public Comment Reply: /{commentId}/replies or /{commentId}/comments
    const cmtMatch = u.match(/graph\.facebook\.com\/v[\d.]+\/([^/?]+)\/(replies|comments)/);
    if (cmtMatch && method === 'POST') {
      const commentId = cmtMatch[1];
      const extAcc = commentId.startsWith('accA_') ? '111' : (commentId.startsWith('accB_') ? '222' : '111');
      if (state.injectRateLimitForAccount.has(extAcc)) {
        const cfg = state.injectRateLimitForAccount.get(extAcc);
        return new Response(JSON.stringify({ error: { code: cfg.code || 80001, message: 'Account BUC rate limit reached' } }), {
          status: 400,
          headers: {
            'content-type': 'application/json',
            'x-business-use-case-usage': JSON.stringify({
              [extAcc]: [{ type: 'instagram', call_count: 100, total_cputime: 85, total_time: 92, estimated_time_to_regain_access: cfg.regainMin ?? 5 }]
            })
          }
        });
      }
      state.publicRepliesByComment.set(commentId, (state.publicRepliesByComment.get(commentId) || 0) + 1);
      return new Response(JSON.stringify({ id: `rep_${commentId}` }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-app-usage': JSON.stringify({ call_count: 12, total_cputime: 8, total_time: 10 })
        }
      });
    }

    // 4. Messages Endpoint: /{igUserId}/messages
    const msgMatch = u.match(/graph\.facebook\.com\/v[\d.]+\/([^/?]+)\/messages/);
    if (msgMatch && method === 'POST') {
      const extId = msgMatch[1];
      if (state.injectRateLimitForAccount.has(extId)) {
        const cfg = state.injectRateLimitForAccount.get(extId);
        return new Response(JSON.stringify({ error: { code: cfg.code || 80001, message: 'Account BUC rate limit reached' } }), {
          status: 400,
          headers: {
            'content-type': 'application/json',
            'x-business-use-case-usage': JSON.stringify({
              [extId]: [{ type: 'instagram', call_count: 100, total_cputime: 88, total_time: 94, estimated_time_to_regain_access: cfg.regainMin ?? 5 }]
            })
          }
        });
      }

      const commentId = bodyObj?.recipient?.comment_id;
      const recipientId = bodyObj?.recipient?.id || (commentId ? `igsid_${commentId}` : 'igsid_x');

      // Simulated crash mid-delivery (throws after public reply already checkpointed!)
      if (commentId && state.failAfterPublicReplyForComment.has(commentId)) {
        state.failAfterPublicReplyForComment.delete(commentId);
        throw new Error('SIMULATED_WORKER_CRASH_MID_JOB');
      }

      // Track template type used (Instagram rejects 'button' on Private Replies in real life!)
      const tplType = bodyObj?.message?.attachment?.payload?.template_type;
      if (tplType === 'generic') state.templateCounts.generic += 1;
      else if (tplType === 'button') state.templateCounts.button += 1;
      else if (bodyObj?.message?.quick_replies) state.templateCounts.quick_replies += 1;
      else state.templateCounts.text += 1;

      if (commentId) {
        if (state.privateRepliesByComment.has(commentId)) {
          return new Response(JSON.stringify({ error: { code: 100, message: 'Comment already has a reply' } }), { status: 400 });
        }
        state.privateRepliesByComment.set(commentId, 1);
      } else {
        state.dmsByRecipient.set(recipientId, (state.dmsByRecipient.get(recipientId) || 0) + 1);
        state.lastDmBodyByRecipient = state.lastDmBodyByRecipient || new Map();
        state.lastDmBodyByRecipient.set(recipientId, bodyObj);
      }

      return new Response(JSON.stringify({ recipient_id: recipientId, message_id: `mid_${Date.now()}_${Math.random()}` }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-app-usage': JSON.stringify({ call_count: 15, total_cputime: 10, total_time: 12 }),
          'x-business-use-case-usage': JSON.stringify({
            [extId]: [{ type: 'instagram', call_count: 18, total_cputime: 12, total_time: 14, estimated_time_to_regain_access: 0 }]
          })
        }
      });
    }

    // 4b. Active IG Stories Lookup: /{extId}/stories
    const storiesMatch = u.match(/graph\.facebook\.com\/v[\d.]+\/([^/?]+)\/stories/);
    if (storiesMatch && method === 'GET') {
      state.storiesCalls = (state.storiesCalls || 0) + 1;
      return new Response(JSON.stringify({
        data: [
          { id: 'story_live_001', media_type: 'VIDEO', thumbnail_url: 'https://cdn.test/s1.jpg', timestamp: new Date().toISOString() },
          { id: 'story_live_002', media_type: 'IMAGE', media_url: 'https://cdn.test/s2.jpg', timestamp: new Date().toISOString() }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    // 5. User Profile Lookup: /{senderId}?fields=...
    const profMatch = u.match(/graph\.facebook\.com\/v[\d.]+\/([^/?]+)\?fields=/);
    if (profMatch && method === 'GET') {
      state.profileCalls += 1;
      const sid = profMatch[1];
      const isF = state.followerMap.get(sid) ?? false;
      const uname = state.usernameMap?.get(sid) || `user_${sid}`;
      return new Response(JSON.stringify({ id: sid, username: uname, name: `User ${sid}`, is_user_follow_business: isF }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-app-usage': JSON.stringify({ call_count: 10, total_cputime: 5, total_time: 8 })
        }
      });
    }

    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  return { state, mockFetch, resetTick };
}

// =========================================================================
// 3. HARNESS HELPERS
// =========================================================================
async function runRequest(env, req) {
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(p); } };
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending);
  return res;
}

async function runCron(env) {
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(p); } };
  await worker.scheduled({}, env, ctx);
  await Promise.all(pending);
}

async function seedEnv() {
  const dbMock = new MockD1Database();
  const kvMock = new MockKV();
  const env = { DB: dbMock, STATE_KV: kvMock };

  // Initialize base state via /health
  await runRequest(env, new Request('https://replyflow.test/health'));

  // Seed 2 live OAuth IG accounts + 2 active automations (one with Follow Gate + chained extra DM!)
  const now = new Date().toISOString();
  const coreRow = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const main = JSON.parse(coreRow.v);
  main.settings.mode = 'live';
  main.settings.appSecret = ''; // empty for unsigned mock webhook test (signature check tested separately in Scenario 26)
  main.settings.requireWebhookSignature = false;
  main.settings.minDelaySec = 0; // disable real wall-clock sleep in stress tests
  main.settings.maxDelaySec = 0;
  main.settings.maxDmsPerHour = 700;
  main.accounts = [
    { id: 'acc_a', platform: 'instagram', name: 'Movies IG', handle: '@creator_one', externalId: '111', pageId: 'pg_111', accessToken: 'SECRET_PAGE_TOKEN_A', tokenType: 'page', preferredDmTemplate: 'generic', connectedVia: 'oauth', webhookSubscribed: true, active: true, createdAt: now },
    { id: 'acc_b', platform: 'instagram', name: 'Gaming IG', handle: '@creator_two', externalId: '222', pageId: 'pg_222', accessToken: 'SECRET_PAGE_TOKEN_B', tokenType: 'page', preferredDmTemplate: 'generic', connectedVia: 'oauth', webhookSubscribed: true, active: true, createdAt: now }
  ];
  main.automations = [
    {
      id: 'auto_a', accountId: 'acc_a', name: 'Movies Reel Auto', active: true, postId: 'reel_1', postIds: ['reel_1'],
      triggerType: 'any', keywords: [], excludeKeywords: [],
      publicReply: { enabled: true, variations: ['بعتلك على الخاص', 'بص في الخاص'] },
      dmFlow: {
        enabled: true,
        opening: { enabled: false },
        followGate: { enabled: false },
        message: 'اتفضل اللينك',
        buttons: [{ id: 'b1', type: 'url', label: 'اللينك', value: 'https://movies.example/watch' }]
      },
      flow: {
        nodes: [
          { id: 't1', type: 'trigger', data: { accountId: 'acc_a', postId: 'reel_1', postIds: ['reel_1'], triggerType: 'any' } },
          { id: 'r1', type: 'public_reply', data: { variations: ['بعتلك على الخاص', 'بص في الخاص'] } },
          { id: 'd1', type: 'dm_message', data: { message: 'اتفضل اللينك', buttons: [{ id: 'b1', type: 'url', label: 'اللينك', value: 'https://movies.example/watch' }] } },
          { id: 'd2', type: 'dm_message', data: { message: 'رسالة ثانية بعد رد المستخدم فقط', buttons: [] } }
        ],
        edges: [
          { id: 'e1', from: 't1', fromPort: 'out', to: 'r1' },
          { id: 'e2', from: 't1', fromPort: 'out', to: 'd1' },
          { id: 'e3', from: 'd1', fromPort: 'out', to: 'd2' }
        ]
      },
      stats: { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0 }
    },
    {
      id: 'auto_b', accountId: 'acc_b', name: 'Gaming Reel Auto', active: true, postId: 'reel_2', postIds: ['reel_2'],
      triggerType: 'any', keywords: [], excludeKeywords: [],
      publicReply: { enabled: true, variations: ['بعتلك في الـ DM'] },
      dmFlow: {
        enabled: true,
        opening: { enabled: true, message: 'أهلاً دوس START', buttonText: 'START' },
        followGate: { enabled: true, message: 'ممكن تعمل فولو؟', notFollowingMessage: 'لسه مش عامل فولو', buttonText: 'عملت فولو' },
        message: 'اتفضل يا بطل',
        buttons: [{ id: 'b2', type: 'url', label: 'اللينك', value: 'https://gaming.example/deal' }]
      },
      stats: { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0 }
    }
  ];
  main.posts = [
    { id: 'reel_1', accountId: 'acc_a', title: 'Horror Reel', type: 'reel' },
    { id: 'reel_2', accountId: 'acc_b', title: 'Gaming Reel', type: 'reel' }
  ];
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(main), now).run();
  return { env, dbMock, kvMock };
}

function makeCommentWebhook(extId, postId, commentId, username, text = 'لينك', createdTimeSec = null) {
  const val = { id: commentId, text, from: { username }, media: { id: postId } };
  if (createdTimeSec) val.created_time = createdTimeSec;
  return new Request('https://replyflow.test/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ object: 'instagram', entry: [{ id: extId, changes: [{ field: 'comments', value: val }] }] })
  });
}

function makeDmWebhook(extId, senderId, { text = '', payload = '', mid = '' } = {}) {
  const ev = { sender: { id: senderId } };
  if (payload) ev.postback = { payload, title: text || 'START', mid: mid || `pb_${Date.now()}_${Math.random()}` };
  else ev.message = { text, mid: mid || `m_${Date.now()}_${Math.random()}` };
  return new Request('https://replyflow.test/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ object: 'instagram', entry: [{ id: extId, messaging: [ev] }] })
  });
}

// =========================================================================
// 4. EXECUTE ALL 7 STRESS & RESILIENCE SCENARIOS
// =========================================================================
const results = [];

async function runTest(name, fn) {
  const t0 = Date.now();
  const mock = createMockMeta();
  globalThis.fetch = mock.mockFetch;
  try {
    const metrics = await fn(mock);
    results.push({ name, status: 'PASS', ms: Date.now() - t0, metrics });
    console.log(`✅ PASS: ${name} (${Date.now() - t0}ms)`, JSON.stringify(metrics));
  } catch (err) {
    results.push({ name, status: 'FAIL', ms: Date.now() - t0, error: err.message });
    console.error(`❌ FAIL: ${name}:`, err);
    throw err;
  }
}

// SCENARIO 1: 50 comments + 15 duplicate webhook replays + template optimization
await runTest('1. 50 Comments + 15 Duplicate Webhooks + Generic-First Template', async (mock) => {
  const { env, dbMock } = await seedEnv();
  for (let i = 1; i <= 50; i++) {
    mock.resetTick();
    dbMock.resetTick();
    await runRequest(env, makeCommentWebhook('111', 'reel_1', `accA_c${i}`, `fan_${i}`, 'لينك'));
    assert.ok(mock.state.tickFetches <= 36, `Webhook subrequests ${mock.state.tickFetches} exceeded 36`);
  }
  // Replay 15 duplicates simultaneously
  await Promise.all(
    Array.from({ length: 15 }, (_, idx) => runRequest(env, makeCommentWebhook('111', 'reel_1', `accA_c${idx + 1}`, `fan_${idx + 1}`, 'لينك')))
  );
  assert.equal(mock.state.publicRepliesByComment.size, 50, 'Must send exactly 50 unique public replies');
  assert.equal(mock.state.privateRepliesByComment.size, 50, 'Must send exactly 50 unique private replies');
  for (const [, count] of mock.state.publicRepliesByComment) assert.equal(count, 1, 'No duplicate public replies');
  assert.equal(mock.state.templateCounts.generic, 50, 'Instagram should use Generic template FIRST (1 call per DM)');
  assert.equal(mock.state.templateCounts.button, 0, 'Zero wasted failing Button template calls on IG');
  assert.equal(mock.state.dmsByRecipient.size, 0, 'Meta Policy: NEVER send 2nd chained DM immediately after Private Reply!');
  return {
    delivered: 50,
    duplicatesBlocked: 15,
    genericFirstCalls: mock.state.templateCounts.generic,
    wastedButtonCalls: mock.state.templateCounts.button,
    maxSubrequestsPerTick: mock.state.maxFetchesInTick,
    maxD1QueriesPerTick: dbMock.stats.maxQueriesInTick
  };
});

// SCENARIO 2: Multi-Account Isolation under Account-Level BUC Rate Limit (#80001)
await runTest('2. Multi-Account Isolation (Account A #80001 BUC Limit Never Blocks Account B)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  mock.state.injectRateLimitForAccount.set('111', { code: 80001, regainMin: 10 });

  // Send 5 comments to Account A (blocked!) and 5 comments to Account B (healthy!)
  for (let i = 1; i <= 5; i++) {
    await runRequest(env, makeCommentWebhook('111', 'reel_1', `accA_rl_${i}`, `uA_${i}`));
    await runRequest(env, makeCommentWebhook('222', 'reel_2', `accB_ok_${i}`, `uB_${i}`));
  }

  // Account B MUST deliver all 5 while Account A is queued cleanly!
  let accBPriv = 0;
  for (const [k] of mock.state.privateRepliesByComment) if (k.startsWith('accB_ok_')) accBPriv++;
  assert.equal(accBPriv, 5, 'Healthy Account B must deliver 100% while Account A is rate-limited');

  const pendingA = (await dbMock.prepare("SELECT COUNT(*) AS c FROM delivery_queue WHERE account_id = 'acc_a' AND status = 'pending'").first()).c;
  assert.equal(pendingA, 5, 'All 5 Account A comments must be safely preserved in delivery_queue');

  // Clear Account A block & expire its timer, then run budget-safe Cron ticks -> all 5 deliver cleanly!
  mock.state.injectRateLimitForAccount.delete('111');
  await dbMock.prepare("UPDATE rate_limit_state SET blocked_until = 1 WHERE scope = 'account:acc_a'").run();
  for (let t = 0; t < 4; t++) {
    await dbMock.prepare("UPDATE delivery_queue SET next_run_at = 0 WHERE account_id = 'acc_a' AND status = 'pending'").run();
    await runCron(env);
  }

  let accAPriv = 0;
  for (const [k] of mock.state.privateRepliesByComment) if (k.startsWith('accA_rl_')) accAPriv++;
  assert.equal(accAPriv, 5, 'Account A must automatically resume and deliver all 5 queued comments after cooldown');
  return { accBDeliveredWhileABlocked: accBPriv, accAQueuedSafely: pendingA, accADeliveredAfterCooldown: accAPriv };
});

// SCENARIO 3: App-Level #4 Limit + Transient 503 Failures + Cron Recovery
await runTest('3. App-Level #4 Pause + Transient 503 Failures + Full Recovery', async (mock) => {
  const { env, dbMock } = await seedEnv();
  mock.state.injectAppRateLimit = { appUsage: { call_count: 98, total_cputime: 90, total_time: 95 } };

  for (let i = 1; i <= 6; i++) {
    await runRequest(env, makeCommentWebhook('111', 'reel_1', `accA_app_${i}`, `uApp_${i}`));
  }
  const callsBeforeCron = mock.state.calls.length;
  // Cron runs while app is blocked -> must make 0 external Meta calls!
  await runCron(env);
  assert.equal(mock.state.calls.length, callsBeforeCron, 'Cron must make ZERO Meta calls while App scope is blocked');

  // Clear App block, inject 2 transient 503 outages, run budget-safe Cron ticks (first tick sends 1 cautious probe!) -> all 6 recover!
  mock.state.injectAppRateLimit = null;
  mock.state.injectTransientFailuresRemaining = 2;
  await dbMock.prepare("UPDATE rate_limit_state SET blocked_until = 1 WHERE scope = 'app'").run();
  for (let t = 0; t < 6; t++) {
    await dbMock.prepare("UPDATE delivery_queue SET next_run_at = 0 WHERE status = 'pending'").run();
    await runCron(env);
  }

  assert.equal(mock.state.privateRepliesByComment.size, 6, 'All 6 jobs must eventually succeed after App cooldown & 503 recovery');
  return { skippedCallsDuringAppBlock: 0, recoveredAfterOutage: mock.state.privateRepliesByComment.size };
});

// SCENARIO 4: Worker Crash Mid-Job (Public Reply Succeeded, Crashed Before DM!)
await runTest('4. Worker Crash Mid-Job Recovery (Zero Duplicate Public Reply)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  mock.state.failAfterPublicReplyForComment.add('accA_crash_1');

  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'accA_crash_1', 'crash_user'));
  assert.equal(mock.state.publicRepliesByComment.get('accA_crash_1'), 1, 'Public reply succeeded before simulated crash');
  assert.equal(mock.state.privateRepliesByComment.has('accA_crash_1'), false, 'DM had not succeeded yet');

  // Simulate expired lease & Cron wakeup
  await dbMock.prepare("UPDATE delivery_queue SET next_run_at = 0, lease_until = 0 WHERE comment_id = 'accA_crash_1'").run();
  await runCron(env);

  assert.equal(mock.state.publicRepliesByComment.get('accA_crash_1'), 1, 'CRITICAL: Must NOT duplicate public reply on crash recovery!');
  assert.equal(mock.state.privateRepliesByComment.get('accA_crash_1'), 1, 'Must complete unfinished DM step cleanly');
  return { publicRepliesSent: 1, privateRepliesSent: 1, checkpointVerified: true };
});

// SCENARIO 5: Meta Policy Compliance (7-Day Comment Window, Pending Follow-Ups on 24h Window, Cache vs Live Follow Gate)
await runTest('5. Meta Policy (7-Day Window + 24h Pending Followup + Live Follow Gate vs Cache)', async (mock) => {
  const { env } = await seedEnv();
  // 5a: Comment 8 days old -> DM MUST expire without calling Meta Messages API!
  const eightDaysAgoSec = Math.floor((Date.now() - 8 * 24 * 3600 * 1000) / 1000);
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'accA_old8d', 'old_user', 'لينك', eightDaysAgoSec));
  assert.equal(mock.state.privateRepliesByComment.has('accA_old8d'), false, 'Must NOT send Private Reply to comment older than 7 days');

  // 5b: Chained extra DM waits for user DM reply (24h window)
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'accA_chain1', 'chain_fan'));
  assert.equal(mock.state.privateRepliesByComment.get('accA_chain1'), 1, 'First Private Reply sent');
  assert.equal(mock.state.dmsByRecipient.get('igsid_accA_chain1') || 0, 0, 'Chained 2nd DM MUST wait for user response');
  await runRequest(env, makeDmWebhook('111', 'igsid_accA_chain1', { text: 'شكراً!' }));
  assert.equal(mock.state.dmsByRecipient.get('igsid_accA_chain1'), 1, 'Chained 2nd DM delivered once user replied (24h window open)');

  // 5c: Profile Cache hits on 2nd normal DM (0 extra IGBusinessScopedID calls!)
  const profBefore = mock.state.profileCalls;
  await runRequest(env, makeDmWebhook('111', 'igsid_accA_chain1', { text: 'سؤال تاني' }));
  assert.equal(mock.state.profileCalls, profBefore, '2nd normal DM must reuse 24h cached profile (0 Meta profile calls)');

  // 5d: Follow Gate ALWAYS fetches live is_user_follow_business (never trusts stale cache!)
  mock.state.followerMap.set('igsid_fg_1', false);
  await runRequest(env, makeDmWebhook('222', 'igsid_fg_1', { payload: 'START_FLOW::auto_b' }));
  const profAfterFirstCheck = mock.state.profileCalls;
  mock.state.followerMap.set('igsid_fg_1', true); // User just followed!
  await runRequest(env, makeDmWebhook('222', 'igsid_fg_1', { payload: 'CHECK_FOLLOW::auto_b' }));
  assert.equal(mock.state.profileCalls, profAfterFirstCheck + 1, 'Follow Gate MUST check Meta LIVE every time');
  return { expired8dBlocked: true, chainedWaitVerified: true, normalDmCacheHit: true, liveFollowGateVerified: true };
});

// SCENARIO 6A: 1,000 Comments Multi-Account Stress Test (Strict CF Free Subrequest & D1 Query Caps!)
await runTest('6A. 1,000 Comments Stress Test (2 Accounts + Budget-Safe Cron Drain)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  // Put accounts in quiet/throttled burst mode by queuing directly via webhooks when rate gate caps at 700/hr
  // First 500 on Account A + 500 on Account B = 1,000 comments!
  const startMs = Date.now();
  for (let i = 1; i <= 500; i++) {
    mock.resetTick();
    dbMock.resetTick();
    await runRequest(env, makeCommentWebhook('111', 'reel_1', `accA_1k_${i}`, `uA_${i}`));
    assert.ok(mock.state.tickFetches <= 36, `Subrequest cap breached on webhook: ${mock.state.tickFetches}`);
    assert.ok(dbMock.stats.tickQueries <= 48, `D1 query cap breached on webhook: ${dbMock.stats.tickQueries}`);
  }
  for (let i = 1; i <= 500; i++) {
    mock.resetTick();
    dbMock.resetTick();
    await runRequest(env, makeCommentWebhook('222', 'reel_2', `accB_1k_${i}`, `uB_${i}`));
    assert.ok(mock.state.tickFetches <= 36, `Subrequest cap breached on webhook: ${mock.state.tickFetches}`);
    assert.ok(dbMock.stats.tickQueries <= 48, `D1 query cap breached on webhook: ${dbMock.stats.tickQueries}`);
  }
  const doneCount = (await dbMock.prepare("SELECT COUNT(*) AS c FROM delivery_queue WHERE status = 'done'").first()).c;
  const dedupCount = (await dbMock.prepare("SELECT COUNT(*) AS c FROM event_dedup").first()).c;
  assert.equal(doneCount, 1000, 'All 1,000 comments across 2 accounts (500 each, under 700/hr per account!) must complete');
  assert.equal(dedupCount, 1000, 'All 1,000 dedup keys retained reliably in event_dedup (no 500-cap eviction!)');
  return {
    totalComments: 1000,
    completed: doneCount,
    dedupRetained: dedupCount,
    maxSubrequestsInAnyTick: mock.state.maxFetchesInTick,
    maxD1QueriesInAnyTick: dbMock.stats.maxQueriesInTick,
    totalD1RowsWritten: dbMock.stats.rowsWritten,
    avgD1WritesPerComment: Number((dbMock.stats.rowsWritten / 1000).toFixed(1)),
    elapsedMs: Date.now() - startMs
  };
});

// SCENARIO 6B: 5,000 Comments Viral Surge (Exceeds 700/hr Cap -> Durable Queue + Budget-Safe Multi-Tick Cron Drain!)
await runTest('6B. 5,000 Comments Viral Surge (Exceeds 700/hr Cap -> Safe Queueing + Cron Drain + Zero Loss)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  // Simulate 5,000 comments arriving on Account A in a single viral hour!
  // First 700 deliver immediately (respecting per-account 700/hr cap!), remaining 4,300 MUST queue safely without exceeding cap!
  for (let i = 1; i <= 5000; i++) {
    await runRequest(env, makeCommentWebhook('111', 'reel_1', `accA_5k_${i}`, `viral_${i}`));
  }
  const deliveredInHour1 = mock.state.privateRepliesByComment.size;
  const pendingAfterBurst = (await dbMock.prepare("SELECT COUNT(*) AS c FROM delivery_queue WHERE status = 'pending'").first()).c;
  const dedupTotal = (await dbMock.prepare("SELECT COUNT(*) AS c FROM event_dedup").first()).c;

  assert.ok(deliveredInHour1 <= 700, `MUST NOT exceed 700/hr per-account cap! Sent ${deliveredInHour1}`);
  assert.equal(deliveredInHour1 + pendingAfterBurst, 5000, 'Zero lost comments: delivered + pending MUST equal 5,000');
  assert.equal(dedupTotal, 5000, 'All 5,000 dedup keys stored reliably');

  // Replay 200 duplicate webhooks from the earliest comments (#1..#200) -> MUST be 100% blocked!
  for (let i = 1; i <= 200; i++) {
    await runRequest(env, makeCommentWebhook('111', 'reel_1', `accA_5k_${i}`, `viral_${i}`));
  }
  assert.equal(mock.state.privateRepliesByComment.size, deliveredInHour1, 'Zero duplicate replies even after 5,000 comments!');

  // Simulate next hour window opening & run 5 budget-safe Cron ticks
  await dbMock.prepare("DELETE FROM api_call_events").run();
  await dbMock.prepare("UPDATE delivery_queue SET next_run_at = 0 WHERE status = 'pending'").run();
  let cronDrained = 0;
  let maxCronSubreq = 0;
  let maxCronQueries = 0;
  for (let tick = 0; tick < 5; tick++) {
    mock.resetTick();
    dbMock.resetTick();
    await runCron(env);
    maxCronSubreq = Math.max(maxCronSubreq, mock.state.tickFetches);
    maxCronQueries = Math.max(maxCronQueries, dbMock.stats.tickQueries);
    assert.ok(mock.state.tickFetches <= 36, `Cron tick subrequests ${mock.state.tickFetches} exceeded 36 safe cap!`);
    assert.ok(dbMock.stats.tickQueries <= 48, `Cron tick D1 queries ${dbMock.stats.tickQueries} exceeded 50 CF Free limit!`);
  }
  cronDrained = mock.state.privateRepliesByComment.size - deliveredInHour1;
  assert.ok(cronDrained >= 10, `Expected 5 Cron ticks to drain >=10 jobs safely within D1 50-query cap, drained ${cronDrained}`);

  return {
    viralCommentsIngested: 5000,
    deliveredHour1CappedAt: deliveredInHour1,
    safelyQueued: pendingAfterBurst,
    earliest200DuplicatesBlocked: true,
    drainedIn5CronTicks: cronDrained,
    maxCronSubrequests: maxCronSubreq,
    maxCronD1Queries: maxCronQueries,
    totalD1RowsWritten: dbMock.stats.rowsWritten
  };
});

// SCENARIO 7: Usage & Limits API + Zero Secrets Exposed Assertion
await runTest('7. Usage & Limits API Accuracy + Zero Secret Exposure Check', async () => {
  const { env } = await seedEnv();
  const usageRes = await runRequest(env, new Request('https://replyflow.test/api/usage'));
  assert.equal(usageRes.status, 200);
  const usageText = await usageRes.text();
  assert.ok(!usageText.includes('SECRET_PAGE_TOKEN_A'), 'CRITICAL: Never expose Access Token in /api/usage!');
  assert.ok(!usageText.includes('SECRET_PAGE_TOKEN_B'), 'CRITICAL: Never expose Access Token in /api/usage!');
  const usage = JSON.parse(usageText);
  assert.equal(usage.meta.accounts.length, 2);
  assert.equal(usage.meta.policy.privateReplyCeilingPerHour, 750);

  const stateRes = await runRequest(env, new Request('https://replyflow.test/api/state'));
  const stateText = await stateRes.text();
  assert.ok(!stateText.includes('SECRET_PAGE_TOKEN_A'), 'CRITICAL: Never expose Access Token in /api/state!');
  return { secretsRedacted: true, accountsReported: usage.meta.accounts.length };
});

// SCENARIO 8: Multi-Meta-App Isolation (Movies App #4 Rate Limit NEVER Blocks Gaming App!)
await runTest('8. Multi-Meta-App Isolation (Movies App #4 NEVER Blocks Gaming App)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  // Assign Account A to 'primary' (Movies) and Account B to 'gaming' (Gaming Meta App!)
  const row = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const main = JSON.parse(row.v);
  main.settings.metaApps = [{ key: 'gaming', label: 'تطبيق الجيمنج', appId: '999999999', appSecret: '', verifyToken: 'replyflow_gaming_2026' }];
  main.accounts[0].metaAppKey = 'primary';
  main.accounts[1].metaAppKey = 'gaming';
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(main), new Date().toISOString()).run();

  // Trigger App-Level #4 block on Movies App ONLY
  await dbMock.prepare(
    `INSERT OR REPLACE INTO rate_limit_state (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
     VALUES ('app', 100, 95, 98, 10, ?, 'حد التطبيق العام للأفلام', 1, '{}', ?)`
  ).bind(Date.now() + 600000, Date.now()).run();

  // Send 3 comments to Movies (/webhook) -> MUST queue!
  // Send 3 comments to Gaming (/webhook/gaming) -> MUST deliver immediately!
  for (let i = 1; i <= 3; i++) {
    await runRequest(env, makeCommentWebhook('111', 'reel_1', `accA_ma_${i}`, `m_${i}`));
    const gReq = new Request('https://replyflow.test/webhook/gaming', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ object: 'instagram', entry: [{ id: '222', changes: [{ field: 'comments', value: { id: `accB_ma_${i}`, text: 'لينك', from: { username: `g_${i}` }, media: { id: 'reel_2' } } }] }] })
    });
    await runRequest(env, gReq);
  }
  let gDelivered = 0;
  let mDelivered = 0;
  for (const [k] of mock.state.privateRepliesByComment) {
    if (k.startsWith('accB_ma_')) gDelivered++;
    if (k.startsWith('accA_ma_')) mDelivered++;
  }
  assert.equal(mDelivered, 0, 'Movies App is blocked -> 0 immediate deliveries');
  assert.equal(gDelivered, 3, 'Gaming App MUST deliver 3/3 independently while Movies App is blocked!');
  const mQueued = (await dbMock.prepare("SELECT COUNT(*) AS c FROM delivery_queue WHERE account_id = 'acc_a' AND status = 'pending'").first()).c;
  assert.equal(mQueued, 3, 'Movies App comments safely queued');
  return { moviesQueuedWhileBlocked: mQueued, gamingDeliveredIndependently: gDelivered };
});

// SCENARIO 9: Instagram Story Reply Automation (All Stories, Specific Story, Channel Isolation, Live Follow Gate & Stories API Cache)
await runTest('9. Instagram Story Reply Automation (All/Specific Story + Live Follow Gate + Isolation)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const row = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const main = JSON.parse(row.v);

  // Replace automations with:
  // (1) Specific story automation with Follow Gate on acc_a (extId 111)
  // (2) All-stories direct link automation on acc_b (extId 222)
  main.automations = [
    {
      id: 'auto_story_fg',
      name: 'ستوري بفحص فولو',
      accountId: 'acc_a',
      channel: 'story_reply',
      storyId: 'story_live_001',
      triggerType: 'any',
      active: true,
      stats: { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0 },
      flow: {
        nodes: [
          { id: 't1', type: 'trigger', data: { channel: 'story_reply', accountId: 'acc_a', storyId: 'story_live_001', triggerType: 'any', tagToAdd: 'رد ستوري' } },
          { id: 'f1', type: 'follow_gate', data: { requestMessage: 'اعمل فولو الأول', confirmButtonText: 'عملت فولو', showProfileButton: true, profileButtonText: 'البروفايل' } },
          { id: 'd1', type: 'dm_message', data: { existingFollowerMessage: 'اتفضل اللينك يا نجم', message: 'اتفضل بعد الفولو', buttons: [{ id: 'b1', type: 'url', label: 'اللينك', value: 'https://movies.example.org/watch', trackClicks: false }] } }
        ],
        edges: [
          { id: 'e1', from: 't1', fromPort: 'out', to: 'f1' },
          { id: 'e2', from: 'f1', fromPort: 'followed', to: 'd1' }
        ]
      }
    },
    {
      id: 'auto_story_all',
      name: 'كل الستوريز مباشر',
      accountId: 'acc_b',
      channel: 'story_reply',
      storyId: 'story_all',
      triggerType: 'any',
      active: true,
      stats: { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0 },
      flow: {
        nodes: [
          { id: 't2', type: 'trigger', data: { channel: 'story_reply', accountId: 'acc_b', storyId: 'story_all', triggerType: 'any' } },
          { id: 'd2', type: 'dm_message', data: { existingFollowerMessage: 'اتفضل', message: 'اتفضل', buttons: [{ id: 'b2', type: 'url', label: 'اللينك', value: 'https://gaming.example.org/deal', trackClicks: false }] } }
        ],
        edges: [{ id: 'e3', from: 't2', fromPort: 'out', to: 'd2' }]
      }
    }
  ];
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(main), new Date().toISOString()).run();

  const makeStoryReplyReq = (accExtId, senderId, storyId, text, mid) => new Request('https://replyflow.test/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      object: 'instagram',
      entry: [{
        id: accExtId,
        messaging: [{
          sender: { id: senderId },
          recipient: { id: accExtId },
          timestamp: Date.now(),
          message: { mid, text, reply_to: { story: { id: storyId, url: 'https://cdn.test/s.jpg' } } }
        }]
      }]
    })
  });

  // 1) Comment on acc_b MUST NOT trigger story_reply automation!
  await runRequest(env, makeCommentWebhook('222', 'reel_2', 'cmt_should_ignore', 'user_cmt'));
  assert.equal(mock.state.privateRepliesByComment.size, 0, 'Story automation MUST NOT trigger on Reel comments!');

  // 2) Reply on ANY story of acc_b -> instant DM with Link button!
  await runRequest(env, makeStoryReplyReq('222', 'ig_story_fan_1', 'story_random_999', '🔥', 'mid_sr_1'));
  assert.equal(mock.state.dmsByRecipient.get('ig_story_fan_1'), 1, 'Direct Story Reply must send 1 DM immediately');
  const dmBodyAll = JSON.stringify(mock.state.lastDmBodyByRecipient.get('ig_story_fan_1') || {});
  assert.ok(dmBodyAll.includes('https://gaming.example.org/deal'), 'Story Reply DM must contain configured link URL');

  // 3) Reply on WRONG storyId of acc_a -> MUST NOT trigger specific-story automation!
  await runRequest(env, makeStoryReplyReq('111', 'ig_wrong_story', 'story_other_888', 'لينك', 'mid_sr_2'));
  assert.equal(mock.state.dmsByRecipient.get('ig_wrong_story') || 0, 0, 'Wrong storyId must not fire specific-story automation');

  // 4) Reply on MATCHING story_live_001 of acc_a by NON-FOLLOWER -> Live Follow Check -> sends Follow Gate!
  mock.state.followerMap.set('ig_non_follower', false);
  await runRequest(env, makeStoryReplyReq('111', 'ig_non_follower', 'story_live_001', 'ممكن اللينك', 'mid_sr_3'));
  assert.equal(mock.state.dmsByRecipient.get('ig_non_follower'), 1, 'Non-follower on Story Reply gets Follow Gate DM immediately');
  const dmNonF = JSON.stringify(mock.state.lastDmBodyByRecipient.get('ig_non_follower') || {});
  assert.ok(dmNonF.includes('CHECK_FOLLOW::auto_story_fg'), 'Non-follower receives Follow Gate CHECK_FOLLOW button');

  // 5) Reply on MATCHING story_live_001 of acc_a by EXISTING FOLLOWER -> Live Follow Check -> skips gate & sends Link immediately!
  mock.state.followerMap.set('ig_existing_follower', true);
  await runRequest(env, makeStoryReplyReq('111', 'ig_existing_follower', 'story_live_001', 'هات اللينك', 'mid_sr_4'));
  assert.equal(mock.state.dmsByRecipient.get('ig_existing_follower'), 1, 'Existing follower skips gate and gets Link DM immediately');
  const dmExF = JSON.stringify(mock.state.lastDmBodyByRecipient.get('ig_existing_follower') || {});
  assert.ok(dmExF.includes('https://movies.example.org/watch'), 'Existing follower receives Main Link DM directly without START');

  // 6) Active Stories API endpoint returns 2 stories and caches on 2nd call
  const sRes1 = await runRequest(env, new Request('https://replyflow.test/api/accounts/acc_a/stories'));
  const sJson1 = await sRes1.json();
  assert.equal(sJson1.stories.length, 2, 'Stories endpoint must return active stories');
  const sRes2 = await runRequest(env, new Request('https://replyflow.test/api/accounts/acc_a/stories'));
  const sJson2 = await sRes2.json();
  assert.equal(sJson2.cached, true, 'Second rapid call within 60s must hit cache');
  assert.equal(mock.state.storiesCalls, 1, 'Meta /stories endpoint should only be called once due to cache');

  return {
    directStoryDmSent: 1,
    wrongStoryIgnored: true,
    commentIgnored: true,
    nonFollowerGotGate: true,
    followerSkippedGate: true,
    storiesApiCached: true
  };
});

// SCENARIO 10: Eco Mode (Inbox & Contacts Disabled -> 0 Wasted Meta Calls on Random DMs + 1-Call Story Reply + Live Follow Gate Still Works!)
await runTest('10. Eco Mode (Inbox & Contacts OFF -> 0 Wasted Calls + 1-Call Story Reply)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const row = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const main = JSON.parse(row.v);
  main.settings.enableInbox = false;
  main.settings.enableContacts = false;
  main.automations = [
    {
      id: 'auto_eco_story',
      name: 'ستوري سريع موفّر',
      accountId: 'acc_b',
      channel: 'story_reply',
      storyId: 'story_all',
      triggerType: 'any',
      active: true,
      stats: { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0 },
      flow: {
        nodes: [
          { id: 't1', type: 'trigger', data: { channel: 'story_reply', accountId: 'acc_b', storyId: 'story_all', triggerType: 'any' } },
          { id: 'd1', type: 'dm_message', data: { message: 'اتفضل اللينك', buttons: [{ id: 'b1', type: 'url', label: 'اللينك', value: 'https://gaming.example.org', trackClicks: false }] } }
        ],
        edges: [{ id: 'e1', from: 't1', fromPort: 'out', to: 'd1' }]
      }
    },
    {
      id: 'auto_eco_fg',
      name: 'ستوري بفحص فولو',
      accountId: 'acc_a',
      channel: 'story_reply',
      storyId: 'story_all',
      triggerType: 'any',
      active: true,
      stats: { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0 },
      flow: {
        nodes: [
          { id: 't2', type: 'trigger', data: { channel: 'story_reply', accountId: 'acc_a', storyId: 'story_all', triggerType: 'any' } },
          { id: 'f2', type: 'follow_gate', data: { requestMessage: 'اعمل فولو الأول', confirmButtonText: 'عملت فولو' } },
          { id: 'd2', type: 'dm_message', data: { existingFollowerMessage: 'اتفضل', message: 'اتفضل بعد الفولو', buttons: [{ id: 'b2', type: 'url', label: 'اللينك', value: 'https://movies.example.org', trackClicks: false }] } }
        ],
        edges: [
          { id: 'e2', from: 't2', fromPort: 'out', to: 'f2' },
          { id: 'e3', from: 'f2', fromPort: 'followed', to: 'd2' }
        ]
      }
    }
  ];
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(main), new Date().toISOString()).run();

  // 1) Random unmatched DM (spam / normal chat) -> ZERO Meta API calls, ZERO D1 writes to inbox/contacts/dedup!
  const callsBeforeSpam = mock.state.calls.length;
  const dedupBeforeSpam = (await dbMock.prepare("SELECT COUNT(*) AS c FROM event_dedup").first()).c;
  const inboxBefore = (await dbMock.prepare("SELECT COUNT(*) AS c FROM inbox_threads").first()).c;
  const contactsBefore = (await dbMock.prepare("SELECT COUNT(*) AS c FROM contacts_tbl").first()).c;
  await runRequest(env, makeDmWebhook('222', 'igsid_spam_99', { text: 'https://spam.link/img.jpg' }));
  assert.equal(mock.state.calls.length, callsBeforeSpam, 'Random unmatched DM in Eco Mode MUST make 0 Meta API calls!');
  const dedupAfterSpam = (await dbMock.prepare("SELECT COUNT(*) AS c FROM event_dedup").first()).c;
  const inboxAfterSpam = (await dbMock.prepare("SELECT COUNT(*) AS c FROM inbox_threads").first()).c;
  const contactsAfterSpam = (await dbMock.prepare("SELECT COUNT(*) AS c FROM contacts_tbl").first()).c;
  assert.equal(dedupAfterSpam, dedupBeforeSpam, 'Eco Mode MUST NOT write event_dedup on random unmatched spam DMs!');
  assert.equal(inboxAfterSpam, inboxBefore, 'Eco Mode MUST NOT write inbox_threads when enableInbox is false');
  assert.equal(contactsAfterSpam, contactsBefore, 'Eco Mode MUST NOT write contacts_tbl when enableContacts is false');

  // 2) Direct Story Reply (no Follow Gate, no {username}) -> ONLY 1 Meta API call (0 profile calls!)
  const callsBeforeStory = mock.state.calls.length;
  const profBeforeStory = mock.state.profileCalls;
  await runRequest(env, new Request('https://replyflow.test/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      object: 'instagram',
      entry: [{ id: '222', messaging: [{ sender: { id: 'igsid_eco_fan1' }, recipient: { id: '222' }, timestamp: Date.now(), message: { mid: 'mid_eco_1', text: 'ابعت', reply_to: { story: { id: 's_1' } } } }] }]
    })
  }));
  assert.equal(mock.state.dmsByRecipient.get('igsid_eco_fan1'), 1, 'Story reply DM MUST still be sent in Eco Mode');
  assert.equal(mock.state.profileCalls, profBeforeStory, 'Direct Story Reply without Follow Gate/{username} MUST make 0 Meta profile calls!');
  assert.equal(mock.state.calls.length - callsBeforeStory, 1, 'Direct Story Reply in Eco Mode MUST take ONLY 1 Meta API call total!');

  // 3) Story Reply WITH Follow Gate -> STILL fetches LIVE follow status from Meta!
  mock.state.followerMap.set('igsid_eco_fg1', true);
  const profBeforeFg = mock.state.profileCalls;
  await runRequest(env, new Request('https://replyflow.test/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      object: 'instagram',
      entry: [{ id: '111', messaging: [{ sender: { id: 'igsid_eco_fg1' }, recipient: { id: '111' }, timestamp: Date.now(), message: { mid: 'mid_eco_fg1', text: 'ابعت', reply_to: { story: { id: 's_2' } } } }] }]
    })
  }));
  assert.equal(mock.state.profileCalls, profBeforeFg + 1, 'Follow Gate MUST still query Meta LIVE even in Eco Mode!');
  assert.equal(mock.state.dmsByRecipient.get('igsid_eco_fg1'), 1, 'Follower on Story Follow Gate gets link DM!');

  // 4) /api/state returns empty inbox & contacts in Eco Mode, and toggling ON restores recording immediately!
  const stRes = await runRequest(env, new Request('https://replyflow.test/api/state'));
  const stJson = await stRes.json();
  assert.equal(stJson.inbox.length, 0, '/api/state skips inbox when enableInbox is false');
  assert.equal(stJson.contacts.length, 0, '/api/state skips contacts when enableContacts is false');

  await runRequest(env, new Request('https://replyflow.test/api/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enableInbox: true, enableContacts: true })
  }));
  await runRequest(env, makeDmWebhook('222', 'igsid_optin_1', { text: 'أهلاً' }));
  const inboxAfterOptIn = (await dbMock.prepare("SELECT COUNT(*) AS c FROM inbox_threads").first()).c;
  const contactsAfterOptIn = (await dbMock.prepare("SELECT COUNT(*) AS c FROM contacts_tbl").first()).c;
  assert.equal(inboxAfterOptIn, inboxBefore + 1, 'Re-enabling Inbox immediately restores thread recording');
  assert.equal(contactsAfterOptIn, contactsBefore + 1, 'Re-enabling Contacts immediately restores contact recording');

  // 5) Unlimited Username Cache + Permanent Activity Logs + Smart Storage Guard (LRU oldest-first ONLY near capacity!)
  const nowMs = Date.now();
  await dbMock.prepare(
    `INSERT OR REPLACE INTO meta_user_cache (cache_key, account_id, sender_id, username, name, is_follower, follower_checked_at, last_user_interaction_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind('acc_b:igsid_old_180d', 'acc_b', 'igsid_old_180d', 'fan_180days', 'Fan 180d', null, 0, nowMs - 180 * 86400000, nowMs - 180 * 86400000).run();
  await dbMock.prepare(
    `INSERT OR REPLACE INTO meta_user_cache (cache_key, account_id, sender_id, username, name, is_follower, follower_checked_at, last_user_interaction_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind('acc_b:igsid_very_old_365d', 'acc_b', 'igsid_very_old_365d', 'fan_365days', 'Fan 365d', null, 0, nowMs - 365 * 86400000, nowMs - 365 * 86400000).run();
  await dbMock.prepare(
    `INSERT OR REPLACE INTO activity_logs (id, timestamp, source, account_id, username, post_id, comment_text, automation_name, public_reply_sent, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind('log_old_90d', new Date(nowMs - 90 * 86400000).toISOString(), 'meta_webhook', 'acc_b', 'old_fan', 'reel_2', 'قديم', 'أوتوميشن قديم', 'تم', 'success').run();

  // 180-day-old cached username STILL hits unlimited cache with 0 Meta profile calls!
  const profBefore180d = mock.state.profileCalls;
  await runRequest(env, makeDmWebhook('222', 'igsid_old_180d', { text: 'السلام عليكم' }));
  assert.equal(mock.state.profileCalls, profBefore180d, '180-day-old cached username MUST hit unlimited cache with 0 Meta profile calls!');

  // Normal retention run (plenty of storage left): keeps ALL activity_logs (even 90-day-old) AND ALL cached usernames!
  const logsBeforeRet = (await dbMock.prepare("SELECT COUNT(*) AS c FROM activity_logs").first()).c;
  const cacheBeforeRet = (await dbMock.prepare("SELECT COUNT(*) AS c FROM meta_user_cache").first()).c;
  const retNormal = await runPeriodicRetention(env, null, { force: true });
  assert.equal(retNormal.cacheEvicted, 0, 'Under normal storage (<75%), MUST NOT evict any cached usernames!');
  assert.equal((await dbMock.prepare("SELECT COUNT(*) AS c FROM activity_logs").first()).c, logsBeforeRet, 'Activity logs MUST NEVER be auto-deleted!');
  assert.equal((await dbMock.prepare("SELECT COUNT(*) AS c FROM meta_user_cache").first()).c, cacheBeforeRet, 'All cached usernames stay intact under normal storage!');

  // Storage pressure simulation (>= triggerBytes): evicts ONLY oldest cached username (igsid_very_old_365d), NEVER activity_logs!
  const retPressure = await runPeriodicRetention(env, null, { force: true, triggerBytes: 100, evictBatch: 1 });
  assert.equal(retPressure.cacheEvicted, 1, 'Under storage pressure, MUST evict oldest cached username!');
  const evictedRow = await dbMock.prepare("SELECT * FROM meta_user_cache WHERE cache_key = 'acc_b:igsid_very_old_365d'").first();
  const keptNewerRow = await dbMock.prepare("SELECT * FROM meta_user_cache WHERE cache_key = 'acc_b:igsid_old_180d'").first();
  const keptOldLog = await dbMock.prepare("SELECT * FROM activity_logs WHERE id = 'log_old_90d'").first();
  assert.equal(evictedRow, null, 'Oldest cached username MUST be evicted first under storage pressure!');
  assert.ok(keptNewerRow, 'More recently used cached username MUST be preserved!');
  assert.ok(keptOldLog, 'Old activity_logs MUST STILL be preserved permanently even under storage pressure!');

  const callsBeforeUnmatched = mock.state.calls.length;
  await runRequest(env, makeCommentWebhook('222', 'cmt_old_unknown_1', 'reel_old_unknown_999', 'old_commenter', 'جميل'));
  assert.equal(mock.state.calls.length, callsBeforeUnmatched, 'Unmatched comment on unknown old post MUST make 0 Meta API calls!');

  return { spamMetaCalls: 0, storyMetaCalls: 1, followGateLiveCheck: true, optInRestoreVerified: true, unlimitedCacheAndStorageGuard: true };
});

// SCENARIO 11: 80% DM-First + Deferred Public Reply Backfill + 10-Min Story Cooldown + Zero-Write Idle Cron + Legacy Shard Purge
await runTest('11. 80% DM-First Backfill + Story Cooldown + Zero-Write Idle Cron + Legacy Cleanup', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const nowMs = Date.now();

  // 1) Simulate Meta App usage at 84% (>= 80% throttlePct, < 95% hardPausePct)
  await dbMock.prepare(
    `INSERT OR REPLACE INTO rate_limit_state
      (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
     VALUES ('app', 84, 70, 75, 0, 0, '', 0, '{}', ?)`
  ).bind(nowMs).run();

  // Incoming comment during 84% surge -> MUST send DM IMMEDIATELY (1 Meta call!) & DEFER public reply!
  const callsBefore84 = mock.state.calls.length;
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'cmt_dmfirst_1', 'dmfirst_fan', 'ابعت'));
  assert.equal(mock.state.privateRepliesByComment.get('cmt_dmfirst_1') || 0, 1, 'At 84% usage, DM MUST be sent immediately!');
  assert.equal(mock.state.publicRepliesByComment.get('cmt_dmfirst_1') || 0, 0, 'At 84% usage, Public Comment Reply MUST be deferred!');
  assert.equal(mock.state.calls.length - callsBefore84, 1, 'DM-First at 84% MUST make ONLY 1 Meta API call!');

  const qDeferred = await dbMock.prepare("SELECT status, dm_done, public_reply_done, retries FROM delivery_queue WHERE comment_id = 'cmt_dmfirst_1'").first();
  assert.equal(qDeferred.status, 'pending', 'Deferred public reply job MUST stay pending for backfill');
  assert.equal(qDeferred.dm_done, 1, 'dm_done MUST be checkpointed as 1');
  assert.equal(qDeferred.public_reply_done, 0, 'public_reply_done MUST remain 0 until pressure drops');
  assert.equal(qDeferred.retries, 0, 'Intentional deferral MUST NOT burn error retries');

  // Force next_run_at = 0 while usage is still 70% (>= 65%) -> backfill MUST wait!
  await dbMock.prepare("UPDATE delivery_queue SET next_run_at = 0 WHERE comment_id = 'cmt_dmfirst_1'").run();
  await dbMock.prepare("UPDATE rate_limit_state SET call_count_pct = 70, cpu_pct = 65, total_time_pct = 68, updated_at = ? WHERE scope = 'app'").bind(Date.now()).run();
  await runCron(env);
  assert.equal(mock.state.publicRepliesByComment.get('cmt_dmfirst_1') || 0, 0, 'Backfill MUST still wait while usage is >= 65%!');

  // Pressure cools down to 40% (< 65%) -> Cron MUST backfill the Public Comment Reply WITHOUT duplicating the DM!
  await dbMock.prepare("UPDATE delivery_queue SET next_run_at = 0 WHERE comment_id = 'cmt_dmfirst_1'").run();
  await dbMock.prepare("UPDATE rate_limit_state SET call_count_pct = 40, cpu_pct = 30, total_time_pct = 35, updated_at = ? WHERE scope = 'app'").bind(Date.now()).run();
  await runCron(env);
  assert.equal(mock.state.publicRepliesByComment.get('cmt_dmfirst_1') || 0, 1, 'Once usage < 65%, Cron MUST backfill deferred Public Reply!');
  assert.equal(mock.state.privateRepliesByComment.get('cmt_dmfirst_1') || 0, 1, 'DM MUST NOT be duplicated during Public Reply backfill!');
  const qDone = await dbMock.prepare("SELECT status, dm_done, public_reply_done FROM delivery_queue WHERE comment_id = 'cmt_dmfirst_1'").first();
  assert.equal(qDone.status, 'done', 'Backfilled job MUST transition cleanly to done');
  assert.equal(qDone.public_reply_done, 1, 'public_reply_done MUST be 1 after backfill');

  // 2) 10-Min Per-User Per-Story Cooldown (Comments untouched!)
  const mainRow = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const mainObj = JSON.parse(mainRow.v);
  mainObj.settings.enableInbox = false;
  mainObj.settings.enableContacts = false;
  mainObj.automations.push({
    id: 'auto_cool_story', name: 'ستوري بتهدئة', accountId: 'acc_b', channel: 'story_reply', storyId: 'story_all', triggerType: 'any', active: true,
    stats: { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0 },
    flow: {
      nodes: [
        { id: 't_cs', type: 'trigger', data: { channel: 'story_reply', accountId: 'acc_b', storyId: 'story_all', triggerType: 'any' } },
        { id: 'd_cs', type: 'dm_message', data: { message: 'اتفضل اللينك', buttons: [] } }
      ],
      edges: [{ id: 'e_cs', from: 't_cs', fromPort: 'out', to: 'd_cs' }]
    }
  });
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(mainObj), new Date().toISOString()).run();

  const sendStory = (mid, storyId, text) => new Request('https://replyflow.test/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      object: 'instagram',
      entry: [{ id: '222', messaging: [{ sender: { id: 'igsid_story_spammer' }, recipient: { id: '222' }, timestamp: Date.now(), message: { mid, text, reply_to: { story: { id: storyId } } } }] }]
    })
  });
  await runRequest(env, sendStory('mid_sc_1', 'story_A', 'ابعت'));
  const callsAfterFirst = mock.state.calls.length;
  await runRequest(env, sendStory('mid_sc_2', 'story_A', 'ممكن اللينك'));
  await runRequest(env, sendStory('mid_sc_3', 'story_A', '🔥🔥'));
  assert.equal(mock.state.dmsByRecipient.get('igsid_story_spammer'), 1, 'Rapid repeat replies on SAME story MUST send ONLY 1 DM!');
  assert.equal(mock.state.calls.length, callsAfterFirst, 'Blocked story cooldown replies MUST make 0 Meta API calls!');

  // Different story (story_B) from same user -> MUST send immediately!
  await runRequest(env, sendStory('mid_sc_4', 'story_B', 'ابعت ده كمان'));
  assert.equal(mock.state.dmsByRecipient.get('igsid_story_spammer'), 2, 'Reply on a DIFFERENT story MUST still deliver immediately!');

  // 3) Zero-Write Idle Cron + Legacy Pre-v2 Shard Purge
  await dbMock.prepare("DELETE FROM rf_store WHERE k = 'legacy_shards_purged'").run();
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('schema_v2_migrated', '1', ?)").bind(new Date().toISOString()).run();
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('inbox', '[{\"legacy\":true}]', ?)").bind(new Date().toISOString()).run();
  const retClean = await runPeriodicRetention(env, null, { force: true });
  assert.equal(retClean.legacyPurged, true, 'Retention MUST purge legacy pre-v2 shards once migration flag is set');
  const legacyGone = await dbMock.prepare("SELECT k FROM rf_store WHERE k = 'inbox'").first();
  assert.equal(legacyGone, null, 'Legacy rf_store inbox shard MUST be deleted safely');

  const writesBeforeIdleCron = dbMock.stats.rowsWritten;
  await runCron(env);
  assert.equal(dbMock.stats.rowsWritten, writesBeforeIdleCron, 'Idle Cron tick (empty queue, recent retention) MUST make 0 D1 writes!');

  return { dmFirstVerified: true, publicReplyBackfilled: true, storyCooldownVerified: true, legacyPurged: true, idleCronWrites: 0 };
});

// SCENARIO 12: Repeat Commenter Priority-3 Deferral + Strict 1 -> 2 -> 3 Queue Ordering + Live Visual Telemetry
await runTest('12. Repeat Commenter Priority-3 Deferral + 1->2->3 Ordering + Usage Visual Telemetry', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const nowMs = Date.now();

  // 1) User "spammer_ali" comments 1st time on reel_1 -> Priority 1, served IMMEDIATELY (1 public + 1 DM)!
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'cmt_ali_1', 'spammer_ali', 'ابعت'));
  assert.equal(mock.state.privateRepliesByComment.get('cmt_ali_1') || 0, 1, '1st comment gets immediate DM');
  assert.equal(mock.state.publicRepliesByComment.get('cmt_ali_1') || 0, 1, '1st comment gets immediate Public Reply');

  // 2) SAME user "spammer_ali" spams 2 more comments on SAME reel_1 -> Priority 3, DEFERRED (0 Meta calls immediately!)
  const callsBeforeSpam = mock.state.calls.length;
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'cmt_ali_2', 'spammer_ali', 'ابعت تاني'));
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'cmt_ali_3', 'spammer_ali', 'رد عليا'));
  assert.equal(mock.state.calls.length, callsBeforeSpam, 'Repeat comments from same user MUST make 0 immediate Meta API calls!');

  // 3) Meanwhile, at 85% usage, a NEW user "new_sara" comments -> Priority 1 DM-First immediately, Public Reply queued as Priority 2!
  await dbMock.prepare(
    `INSERT OR REPLACE INTO rate_limit_state
      (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
     VALUES ('app', 85, 70, 75, 0, 0, '', 0, '{}', ?)`
  ).bind(nowMs).run();
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'cmt_sara_1', 'new_sara', 'ممكن اللينك'));
  assert.equal(mock.state.privateRepliesByComment.get('cmt_sara_1') || 0, 1, 'New user gets immediate DM at 85%!');
  assert.equal(mock.state.publicRepliesByComment.get('cmt_sara_1') || 0, 0, 'New user public reply deferred as Priority 2');

  // Simulate Meta still reporting 85% after Sara's DM, and verify /api/usage exposes exact live visual telemetry!
  await dbMock.prepare("UPDATE rate_limit_state SET call_count_pct = 85, cpu_pct = 70, total_time_pct = 75, updated_at = ? WHERE scope = 'app'").bind(Date.now()).run();
  const uRes = await runRequest(env, new Request('https://replyflow.test/api/usage'));
  const uJson = await uRes.json();
  assert.equal(uJson.meta.traffic.mode, 'dm_priority', 'Usage API MUST report dm_priority mode at 85%');
  assert.equal(uJson.queue.byPriority.deferredPublic, 1, 'Usage API MUST report 1 Priority-3 deferred public reply');
  assert.equal(uJson.queue.byPriority.repeatJobs, 2, 'Usage API MUST report 2 Priority-4 repeat comments');
  assert.equal(uJson.queue.items.length, 3, 'Usage API MUST return live pending queue items sorted by priority');
  assert.equal(uJson.queue.items[0].priority, 3, 'Priority-3 deferred public item MUST appear ahead of Priority-4 repeats in live list');

  // 4) Even at 55% usage (<65% so Priority-2 Sara backfills, >=50% so Priority-3 Ali STILL waits!):
  await dbMock.prepare("UPDATE delivery_queue SET next_run_at = 0 WHERE status = 'pending'").run();
  await dbMock.prepare("UPDATE rate_limit_state SET call_count_pct = 55, cpu_pct = 40, total_time_pct = 45, updated_at = ? WHERE scope = 'app'").bind(Date.now()).run();
  await runCron(env);
  assert.equal(mock.state.publicRepliesByComment.get('cmt_sara_1') || 0, 1, 'Priority-2 deferred public reply MUST run at 55%');
  assert.equal(mock.state.privateRepliesByComment.get('cmt_ali_2') || 0, 0, 'Priority-3 repeat comments MUST STILL wait at 55% (>=50%)!');

  // 5) Once pressure drops completely calm (20% < 50%) AND zero Priority 1/2 jobs left -> Priority-3 repeats finally drain!
  await dbMock.prepare("UPDATE delivery_queue SET next_run_at = 0 WHERE status = 'pending'").run();
  await dbMock.prepare("UPDATE rate_limit_state SET call_count_pct = 20, cpu_pct = 15, total_time_pct = 18, updated_at = ? WHERE scope = 'app'").bind(Date.now()).run();
  await runCron(env);
  assert.equal(mock.state.privateRepliesByComment.get('cmt_ali_2') || 0, 1, 'Priority-3 repeat #2 drains once completely calm (<50%)');
  assert.equal(mock.state.privateRepliesByComment.get('cmt_ali_3') || 0, 1, 'Priority-3 repeat #3 drains once completely calm (<50%)');

  return { repeatZeroImmediateCalls: true, priorityOrder123Verified: true, usageVisualTelemetryVerified: true };
});

// SCENARIO 13: Rate-Limited Story Reply DM Queueing + Cron Delivery + Per-App Visual Telemetry (Movies vs Gaming!)
await runTest('13. Story Reply DM Queueing + Cron Recovery + Per-App Traffic Visual Isolation', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const row = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const main = JSON.parse(row.v);
  main.settings.metaAppId = '100000000000001';
  main.settings.metaApps = [{ key: 'gaming', label: 'Secondary App', appId: '100000000000002', appSecret: '' }];
  main.accounts[0].metaAppKey = 'primary';
  main.accounts[1].metaAppKey = 'gaming';
  main.automations.push({
    id: 'auto_q_story', name: 'ستوري مع حماية الطابور', accountId: 'acc_b', channel: 'story_reply', storyId: 'story_all', triggerType: 'any', active: true,
    stats: { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0 },
    flow: {
      nodes: [
        { id: 'tq1', type: 'trigger', data: { channel: 'story_reply', accountId: 'acc_b', storyId: 'story_all', triggerType: 'any' } },
        { id: 'dq1', type: 'dm_message', data: { message: 'اتفضل اللينك من الطابور', buttons: [{ id: 'bq1', type: 'url', label: 'اللينك', value: 'https://gaming.example.org/q', trackClicks: false }] } }
      ],
      edges: [{ id: 'eq1', from: 'tq1', fromPort: 'out', to: 'dq1' }]
    }
  });
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(main), new Date().toISOString()).run();

  // 1) Block Gaming App (96% / full_queue) while Movies App stays healthy (10% / normal)!
  const nowMs = Date.now();
  await dbMock.prepare(
    `INSERT OR REPLACE INTO rate_limit_state (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
     VALUES ('app', 10, 5, 8, 0, 0, '', 0, '{}', ?),
            ('app:gaming', 96, 88, 92, 5, ?, 'حد تطبيق الجيمنج', 1, '{}', ?)`
  ).bind(nowMs, nowMs + 5 * 60 * 1000, nowMs).run();

  // 2) Story Reply arrives on Gaming while Gaming is blocked -> MUST be saved in delivery_queue (NOT lost!)
  await runRequest(env, new Request('https://replyflow.test/webhook/gaming', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      object: 'instagram',
      entry: [{ id: '222', messaging: [{ sender: { id: 'igsid_q_story_fan' }, recipient: { id: '222' }, timestamp: nowMs, message: { mid: 'mid_qs_1', text: 'ابعت اللينك', reply_to: { story: { id: 's_q_1' } } } }] }]
    })
  }));
  assert.equal(mock.state.dmsByRecipient.get('igsid_q_story_fan') || 0, 0, 'Blocked Gaming app MUST NOT send Story DM during hard block');
  const qStory = await dbMock.prepare("SELECT status, priority, dm_done, public_reply_done, comment_id FROM delivery_queue WHERE comment_id = 'dm:mid_qs_1'").first();
  assert.ok(qStory, 'Rate-limited Story Reply DM MUST be safely queued in delivery_queue!');
  assert.equal(qStory.status, 'pending', 'Queued Story Reply DM MUST be pending');
  assert.equal(qStory.priority, 1, 'Queued Story Reply DM MUST have Priority 1');
  assert.equal(qStory.public_reply_done, 1, 'Story Reply has no public comment reply step');

  // 3) Verify /api/usage shows SEPARATE per-app live modes (Movies = normal 10%, Gaming = full_queue 96% with 1 queued Story DM!)
  const uRes = await runRequest(env, new Request('https://replyflow.test/api/usage'));
  const uJson = await uRes.json();
  const moviesApp = uJson.meta.apps.find(a => a.key === 'primary');
  const gamingApp = uJson.meta.apps.find(a => a.key === 'gaming');
  assert.equal(moviesApp.trafficMode, 'normal', 'Movies App MUST stay normal (10%) independently!');
  assert.equal(gamingApp.trafficMode, 'full_queue', 'Gaming App MUST show full_queue (96%) independently!');
  assert.equal(gamingApp.queue.directDm, 1, 'Gaming App queue MUST report 1 Priority-1 direct DM / story job');
  assert.equal(moviesApp.queue.total, 0, 'Movies App queue MUST report 0 queued jobs');
  assert.equal(uJson.queue.items[0].isDirectDm, true, 'Queued Story Reply MUST be flagged isDirectDm=true for live UI badge');

  // 4) Gaming cooldown expires -> Cron drains and delivers the queued Story Reply DM cleanly!
  await dbMock.prepare("UPDATE rate_limit_state SET blocked_until = 0, call_count_pct = 20, cpu_pct = 10, total_time_pct = 15, backoff_level = 0 WHERE scope = 'app:gaming'").run();
  await dbMock.prepare("UPDATE delivery_queue SET next_run_at = 0 WHERE comment_id = 'dm:mid_qs_1'").run();
  await runCron(env);
  assert.equal(mock.state.dmsByRecipient.get('igsid_q_story_fan'), 1, 'Cron MUST deliver the queued Story Reply DM once Gaming recovers!');
  const qStoryAfter = await dbMock.prepare("SELECT status, dm_done FROM delivery_queue WHERE comment_id = 'dm:mid_qs_1'").first();
  assert.equal(qStoryAfter.status, 'done', 'Delivered Story Reply DM job MUST transition to done');

  return { storyDmQueuedAndRecovered: true, perAppVisualIsolationVerified: true };
});

// SCENARIO 14: Live Follow Check Always Enforced (Even at 80-94% Peak!) + Full Priority-1 Queue Protection (95%+) & Cron Recovery!
await runTest('14. Live Follow Check Enforced at 80-94% Peak + Priority-1 Queue Protection (95%+)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const nowMs = Date.now();

  // 1) At 85% usage (DM-Priority Peak): non-follower taps CHECK_FOLLOW::auto_b -> MUST STILL run LIVE Follow Check & refuse Link DM!
  await dbMock.prepare(
    `INSERT OR REPLACE INTO rate_limit_state (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
     VALUES ('app', 85, 70, 75, 0, 0, '', 0, '{}', ?)`
  ).bind(nowMs).run();
  mock.state.followerMap.set('igsid_peak_non_follower', false);
  const profBefore85 = mock.state.profileCalls;
  await runRequest(env, makeDmWebhook('222', 'igsid_peak_non_follower', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  assert.equal(mock.state.profileCalls, profBefore85 + 1, 'At 85% peak, CHECK_FOLLOW MUST STILL perform a live Follow Check!');
  const nonFolBody85 = JSON.stringify(mock.state.lastDmBodyByRecipient.get('igsid_peak_non_follower') || {});
  assert.ok(nonFolBody85.includes('CHECK_FOLLOW::auto_b'), 'Non-follower at 85% peak MUST get Follow retry prompt, NEVER sneak past to Link DM!');

  // Confirmed follower at 85% peak -> passes live Follow Check and receives Link DM immediately (NO delay apology on instant delivery!)
  mock.state.followerMap.set('igsid_peak_follower', true);
  await runRequest(env, makeDmWebhook('222', 'igsid_peak_follower', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  const folBody85 = JSON.stringify(mock.state.lastDmBodyByRecipient.get('igsid_peak_follower') || {});
  assert.ok(folBody85.includes('https://gaming.example/deal'), 'Confirmed follower at 85% peak MUST receive Link DM!');
  assert.ok(!folBody85.includes('آسف على التأخير'), 'Instant delivery MUST NOT include delay apology!');

  // 2) At 96% / Blocked: user taps START_FLOW::auto_b AND another taps CHECK_FOLLOW::auto_b -> BOTH safely queued in Priority 1 (0 Meta calls during block!)
  await dbMock.prepare(
    `INSERT OR REPLACE INTO rate_limit_state (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
     VALUES ('app', 96, 90, 94, 5, ?, 'حد التطبيق', 1, '{}', ?)`
  ).bind(nowMs + 5 * 60 * 1000, nowMs).run();
  const callsBeforeBlock = mock.state.calls.length;
  await runRequest(env, makeDmWebhook('222', 'igsid_q_start_1', { payload: 'START_FLOW::auto_b', text: 'START' }));
  await runRequest(env, makeDmWebhook('222', 'igsid_q_follow_1', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  assert.equal(mock.state.calls.length, callsBeforeBlock, 'At 96% block, START & CHECK_FOLLOW MUST make 0 Meta calls!');

  const qCount = (await dbMock.prepare("SELECT COUNT(*) AS c FROM delivery_queue WHERE status = 'pending' AND priority = 1 AND comment_id LIKE 'dm:pb_%'").first()).c;
  assert.equal(qCount, 2, 'Both START and CHECK_FOLLOW button taps MUST be queued safely in Priority 1!');

  // 3) Rate limit clears (<65%) after 5 minutes in queue -> Cron drains BOTH, performs LIVE follow check, AND attaches polite delay apology!
  mock.state.followerMap.set('igsid_q_start_1', false);  // non-follower -> gets Follow Gate!
  mock.state.followerMap.set('igsid_q_follow_1', true);  // confirmed follower -> gets Link DM + automatic delay apology!
  await dbMock.prepare("UPDATE rate_limit_state SET blocked_until = 0, call_count_pct = 20, cpu_pct = 10, total_time_pct = 15, backoff_level = 0 WHERE scope = 'app'").run();
  await dbMock.prepare("UPDATE delivery_queue SET next_run_at = 0, created_at = ? WHERE status = 'pending'").bind(Date.now() - 5 * 60 * 1000).run();
  await runCron(env);

  assert.equal(mock.state.dmsByRecipient.get('igsid_q_start_1'), 1, 'Queued START_FLOW tap MUST be delivered by Cron after recovery!');
  assert.equal(mock.state.dmsByRecipient.get('igsid_q_follow_1'), 1, 'Queued CHECK_FOLLOW tap MUST be delivered by Cron after recovery!');
  const startBody = JSON.stringify(mock.state.lastDmBodyByRecipient.get('igsid_q_start_1') || {});
  const followBody = JSON.stringify(mock.state.lastDmBodyByRecipient.get('igsid_q_follow_1') || {});
  assert.ok(startBody.includes('CHECK_FOLLOW::auto_b'), 'Non-follower queued START tap receives Follow Gate button after live check');
  assert.ok(followBody.includes('https://gaming.example/deal'), 'Follower queued CHECK_FOLLOW tap receives Link DM after live check');
  assert.ok(/آسف على التأخير|Sorry for the slight delay/i.test(followBody), 'Queued DM delayed >=2 min MUST automatically include polite delay apology!');

  return { liveFollowEnforcedAt85: true, delayApologyVerified: true, startQueuedAndRecovered: true, followQueuedAndLiveChecked: true };
});

// SCENARIO 15: Priority Queue Hardening — Zero Head-of-Line Blocking (SQL Filter) + Zero Wasted P3/P4 Pulls + 3-Repeat Spam Cap!
await runTest('15. Priority Queue Hardening (SQL Isolation + Zero Wasted P3/P4 Reschedules + 3-Repeat Spam Cap)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const nowMs = Date.now();

  // 1) Block Account A with 25 pending Priority-1 jobs (> fetchLimit=18!) while Account B is healthy with 2 Priority-2 jobs!
  await dbMock.prepare(
    `INSERT OR REPLACE INTO rate_limit_state (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
     VALUES ('account:acc_a', 100, 90, 95, 10, ?, 'BUC block on A', 1, '{}', ?)`
  ).bind(nowMs + 10 * 60 * 1000, nowMs).run();
  for (let i = 1; i <= 25; i++) {
    await dbMock.prepare(
      `INSERT INTO delivery_queue (id, comment_id, account_id, automation_id, automation_name, post_id, username, comment_text, comment_created_at, public_reply_text, dm_payload_json, status, priority, public_reply_done, dm_done, retries, next_run_at, lease_until, lease_owner, last_error, created_at, updated_at)
       VALUES (?, ?, 'acc_a', 'auto_a', 'Movies', 'reel_1', ?, 'hi', ?, 'رد', '{"text":"dm","buttons":[]}', 'pending', 1, 0, 0, 0, 0, 0, '', '', ?, ?)`
    ).bind(`q_blk_a_${i}`, `cmt_blk_a_${i}`, `blk_fan_${i}`, nowMs, nowMs, nowMs).run();
  }
  await dbMock.prepare(
    `INSERT INTO delivery_queue (id, comment_id, account_id, automation_id, automation_name, post_id, username, comment_text, comment_created_at, public_reply_text, dm_payload_json, status, priority, public_reply_done, dm_done, retries, next_run_at, lease_until, lease_owner, last_error, created_at, updated_at)
     VALUES ('q_hlth_b_1', 'cmt_hlth_b_1', 'acc_b', 'auto_b', 'Gaming', 'reel_2', 'hlth_b1', 'hi', ?, 'رد ب', '{"text":"dm b","buttons":[]}', 'pending', 2, 0, 0, 0, 0, 0, '', '', ?, ?)`
  ).bind(nowMs, nowMs, nowMs).run();

  // Cron MUST immediately deliver Account B's job despite 25 blocked Priority-1 jobs ahead of it on Account A!
  await runCron(env);
  assert.equal(mock.state.privateRepliesByComment.get('cmt_hlth_b_1') || 0, 1, 'Healthy Account B MUST NOT be head-of-line blocked by 25 blocked Account A jobs!');

  // 2) Zero Wasted Cron Reschedules on P3/P4 while usage is 70% (>= 65%):
  await dbMock.prepare("DELETE FROM delivery_queue").run();
  await dbMock.prepare("DELETE FROM rate_limit_state").run();
  await dbMock.prepare(
    `INSERT OR REPLACE INTO rate_limit_state (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
     VALUES ('app', 70, 60, 65, 0, 0, '', 0, '{}', ?)`
  ).bind(Date.now()).run();
  await dbMock.prepare(
    `INSERT INTO delivery_queue (id, comment_id, account_id, automation_id, automation_name, post_id, username, comment_text, comment_created_at, public_reply_text, dm_payload_json, status, priority, public_reply_done, dm_done, retries, next_run_at, lease_until, lease_owner, last_error, created_at, updated_at)
     VALUES ('q_p3_wait', 'cmt_p3_wait', 'acc_a', 'auto_a', 'Movies', 'reel_1', 'p3_fan', 'hi', ?, 'رد عام', '{"text":"dm","buttons":[]}', 'pending', 3, 0, 1, 0, 0, 0, '', '', ?, ?)`
  ).bind(nowMs, nowMs, nowMs).run();
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('last_retention_at', ?, ?)").bind(String(Date.now()), new Date().toISOString()).run();

  const writesBeforeSkip = dbMock.stats.rowsWritten;
  await runCron(env);
  assert.equal(dbMock.stats.rowsWritten, writesBeforeSkip, 'At 70% usage, SQL filter MUST skip Priority-3 job with ZERO wasted D1 writes!');

  // 3) Extreme Repeat Spam Safety Cap: 1st immediate + 3 repeats queued (= 4 max), 5th & 6th IGNORED (0 Meta calls, 0 queue writes!)
  await dbMock.prepare("DELETE FROM delivery_queue").run();
  await dbMock.prepare("DELETE FROM rate_limit_state").run();
  for (let i = 1; i <= 6; i++) {
    await runRequest(env, makeCommentWebhook('111', 'reel_1', `cmt_troll_${i}`, 'mega_spammer', `سبام ${i}`));
  }
  const trollRows = (await dbMock.prepare("SELECT COUNT(*) AS c FROM delivery_queue WHERE username = 'mega_spammer'").first()).c;
  const trollQueuedP4 = (await dbMock.prepare("SELECT COUNT(*) AS c FROM delivery_queue WHERE username = 'mega_spammer' AND priority = 4 AND status = 'pending'").first()).c;
  assert.equal(mock.state.privateRepliesByComment.get('cmt_troll_1') || 0, 1, '1st comment delivered immediately');
  assert.equal(trollRows, 4, 'Max 4 rows total (1 immediate + 3 repeats); 5th & 6th MUST be ignored cleanly!');
  assert.equal(trollQueuedP4, 3, 'Exactly 3 repeat comments queued in Priority 4');

  return { zeroHeadOfLineBlocking: true, zeroWastedP3P4Writes: true, spamCap4Verified: true };
});

// SCENARIO 16: Interactive Button Tap Spam Guard (START 1x/24h, CHECK_FOLLOW locked after Link DM + 15s cooldown on non-follower spam, QR 1x/24h)
await runTest('16. Interactive Button Tap Spam Guard (0 Meta Calls on Repeat Taps)', async (mock) => {
  const { env, dbMock } = await seedEnv();

  // 1) User taps START_FLOW::auto_b 3 times rapidly -> ONLY 1st tap fires; 2nd & 3rd make 0 Meta API calls!
  mock.state.followerMap.set('igsid_btn_spam1', false);
  await runRequest(env, makeDmWebhook('222', 'igsid_btn_spam1', { payload: 'START_FLOW::auto_b', text: 'START' }));
  const callsAfterStart1 = mock.state.calls.length;
  await runRequest(env, makeDmWebhook('222', 'igsid_btn_spam1', { payload: 'START_FLOW::auto_b', text: 'START' }));
  await runRequest(env, makeDmWebhook('222', 'igsid_btn_spam1', { payload: 'START_FLOW::auto_b', text: 'START' }));
  assert.equal(mock.state.calls.length, callsAfterStart1, 'Duplicate START_FLOW taps MUST make 0 Meta API calls!');

  // 2) Non-follower spams CHECK_FOLLOW::auto_b 3 times in 1 second -> ONLY 1st fires; 2nd & 3rd blocked by 15s cooldown (0 Meta calls!)
  await runRequest(env, makeDmWebhook('222', 'igsid_btn_spam1', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  const callsAfterFailCheck = mock.state.calls.length;
  await runRequest(env, makeDmWebhook('222', 'igsid_btn_spam1', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  await runRequest(env, makeDmWebhook('222', 'igsid_btn_spam1', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  assert.equal(mock.state.calls.length, callsAfterFailCheck, 'Rapid spam taps on CHECK_FOLLOW within 15s MUST make 0 Meta API calls!');

  // 3) After 15s, user ACTUALLY follows and taps CHECK_FOLLOW -> receives Link DM, and button locks permanently!
  await dbMock.prepare("UPDATE event_dedup SET created_at = created_at - 20000 WHERE event_key LIKE 'btn_guard:%follow_try%'").run();
  mock.state.followerMap.set('igsid_btn_spam1', true);
  await runRequest(env, makeDmWebhook('222', 'igsid_btn_spam1', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  const callsAfterLinkDelivered = mock.state.calls.length;
  // Even after 1 hour, tapping CHECK_FOLLOW again MUST make 0 Meta API calls because Link DM was already delivered!
  await dbMock.prepare("UPDATE event_dedup SET created_at = created_at - 3600000 WHERE event_key LIKE 'btn_guard:%follow_try%'").run();
  await runRequest(env, makeDmWebhook('222', 'igsid_btn_spam1', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  assert.equal(mock.state.calls.length, callsAfterLinkDelivered, 'Once Link DM is delivered, repeat CHECK_FOLLOW taps MUST make 0 Meta API calls!');

  // 4) Surge 95%+ test: user impatiently taps CHECK_FOLLOW 3 times (even >15s apart!) while queued -> MUST create ONLY 1 queue job & send ONLY 1 DM!
  await dbMock.prepare(
    `INSERT OR REPLACE INTO rate_limit_state
      (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
     VALUES ('app', 98, 96, 97, 0, 0, '', 0, '{}', ?)`
  ).bind(Date.now()).run();
  mock.state.followerMap.set('igsid_btn_surge', true);
  await runRequest(env, makeDmWebhook('222', 'igsid_btn_surge', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  // Simulate 20 seconds passing so 15s cooldown expires while the first tap is STILL pending in queue!
  await dbMock.prepare("UPDATE event_dedup SET created_at = created_at - 20000 WHERE event_key LIKE 'btn_guard:%igsid_btn_surge'").run();
  await runRequest(env, makeDmWebhook('222', 'igsid_btn_surge', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  await dbMock.prepare("UPDATE event_dedup SET created_at = created_at - 20000 WHERE event_key LIKE 'btn_guard:%igsid_btn_surge'").run();
  await runRequest(env, makeDmWebhook('222', 'igsid_btn_surge', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  const surgePendingCnt = (await dbMock.prepare("SELECT COUNT(*) AS c FROM delivery_queue WHERE status = 'pending' AND dm_payload_json LIKE '%igsid_btn_surge%'").first()).c;
  assert.equal(surgePendingCnt, 1, 'Impatient repeat CHECK_FOLLOW taps during 95%+ surge MUST keep ONLY 1 job in queue (never pile up)!');
  // Cool down and drain -> user MUST receive EXACTLY 1 DM!
  await dbMock.prepare("UPDATE rate_limit_state SET call_count_pct = 20, cpu_pct = 15, total_time_pct = 18, updated_at = ? WHERE scope = 'app'").bind(Date.now()).run();
  await dbMock.prepare("UPDATE delivery_queue SET next_run_at = 0 WHERE dm_payload_json LIKE '%igsid_btn_surge%'").run();
  await runCron(env);
  assert.equal(mock.state.dmsByRecipient.get('igsid_btn_surge'), 1, 'Queued CHECK_FOLLOW MUST deliver EXACTLY 1 DM after drain!');

  return { startLocked: true, nonFollowerCooldownVerified: true, followLockedAfterLink: true, surgeQueueDedupVerified: true };
});

// SCENARIO 17: Smart IG DM Templates (640-char AutoPublic-style Button Template + Explicit Title/Subtitle Generic Card + Zero Word Chopping)
await runTest('17. Smart IG DM Templates (640-Char Long Card + Explicit Title/Subtitle + Word-Safe Split)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const mainRow = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const mainObj = JSON.parse(mainRow.v);

  // Add Automation auto_tpl with explicit Title + Subtitle on opening_dm AND long >80-char single message on dm_message!
  const longAutoPublicMsg = 'دا الموقع\nمتنساش كود الخصم\nPROMO2026\nالكود بيشتغل على اول اوردر بس ف استغله صح\nالموقع بيبيع اكونتات ستيم اوفلاين انا مجربه من زمان والاكونتات شغالة لحد دلوقتي ف متقلقش\nمتنساش الفولو 🫡';
  mainObj.automations.push({
    id: 'auto_tpl', name: 'تيست القوالب', accountId: 'acc_b', channel: 'comment', postId: 'reel_tpl', triggerType: 'any', active: true,
    stats: { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0 },
    flow: {
      nodes: [
        { id: 't_tpl', type: 'trigger', data: { channel: 'comment', accountId: 'acc_b', postId: 'reel_tpl', postIds: ['reel_tpl'], triggerType: 'any' } },
        { id: 'o_tpl', type: 'opening_dm', data: { message: 'أهلاً دوس START 👇', subtitle: '(لو الرد اتأخر شوية فده بسبب الضغط، هيوصلك تلقائيًا من غير ما تبعت تاني 🙏)', buttonText: 'START' } },
        { id: 'f_tpl', type: 'follow_gate', data: { requestMessage: 'اعمل فولو', confirmButtonText: 'عملت فولو' } },
        { id: 'd_tpl', type: 'dm_message', data: { message: longAutoPublicMsg, existingFollowerMessage: longAutoPublicMsg, subtitle: '', existingFollowerSubtitle: '', buttons: [{ id: 'b1', type: 'url', label: 'الموقع', value: 'https://example.com' }, { id: 'b2', type: 'url', label: 'discord', value: 'https://discord.gg/test' }] } }
      ],
      edges: [
        { id: 'e1', from: 't_tpl', fromPort: 'out', to: 'o_tpl' },
        { id: 'e2', from: 'o_tpl', fromPort: 'out', to: 'f_tpl' },
        { id: 'e3', from: 'f_tpl', fromPort: 'followed', to: 'd_tpl' }
      ]
    }
  });
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(mainObj), new Date().toISOString()).run();

  // 1) Comment triggers Opening DM with explicit subtitle -> MUST send Generic Template with clean title & subtitle!
  await runRequest(env, makeCommentWebhook('222', 'reel_tpl', 'cmt_tpl_1', 'fan_tpl', 'تفاصيل'));
  const openCall = mock.state.calls.find(c => c.url.includes('/messages') && c.body?.recipient?.comment_id === 'cmt_tpl_1');
  assert.ok(openCall, 'Opening DM call must exist');
  const openPayload = openCall.body.message.attachment.payload;
  assert.equal(openPayload.template_type, 'generic', 'Explicit Title+Subtitle MUST send Generic Template!');
  assert.ok(openPayload.elements[0].title.includes('أهلاً دوس') && openPayload.elements[0].title.includes('START'), 'Title must remain intact');
  assert.ok(openPayload.elements[0].subtitle.includes('لو الرد اتأخر شوية'), 'Subtitle must appear cleanly in subtitle field');
  assert.ok(!openPayload.elements[0].subtitle.startsWith('سائل'), 'Arabic word must NEVER be chopped in half!');

  // 2) User taps START (already following) -> Long 180+ char message without subtitle MUST send Button Template with FULL text!
  mock.state.followerMap.set('igsid_tpl_long', true);
  await runRequest(env, makeDmWebhook('222', 'igsid_tpl_long', { payload: 'START_FLOW::auto_tpl', text: 'START' }));
  const longCall = mock.state.calls.find(c => c.url.includes('/messages') && c.body?.recipient?.id === 'igsid_tpl_long');
  assert.ok(longCall, 'Long Link DM call must exist');
  const longPayload = longCall.body.message.attachment.payload;
  assert.equal(longPayload.template_type, 'button', 'Long >80-char single message without subtitle MUST send Button Template (640 chars)!');
  assert.ok(longPayload.text.includes('الموقع بيبيع اكونتات ستيم اوفلاين') && longPayload.text.includes('متنساش الفولو'), 'Full long text must arrive intact without 80-char truncation!');
  assert.equal(longPayload.buttons.length, 2, 'Both URL buttons must be preserved');

  return { genericTitleSubtitleVerified: true, longButton640Verified: true };
});

// SCENARIO 18: Ignore Nested Comment Replies (IG parent_id + FB parent_id !== post_id) & Toggle OFF
await runTest('18. Nested Comment Reply Guard (IG & FB parent_id Ignored by Default, Toggleable)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const mainRow = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const mainObj = JSON.parse(mainRow.v);
  mainObj.accounts.push({
    id: 'acc_fb', platform: 'facebook', name: 'FB Page', handle: 'FB Page', externalId: '333',
    accessToken: 'FB_TOK', tokenType: 'page', connectedVia: 'oauth', active: true, createdAt: new Date().toISOString()
  });
  mainObj.automations.push({
    id: 'auto_fb', accountId: 'acc_fb', name: 'FB Auto', active: true, postId: 'fb_post_1', postIds: ['fb_post_1'],
    triggerType: 'any', keywords: [], publicReply: { enabled: true, variations: ['تم'] },
    dmFlow: { enabled: true, message: 'اللينك', buttons: [] }
  });
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(mainObj), new Date().toISOString()).run();

  // 1) IG nested reply (parent_id set) -> MUST be ignored (0 Meta calls!)
  const igNestedReq = new Request('https://replyflow.test/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      entry: [{ id: '111', changes: [{ field: 'comments', value: { id: 'ig_reply_1', parent_id: 'ig_top_0', text: 'شكراً يا كبير', from: { id: 'u_99', username: 'fan_nested' }, media: { id: 'reel_1' } } }] }]
    })
  });
  await runRequest(env, igNestedReq);
  assert.equal(mock.state.calls.length, 0, 'IG nested reply MUST make 0 Meta calls when ignoreNestedReplies=true!');

  // 1b) IG Reels nested reply where Meta omits parent_id but prepends @ownerHandle -> MUST ALSO be ignored (0 Meta calls!)
  const igOwnerMentionReply = new Request('https://replyflow.test/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      entry: [{ id: '111', changes: [{ field: 'comments', value: { id: 'ig_reply_1b', text: '@creator_one شكراً', from: { id: 'u_99', username: 'fan_nested' }, media: { id: 'reel_1' } } }] }]
    })
  });
  await runRequest(env, igOwnerMentionReply);
  assert.equal(mock.state.calls.length, 0, 'IG reply starting with @ownerHandle (even without parent_id) MUST make 0 Meta calls!');

  // 2) FB nested reply (parent_id !== post_id) -> MUST be ignored (0 Meta calls!)
  const fbNestedReq = new Request('https://replyflow.test/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      entry: [{ id: '333', changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: 'fb_reply_1', parent_id: 'fb_parent_cmt', post_id: 'fb_post_1', message: 'تسلم', from: { id: 'fb_u1', name: 'Fan FB' } } }] }]
    })
  });
  await runRequest(env, fbNestedReq);
  assert.equal(mock.state.calls.length, 0, 'FB nested reply MUST make 0 Meta calls when ignoreNestedReplies=true!');

  // 3) FB top-level comment (parent_id === post_id) -> MUST trigger normally!
  const fbTopReq = new Request('https://replyflow.test/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      entry: [{ id: '333', changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: 'fb_top_1', parent_id: 'fb_post_1', post_id: 'fb_post_1', message: 'لينك', from: { id: 'fb_u2', name: 'Fan Top' } } }] }]
    })
  });
  await runRequest(env, fbTopReq);
  assert.ok(mock.state.calls.length >= 2, 'FB top-level comment (parent_id === post_id) MUST deliver normally!');

  // 4) Turning ignoreNestedReplies=false allows nested replies to trigger!
  const callsBeforeToggle = mock.state.calls.length;
  mainObj.settings.ignoreNestedReplies = false;
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(mainObj), new Date().toISOString()).run();
  const igNestedAllowedReq = new Request('https://replyflow.test/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      entry: [{ id: '111', changes: [{ field: 'comments', value: { id: 'ig_reply_2', parent_id: 'ig_top_0', text: 'لينك', from: { id: 'u_99', username: 'fan_nested_2' }, media: { id: 'reel_1' } } }] }]
    })
  });
  await runRequest(env, igNestedAllowedReq);
  assert.ok(mock.state.calls.length > callsBeforeToggle, 'When ignoreNestedReplies=false, nested reply MUST be processed!');

  return { igNestedIgnored: true, fbNestedIgnored: true, fbTopDelivered: true, toggleVerified: true };
});

// SCENARIO 19: Max Failed Follow Check Attempts Cap (4 fails/24h -> 5th tap = 0 Meta calls!)
await runTest('19. Failed Follow Check Daily Cap (4 Failed Taps Allowed, 5th Blocked with 0 Meta Calls)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  mock.state.followerMap.set('igsid_troll_nofollow', false);

  for (let i = 1; i <= 4; i++) {
    await dbMock.prepare("UPDATE event_dedup SET created_at = created_at - 20000 WHERE event_key LIKE 'btn_guard:%igsid_troll_nofollow'").run();
    const before = mock.state.calls.length;
    await runRequest(env, makeDmWebhook('222', 'igsid_troll_nofollow', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
    assert.ok(mock.state.calls.length > before, `Attempt #${i} (<= 4) MUST run live follow check and reply`);
  }

  // 5th failed attempt within 24h (even after 15s cooldown passes!) -> MUST make 0 Meta API calls!
  await dbMock.prepare("UPDATE event_dedup SET created_at = created_at - 20000 WHERE event_key LIKE 'btn_guard:%igsid_troll_nofollow'").run();
  const callsAfter4th = mock.state.calls.length;
  await runRequest(env, makeDmWebhook('222', 'igsid_troll_nofollow', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  assert.equal(mock.state.calls.length, callsAfter4th, '5th failed CHECK_FOLLOW attempt within 24h MUST make 0 Meta API calls!');

  // Meanwhile a genuine user who fails twice then follows on 3rd attempt MUST receive the Link DM!
  mock.state.followerMap.set('igsid_genuine', false);
  await runRequest(env, makeDmWebhook('222', 'igsid_genuine', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  await dbMock.prepare("UPDATE event_dedup SET created_at = created_at - 20000 WHERE event_key LIKE 'btn_guard:%igsid_genuine'").run();
  mock.state.followerMap.set('igsid_genuine', true);
  await runRequest(env, makeDmWebhook('222', 'igsid_genuine', { payload: 'CHECK_FOLLOW::auto_b', text: 'عملت فولو' }));
  assert.equal(mock.state.dmsByRecipient.get('igsid_genuine'), 2, 'Genuine follower MUST get not-following DM then final Link DM on 2nd attempt!');

  return { trollCappedAt4: true, genuineFollowerSucceeded: true };
});

// SCENARIO 20: Backup Export/Import Preserves ALL Secrets (Admin PIN, Primary Secret, Secondary Meta App Secrets, Telegram, OAuth Tokens)
await runTest('20. Backup Export/Import Preserves Admin PIN, Secondary Meta App Secrets & All Tokens', async () => {
  const { env, dbMock } = await seedEnv();
  const mainRow = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const mainObj = JSON.parse(mainRow.v);
  mainObj.settings.appSecret = 'PRIMARY_SUPER_SECRET';
  mainObj.settings.telegramBotToken = 'TG_SECRET_123';
  mainObj.settings.adminPin = '998877';
  mainObj.settings.metaApps = [
    { key: 'gaming', label: 'Gaming App', appId: '999000', appSecret: 'GAMING_SUPER_SECRET', verifyToken: 'rf_g_2026' }
  ];
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(mainObj), new Date().toISOString()).run();

  // Authenticate with Admin PIN first
  const loginRes = await runRequest(env, new Request('https://replyflow.test/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '998877' })
  }));
  const setCookie = loginRes.headers.get('set-cookie') || '';
  const authCookie = setCookie.split(';')[0];
  assert.ok(authCookie.startsWith('rf_auth='), 'Login MUST set rf_auth cookie');

  // Export sanitized backup (all secrets stripped!)
  const expRes = await runRequest(env, new Request('https://replyflow.test/api/backup', { headers: { Cookie: authCookie } }));
  const exported = await expRes.json();
  assert.equal(exported.settings.adminPin, '', 'Exported backup MUST strip adminPin');
  assert.equal(exported.settings.metaApps[0].appSecret, '', 'Exported backup MUST strip secondary Meta App Secret');

  // Import that sanitized backup back in -> MUST preserve ALL live secrets!
  const impRes = await runRequest(env, new Request('https://replyflow.test/api/backup/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: authCookie },
    body: JSON.stringify(exported)
  }));
  assert.equal(impRes.status, 200, 'Backup import MUST succeed');

  const afterRow = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const afterMain = JSON.parse(afterRow.v);
  assert.equal(afterMain.settings.appSecret, 'PRIMARY_SUPER_SECRET', 'Primary App Secret MUST be preserved');
  assert.equal(afterMain.settings.telegramBotToken, 'TG_SECRET_123', 'Telegram token MUST be preserved');
  assert.equal(afterMain.settings.adminPin, '998877', 'Admin PIN MUST be preserved');
  assert.equal(afterMain.settings.metaApps[0].appSecret, 'GAMING_SUPER_SECRET', 'Secondary Meta App Secret MUST be preserved');
  assert.equal(afterMain.accounts[0].accessToken, 'SECRET_PAGE_TOKEN_A', 'OAuth access tokens MUST be preserved');

  return { allSecretsPreserved: true };
});

// SCENARIO 21: Meta Error #190 Token Expiry Detection + UI Alert Banner + Rate-Limited Telegram Alert + Auto-Clear
await runTest('21. Meta Error #190 Token Expiry Banner + Rate-Limited Telegram Alert + Auto-Clear', async () => {
  const { env, dbMock } = await seedEnv();
  const mainRow = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const mainObj = JSON.parse(mainRow.v);
  mainObj.settings.telegramBotToken = 'BOT_TEST_TOKEN';
  mainObj.settings.telegramChatId = '12345678';
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(mainObj), new Date().toISOString()).run();

  let tgMessages = 0;
  let tokenDead = true;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) {
      tgMessages += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (tokenDead) {
      return new Response(JSON.stringify({ error: { message: 'Error validating access token: Session has expired', type: 'OAuthException', code: 190 } }), { status: 401 });
    }
    return new Response(JSON.stringify({ id: '111', username: 'creator_one' }), { status: 200 });
  };

  // Two comments fail with Meta #190 -> MUST record alert & send ONLY 1 Telegram alert (6h dedup)!
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'cmt_190_1', 'u_1', 'لينك'));
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'cmt_190_2', 'u_2', 'لينك'));
  assert.equal(tgMessages, 1, 'Telegram alert for error #190 MUST fire ONCE per 6h (no spam)!');

  // /api/state MUST surface the active tokenAlert for acc_a!
  const stRes = await runRequest(env, new Request('https://replyflow.test/api/state'));
  const stJson = await stRes.json();
  assert.equal(stJson.tokenAlerts.length, 1, '/api/state MUST include active tokenAlert');
  assert.equal(stJson.tokenAlerts[0].accountId, 'acc_a');
  assert.equal(stJson.tokenAlerts[0].code, 190);

  // Once token is valid again & probe succeeds -> alert MUST auto-clear!
  tokenDead = false;
  await runRequest(env, new Request('https://replyflow.test/api/usage/probe-apps', { method: 'POST' }));
  const stAfter = await (await runRequest(env, new Request('https://replyflow.test/api/state'))).json();
  assert.equal(stAfter.tokenAlerts.length, 0, 'Token alert MUST auto-clear after successful probe/reconnect!');

  return { alertRecorded: true, telegramDeduped: true, autoCleared: true };
});

// SCENARIO 22: Test Account Bypass (Limits Enforced First, Then Bypassed Cleanly for Configured Test Account!)
await runTest('22. Test Account Bypass (Limits Active First -> Bypass Enables Unlimited Re-Testing)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const mainRow = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const mainObj = JSON.parse(mainRow.v);
  // Pre-seed cached username for igsid_owner_test -> creator_one
  await dbMock.prepare(
    `INSERT OR REPLACE INTO meta_user_cache (cache_key, account_id, sender_id, username, name, is_follower, updated_at, last_user_interaction_at)
     VALUES ('acc_b:igsid_owner_test', 'acc_b', 'igsid_owner_test', 'creator_one', 'Creator', 1, ?, ?)`
  ).bind(Date.now(), Date.now()).run();

  // PART A: Bypass OFF -> Limits MUST apply to @creator_one too!
  // 1st comment -> Priority 2 immediate; 2nd comment on SAME post -> Priority 4 queued!
  await runRequest(env, makeCommentWebhook('222', 'reel_2', 'cmt_lim_1', 'creator_one', 'تست'));
  await runRequest(env, makeCommentWebhook('222', 'reel_2', 'cmt_lim_2', 'creator_one', 'تست'));
  const p4WhenOff = (await dbMock.prepare("SELECT COUNT(*) AS c FROM delivery_queue WHERE status = 'pending' AND priority = 4 AND username = 'creator_one'").first()).c;
  assert.equal(p4WhenOff, 1, 'With testBypassHandles empty, 2nd comment from creator_one MUST defer to Priority 4!');

  // Duplicate START_FLOW blocked when bypass is OFF!
  mock.state.usernameMap = new Map([['igsid_owner_test', 'creator_one']]);
  mock.state.followerMap.set('igsid_owner_test', true);
  await runRequest(env, makeDmWebhook('222', 'igsid_owner_test', { payload: 'START_FLOW::auto_b', text: 'START' }));
  const callsAfterStartOff = mock.state.calls.length;
  await runRequest(env, makeDmWebhook('222', 'igsid_owner_test', { payload: 'START_FLOW::auto_b', text: 'START' }));
  assert.equal(mock.state.calls.length, callsAfterStartOff, 'With bypass OFF, 2nd START tap from creator_one MUST be blocked!');

  // PART B: Enable testBypassHandles = '@creator_one' -> Unlimited immediate re-testing!
  mainObj.settings.testBypassHandles = '@creator_one';
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(mainObj), new Date().toISOString()).run();

  // 3rd, 4th, 5th, 6th comments on SAME post -> ALL execute immediately as Priority 2 (never capped at 4, never deferred to P4)!
  for (let i = 3; i <= 6; i++) {
    const before = mock.state.calls.length;
    await runRequest(env, makeCommentWebhook('222', 'reel_2', `cmt_byp_${i}`, 'creator_one', 'تست'));
    assert.ok(mock.state.calls.length >= before + 2, `Bypass comment #${i} from creator_one MUST deliver immediately!`);
  }
  // Repeat START_FLOW & CHECK_FOLLOW taps -> BOTH work again immediately!
  const beforeBypassStart = mock.state.calls.length;
  await runRequest(env, makeDmWebhook('222', 'igsid_owner_test', { payload: 'START_FLOW::auto_b', text: 'START' }));
  await runRequest(env, makeDmWebhook('222', 'igsid_owner_test', { payload: 'START_FLOW::auto_b', text: 'START' }));
  assert.ok(mock.state.calls.length >= beforeBypassStart + 4, 'With bypass ON, repeated START_FLOW taps from creator_one MUST work every time!');

  return { limitsProvenFirst: true, bypassUnlimitedVerified: true };
});

// SCENARIO 23: Never-Hit-100% Ceiling Guard (5-10m Cooldown + Single-Job P1/P2 Probe Only — Never P3/P4 or 6-Job Burst!)
await runTest('23. Never-Hit-100% Ceiling Guard (5-10m Cooldown + Single-Job P1/P2 Probe Only)', async (mock) => {
  const { env, dbMock } = await seedEnv();

  // Seed 3 Priority-2 comments + 1 Priority-3 deferred reply while app is JUST coming off a 96% pause (blocked_until expired, backoff_level=1)
  const now = Date.now();
  await dbMock.prepare(
    `INSERT OR REPLACE INTO rate_limit_state
      (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
     VALUES ('app', 38, 0, 96, 0, ?, 'استهلاك التطبيق 96%', 1, '{}', ?)`
  ).bind(now - 5000, now - 310000).run();

  // Insert 1 Priority-3 job + 2 Priority-2 jobs (all due now)
  for (const [id, prio, dmDone] of [['q_p3_probe', 3, 1], ['q_p2_probe1', 2, 0], ['q_p2_probe2', 2, 0]]) {
    await dbMock.prepare(
      `INSERT INTO delivery_queue (id, comment_id, account_id, automation_id, automation_name, post_id, username, comment_text, comment_created_at, public_reply_text, dm_payload_json, status, priority, public_reply_done, dm_done, retries, next_run_at, lease_until, lease_owner, last_error, created_at, updated_at)
       VALUES (?, ?, 'acc_a', 'auto_a', 'Movies', 'reel_1', 'fan_probe', 'تست', ?, 'رد', ?, 'pending', ?, 0, ?, 0, 0, 0, '', '', ?, ?)`
    ).bind(id, `cmt_${id}`, now, JSON.stringify({ text: 'لينك', buttons: [] }), prio, dmDone, now, now).run();
  }

  // Mock Meta returning 96% (still hot!) on the single probe call
  const origFetch = globalThis.fetch;
  let probeCalls = 0;
  globalThis.fetch = async (url, init) => {
    probeCalls += 1;
    return new Response(JSON.stringify({ recipient_id: 'igsid_p', message_id: 'mid_p' }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-app-usage': JSON.stringify({ call_count: 39, total_cputime: 0, total_time: 96 })
      }
    });
  };

  await runCron(env);
  globalThis.fetch = origFetch;

  // MUST send AT MOST 1 single DM-First call (NEVER 6 jobs, NEVER Priority 3, NEVER public reply during hot probe!)
  assert.equal(probeCalls, 1, 'Post-95% probe MUST send ONLY 1 single DM-First Meta call (never a multi-job burst)!');
  const p3StillPending = (await dbMock.prepare("SELECT status FROM delivery_queue WHERE id = 'q_p3_probe'").first()).status;
  assert.equal(p3StillPending, 'pending', 'Priority 3 MUST NEVER be used to probe Meta right after a 95%+ pause!');
  const p2SecondStillPending = (await dbMock.prepare("SELECT status FROM delivery_queue WHERE id = 'q_p2_probe2'").first()).status;
  assert.equal(p2SecondStillPending, 'pending', '2nd Priority-2 job MUST remain pending while probing hot app!');

  // Verify blocked_until was set to at least ~5 minutes ahead (>= 290s)
  const stAfter = await dbMock.prepare("SELECT blocked_until FROM rate_limit_state WHERE scope = 'app'").first();
  assert.ok((Number(stAfter.blocked_until) - Date.now()) >= 280000, 'Re-pause at 96% MUST wait at least 5 minutes so we never march into 100%!');

  return { singleProbeCallOnly: true, p3HeldBack: true, fiveMinCooldownVerified: true };
});

// SCENARIO 24: Post-60m Cooldown Expiry Unlocks Lonely Priority-3 Deferred Reply (No Permanent Deadlock!)
await runTest('24. Post-60m Cooldown Expiry Unlocks Lonely Priority-3 Deferred Reply', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const now = Date.now();
  const seventyMinAgo = now - 70 * 60 * 1000;

  // App hit 98% over an hour ago (blocked_until expired, backoff_level=1, updated_at = 70m ago)
  await dbMock.prepare(
    `INSERT OR REPLACE INTO rate_limit_state
      (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
     VALUES ('app', 98, 0, 98, 0, ?, 'App usage 98%', 1, '{}', ?)`
  ).bind(seventyMinAgo + 600000, seventyMinAgo).run();

  // Only a lonely Priority-3 deferred public reply remains in the queue (zero P1/P2 jobs)
  await dbMock.prepare(
    `INSERT INTO delivery_queue (id, comment_id, account_id, automation_id, automation_name, post_id, username, comment_text, comment_created_at, public_reply_text, dm_payload_json, status, priority, public_reply_done, dm_done, retries, next_run_at, lease_until, lease_owner, last_error, created_at, updated_at)
     VALUES ('q_p3_lonely', 'cmt_p3_lonely', 'acc_a', 'auto_a', 'Demo', 'reel_1', 'fan_lonely', 'test', ?, 'Public reply after cooldown', NULL, 'pending', 3, 0, 1, 0, ?, 0, '', 'deferred', ?, ?)`
  ).bind(seventyMinAgo, seventyMinAgo + 300000, seventyMinAgo, seventyMinAgo).run();

  const origFetch = globalThis.fetch;
  let replyCalls = 0;
  globalThis.fetch = async () => {
    replyCalls += 1;
    return new Response(JSON.stringify({ id: 'rep_ok' }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-app-usage': JSON.stringify({ call_count: 1, total_cputime: 0, total_time: 1 })
      }
    });
  };

  await runCron(env);
  globalThis.fetch = origFetch;

  assert.equal(replyCalls, 1, 'Lonely Priority-3 job MUST drain automatically once Meta 60-min window cools down!');
  const statusAfter = (await dbMock.prepare("SELECT status FROM delivery_queue WHERE id = 'q_p3_lonely'").first()).status;
  assert.equal(statusAfter, 'done', 'Priority-3 job MUST complete as done (no infinite hot-probe deadlock)!');

  return { lonelyP3Drained: true, deadlockPrevented: true };
});

// SCENARIO 25: 15-Minute Smart Single-Probe Unlock (1 P3 Probe -> Refreshes Header -> Unlocks Rest Immediately!)
await runTest('25. 15-Minute Smart Single-Probe Unlock (1 P3 Probe -> Unlocks Queue in 15m)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const now = Date.now();
  const sixteenMinAgo = now - 16 * 60 * 1000;

  // App paused at 98% 16 minutes ago (cooldown expired, backoff_level=1, zero P1/P2 jobs)
  await dbMock.prepare(
    `INSERT OR REPLACE INTO rate_limit_state
      (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
     VALUES ('app', 98, 0, 98, 0, ?, 'App usage 98%', 1, '{}', ?)`
  ).bind(sixteenMinAgo + 600000, sixteenMinAgo).run();

  // Seed 3 Priority-3 deferred public replies
  for (const id of ['q_p3_s1', 'q_p3_s2', 'q_p3_s3']) {
    await dbMock.prepare(
      `INSERT INTO delivery_queue (id, comment_id, account_id, automation_id, automation_name, post_id, username, comment_text, comment_created_at, public_reply_text, dm_payload_json, status, priority, public_reply_done, dm_done, retries, next_run_at, lease_until, lease_owner, last_error, created_at, updated_at)
       VALUES (?, ?, 'acc_a', 'auto_a', 'Demo', 'reel_1', 'fan_soft', 'test', ?, 'Public reply', NULL, 'pending', 3, 0, 1, 0, ?, 0, '', 'deferred', ?, ?)`
    ).bind(id, `cmt_${id}`, sixteenMinAgo, sixteenMinAgo + 300000, sixteenMinAgo, sixteenMinAgo).run();
  }

  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ id: `rep_${calls}` }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-app-usage': JSON.stringify({ call_count: 35, total_cputime: 10, total_time: 30 })
      }
    });
  };

  // Tick 1 (at 16m): MUST send EXACTLY 1 single probe job (never all 3!) and refresh rate_limit_state to 35% & backoff_level=0
  await runCron(env);
  assert.equal(calls, 1, '15-min soft probe MUST send ONLY 1 single Priority-3 probe call first!');
  const stMid = await dbMock.prepare("SELECT call_count_pct, backoff_level FROM rate_limit_state WHERE scope = 'app'").first();
  assert.equal(Number(stMid.call_count_pct), 35, 'Soft probe MUST persist fresh Meta header (35%) even on comment_reply!');
  assert.equal(Number(stMid.backoff_level), 0, 'Soft probe returning 35% MUST clear backoff_level to 0!');

  // Tick 2 (next Cron tick, 2 min later): Remaining 2 Priority-3 jobs MUST drain together immediately!
  await runCron(env);
  globalThis.fetch = origFetch;
  assert.equal(calls, 3, 'Once soft probe confirmed 35% (<65%), remaining Priority-3 jobs MUST unlock immediately on next tick!');

  return { singleProbeVerified: true, headerRefreshedTo35: true, remainingUnlockedNextTick: true };
});

// SCENARIO 26: Fail-Closed Webhook Signature + Valid/Tampered HMAC-SHA256
await runTest('26. Webhook Signature Hardening (Fail-Closed Missing Secret + Valid/Invalid HMAC)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const row = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const main = JSON.parse(row.v);
  main.settings.requireWebhookSignature = true;
  main.settings.appSecret = '';
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(main), new Date().toISOString()).run();

  // 1) Missing secret in live mode with requireWebhookSignature=true -> MUST FAIL CLOSED (403)
  const rFailClosed = await runRequest(env, makeCommentWebhook('111', 'reel_1', 'sig_fc_1', 'attacker'));
  assert.equal(rFailClosed.status, 403, 'Live webhook with missing appSecret MUST fail closed with 403!');

  // 2) Set secret -> tampered signature MUST fail 403
  main.settings.appSecret = 'super_secret_meta_key_2026';
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(main), new Date().toISOString()).run();
  const bodyStr = JSON.stringify({ object: 'instagram', entry: [{ id: '111', changes: [{ field: 'comments', value: { id: 'sig_ok_1', text: 'لينك', from: { username: 'legit_user' }, media: { id: 'reel_1' } } }] }] });
  const rBadSig = await runRequest(env, new Request('https://replyflow.test/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' },
    body: bodyStr
  }));
  assert.equal(rBadSig.status, 403, 'Tampered HMAC signature MUST be rejected with 403!');

  // 3) Compute real HMAC-SHA256 -> MUST pass 200 and deliver!
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(main.settings.appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(bodyStr));
  const validSig = 'sha256=' + Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
  const rGoodSig = await runRequest(env, new Request('https://replyflow.test/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': validSig },
    body: bodyStr
  }));
  assert.equal(rGoodSig.status, 200, 'Valid HMAC-SHA256 MUST pass 200!');
  assert.ok(mock.state.privateRepliesByComment.has('sig_ok_1'), 'Signed webhook MUST deliver private reply!');
  return { failClosedVerified: true, badSigBlocked: true, validHmacDelivered: true };
});

// SCENARIO 27: Admin PIN Preservation, Secret Redaction, D1-Only Login Lockout & Logout Revocation
await runTest('27. Admin Auth & Secret Hardening (PIN Preserve + Reset Redact + D1 Lockout + Logout Revoke)', async () => {
  const { env, dbMock } = await seedEnv();
  // Remove STATE_KV to prove D1-only login never crashes!
  const d1OnlyEnv = { DB: dbMock, META_APP_SECRET: 'TOP_SECRET_ENV_META_KEY', SESSION_SECRET: 'SESSION_HMAC_KEY_99' };

  // Set PIN + secondary app secret + AI key
  const row = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const main = JSON.parse(row.v);
  main.settings.adminPin = '482910';
  main.settings.aiApiKey = 'sk-secret-ai-key-123';
  main.settings.metaApps = [{ key: 'gaming', label: 'Gaming', appId: '999', appSecret: 'SECONDARY_SECRET_999', verifyToken: 'vt_g' }];
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(main), new Date().toISOString()).run();

  // Unauthenticated /api/state MUST be blocked (401)
  const rUnauth = await runRequest(d1OnlyEnv, new Request('https://replyflow.test/api/state'));
  assert.equal(rUnauth.status, 401);

  // Wrong PIN 5 times -> 6th returns 429 (D1-only, no STATE_KV!)
  for (let i = 0; i < 5; i++) {
    const rBad = await runRequest(d1OnlyEnv, new Request('https://replyflow.test/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' },
      body: JSON.stringify({ pin: '000000' })
    }));
    assert.equal(rBad.status, 401);
  }
  const rLocked = await runRequest(d1OnlyEnv, new Request('https://replyflow.test/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' },
    body: JSON.stringify({ pin: '482910' })
  }));
  assert.equal(rLocked.status, 429, '6th login attempt from locked IP MUST return 429!');

  // Legitimate login from fresh IP -> gets cookie
  const rOk = await runRequest(d1OnlyEnv, new Request('https://replyflow.test/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '5.6.7.8' },
    body: JSON.stringify({ pin: '482910' })
  }));
  assert.equal(rOk.status, 200);
  const setCookie = rOk.headers.get('set-cookie') || '';
  const authCookie = setCookie.split(';')[0];
  assert.ok(authCookie.startsWith('rf_auth='), 'Login MUST set rf_auth cookie!');

  // PUT /api/settings with empty adminPin: "" MUST NOT wipe existing PIN & MUST redact all secrets!
  const rPut = await runRequest(d1OnlyEnv, new Request('https://replyflow.test/api/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie: authCookie },
    body: JSON.stringify({ adminPin: '', maxDmsPerHour: 650 })
  }));
  assert.equal(rPut.status, 200);
  const putTxt = await rPut.text();
  assert.ok(!putTxt.includes('SECONDARY_SECRET_999'), 'PUT /api/settings MUST NOT leak secondary metaApps secret!');
  assert.ok(!putTxt.includes('sk-secret-ai-key-123'), 'PUT /api/settings MUST NOT leak aiApiKey!');
  assert.ok(!putTxt.includes('482910'), 'PUT /api/settings MUST NOT leak adminPin!');
  const rStillLocked = await runRequest(d1OnlyEnv, new Request('https://replyflow.test/api/state'));
  assert.equal(rStillLocked.status, 401, 'Sending adminPin: "" MUST NEVER unlock admin panel!');

  // Logout MUST revoke old cookie via sessionVersion bump!
  await runRequest(d1OnlyEnv, new Request('https://replyflow.test/api/auth/logout', { method: 'POST', headers: { cookie: authCookie } }));
  const rRevoked = await runRequest(d1OnlyEnv, new Request('https://replyflow.test/api/state', { headers: { cookie: authCookie } }));
  assert.equal(rRevoked.status, 401, 'Stolen cookie MUST be invalid immediately after logout!');

  // Re-login and test POST /api/reset NEVER leaks env.META_APP_SECRET!
  const rOk2 = await runRequest(d1OnlyEnv, new Request('https://replyflow.test/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '5.6.7.8' },
    body: JSON.stringify({ pin: '482910' })
  }));
  const authCookie2 = (rOk2.headers.get('set-cookie') || '').split(';')[0];
  const rReset = await runRequest(d1OnlyEnv, new Request('https://replyflow.test/api/reset', {
    method: 'POST', headers: { cookie: authCookie2 }
  }));
  assert.equal(rReset.status, 200);
  const resetTxt = await rReset.text();
  assert.ok(!resetTxt.includes('TOP_SECRET_ENV_META_KEY'), 'POST /api/reset MUST NEVER leak env.META_APP_SECRET!');
  return { pinPreserved: true, d1LockoutVerified: true, logoutRevoked: true, resetRedacted: true };
});

// SCENARIO 28: XSS / Open Redirect / OAuth CSRF / CSV Formula Injection Guards
await runTest('28. Security Guards (LinkHub XSS + Redirect + OAuth CSRF + CSV Formula)', async () => {
  const { env, dbMock } = await seedEnv();

  // 1) Link Hub rejects javascript: URL
  const rBadHub = await runRequest(env, new Request('https://replyflow.test/api/link-hub', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ slug: 'xss', title: 'Test', links: [{ label: 'Click', url: 'javascript:alert(1)' }] })
  }));
  assert.equal(rBadHub.status, 400, 'Link Hub MUST reject javascript: URLs!');

  // 2) Valid Link Hub renders with CSP header
  const rGoodHub = await runRequest(env, new Request('https://replyflow.test/api/link-hub', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ slug: 'safe', title: 'My Links', links: [{ label: 'Site', url: 'https://example.com/ok' }] })
  }));
  assert.equal(rGoodHub.status, 200);
  const rHubPage = await runRequest(env, new Request('https://replyflow.test/hub/safe'));
  assert.equal(rHubPage.status, 200);
  assert.ok((rHubPage.headers.get('content-security-policy') || '').includes("default-src 'none'"), '/hub/:slug MUST emit strict CSP!');

  // 3) Short Link rejects javascript: stored via tampered state
  const row = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const main = JSON.parse(row.v);
  main.shortLinks = { bad1: { url: 'javascript:alert(1)', clicks: 0 } };
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(main), new Date().toISOString()).run();
  const rBadRedir = await runRequest(env, new Request('https://replyflow.test/r/bad1'));
  assert.equal(rBadRedir.status, 404, '/r/:code MUST block non-http(s) redirects!');

  // 4) OAuth callback without matching CSRF nonce cookie -> redirected to error
  const rCsrf = await runRequest(env, new Request('https://replyflow.test/auth/meta/callback?code=evil_code&state=instagram|primary|fake_nonce'));
  assert.equal(rCsrf.status, 302);
  assert.ok((rCsrf.headers.get('location') || '').includes('CSRF'), 'OAuth callback without matching nonce cookie MUST fail CSRF check!');

  // 5) CSV export neutralizes spreadsheet formula injection
  await dbMock.prepare(
    `INSERT INTO contacts_tbl (id, username, name, platform, account_id, tags_json, whatsapp, email, notes, interactions, is_follower, starred, last_comment, last_seen, created_at)
     VALUES ('c_evil', 'evil_user', 'Evil', 'instagram', 'acc_a', '[]', '+201000', '', '=CMD|calc', 1, 0, 0, '=HYPERLINK("http://evil")', '2026-12-26T00:00:00Z', '2026-12-26T00:00:00Z')`
  ).run();
  const rCsv = await runRequest(env, new Request('https://replyflow.test/api/contacts/export.csv'));
  const csvTxt = await rCsv.text();
  assert.ok(csvTxt.includes(`"'=CMD|calc"`), 'CSV export MUST prefix formula cells starting with =');
  assert.ok(csvTxt.includes(`"'@evil_user"`), 'CSV export MUST prefix @ cells');
  return { xssBlocked: true, redirectGuarded: true, oauthCsrfBlocked: true, csvNeutralized: true };
});

// SCENARIO 29: Smart Arabic Normalization, matchMode Enforcement & Synthetic Attachment Isolation
await runTest('29. Smart Arabic Matcher (Tatweel + Digits + Elongation + matchMode + No Synthetic Match)', async (mock) => {
  const { env, dbMock } = await seedEnv();
  const row = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const main = JSON.parse(row.v);
  // Configure auto_a with matchMode='exact', keyword='لينك', empty keyword '', and a keyword '1'
  main.automations[0].triggerType = 'keywords';
  main.automations[0].matchMode = 'exact';
  main.automations[0].keywords = ['لينك', '', '1'];
  main.automations[0].flow.nodes[0].data.triggerType = 'keywords';
  main.automations[0].flow.nodes[0].data.matchMode = 'exact';
  main.automations[0].flow.nodes[0].data.keywords = ['لينك', '', '1'];
  // Add a DM keyword automation for 'صوره' to verify synthetic '📷 صورة' does NOT trigger it!
  main.automations.push({
    id: 'auto_dm_kw', accountId: 'acc_a', name: 'DM Photo Keyword', active: true,
    channel: 'dm_keyword', triggerType: 'keywords', matchMode: 'contains', keywords: ['صوره'],
    dmFlow: { enabled: true, message: 'وصلتك الصورة', buttons: [] },
    flow: {
      nodes: [
        { id: 't_dm', type: 'trigger', data: { channel: 'dm_keyword', accountId: 'acc_a', triggerType: 'keywords', matchMode: 'contains', keywords: ['صوره'] } },
        { id: 'd_dm', type: 'dm_message', data: { message: 'وصلتك الصورة', buttons: [] } }
      ],
      edges: [{ id: 'e_dm', from: 't_dm', fromPort: 'out', to: 'd_dm' }]
    }
  });
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(main), new Date().toISOString()).run();

  // 1) Tatweel + punctuation: "ليـنـك!" MUST match exact 'لينك'
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'ar_tatweel', 'u1', 'ليـنـك!'));
  // 2) Elongation: "لييييينك" MUST match exact 'لينك'
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'ar_elong', 'u2', 'لييييينك'));
  // 3) Arabic-Indic digit '١' MUST match exact '1'
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'ar_digit', 'u3', '١'));
  // 4) Non-exact sentence "عايز لينك الفيلم" MUST NOT match matchMode='exact' (and empty keyword '' MUST NOT match!)
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'ar_noexact', 'u4', 'عايز لينك الفيلم'));
  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'ar_random', 'u5', 'مرحبا'));

  assert.ok(mock.state.privateRepliesByComment.has('ar_tatweel'), 'Tatweel + punctuation MUST match!');
  assert.ok(mock.state.privateRepliesByComment.has('ar_elong'), 'Elongation folding MUST match!');
  assert.ok(mock.state.privateRepliesByComment.has('ar_digit'), 'Arabic-Indic digit MUST match!');
  assert.ok(!mock.state.privateRepliesByComment.has('ar_noexact'), 'matchMode=exact MUST reject partial sentence!');
  assert.ok(!mock.state.privateRepliesByComment.has('ar_random'), 'Empty keyword "" MUST NOT match random comment!');

  // 5) Image-only DM (no text) MUST NOT trigger keyword 'صوره' via synthetic '📷 صورة' label!
  const imgDmReq = new Request('https://replyflow.test/webhook', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      object: 'instagram',
      entry: [{ id: '111', messaging: [{ sender: { id: 'sender_img_only' }, message: { mid: 'mid_img_1', attachments: [{ type: 'image', payload: { url: 'https://example.com/x.jpg' } }] } }] }]
    })
  });
  const callsBefore = mock.state.calls.length;
  await runRequest(env, imgDmReq);
  assert.equal(mock.state.calls.length, callsBefore, 'Image attachment with no text MUST NOT trigger keyword "صوره"!');
  return { tatweelMatched: true, elongationMatched: true, arabicDigitMatched: true, exactEnforced: true, syntheticAttachmentIgnored: true };
});

// SCENARIO 30: Diagnostics, Analytics Rollup, DLQ Retry & Single-Automation Export/Import
await runTest('30. Diagnostics + Analytics + DLQ Retry + Single-Automation Export/Import APIs', async () => {
  const { env, dbMock } = await seedEnv();
  // Seed a failed DLQ job & some logs
  const now = Date.now();
  await dbMock.prepare(
    `INSERT INTO delivery_queue (id, comment_id, account_id, automation_id, automation_name, post_id, username, comment_text, comment_created_at, public_reply_text, dm_payload_json, status, priority, public_reply_done, dm_done, retries, next_run_at, lease_until, lease_owner, last_error, created_at, updated_at)
     VALUES ('q_dlq_1', 'cmt_dlq_1', 'acc_a', 'auto_a', 'Movies Reel Auto', 'reel_1', 'fan_x', 'لينك', ?, 'رد', NULL, 'failed', 2, 0, 0, 5, ?, 0, '', 'Meta #500', ?, ?)`
  ).bind(now, now, now, now).run();
  await dbMock.prepare(
    `INSERT INTO activity_logs (id, timestamp, source, account_id, username, post_id, comment_text, automation_name, public_reply_sent, status, meta_code, priority)
     VALUES ('lg_an_1', ?, 'meta_webhook', 'acc_a', 'fan_x', 'reel_1', 'لينك', 'Movies Reel Auto', 'رد', 'success', '', 2)`
  ).bind(new Date().toISOString()).run();

  // 1) /health is minimal (no internal counts exposed publicly)
  const hRes = await runRequest(env, new Request('https://replyflow.test/health'));
  const hData = await hRes.json();
  assert.equal(hData.ok, true);
  assert.equal(hData.counts, undefined, 'Public /health MUST NOT leak internal counts!');

  // 2) /api/diagnostics returns full authenticated telemetry + dlqCount=1
  const dRes = await runRequest(env, new Request('https://replyflow.test/api/diagnostics'));
  const dData = await dRes.json();
  assert.equal(dData.counts.dlqCount, 1);

  // 3) /api/analytics returns real D1 totals
  const aRes = await runRequest(env, new Request('https://replyflow.test/api/analytics?days=7'));
  const aData = await aRes.json();
  assert.equal(aData.totals.success, 1);

  // 4) DLQ list -> retry -> moves back to pending
  const dlqList = await (await runRequest(env, new Request('https://replyflow.test/api/queue/failed'))).json();
  assert.equal(dlqList.items.length, 1);
  const retryRes = await runRequest(env, new Request('https://replyflow.test/api/queue/q_dlq_1/retry', { method: 'POST' }));
  assert.equal(retryRes.status, 200);
  const qRow = await dbMock.prepare("SELECT status, retries FROM delivery_queue WHERE id = 'q_dlq_1'").first();
  assert.equal(qRow.status, 'pending');
  assert.equal(qRow.retries, 0);

  // 5) Export single automation -> Import as clean paused copy
  const expRes = await runRequest(env, new Request('https://replyflow.test/api/automations/auto_a/export'));
  assert.equal(expRes.status, 200);
  const tpl = await expRes.json();
  assert.equal(tpl.schemaVersion, 1);
  const impRes = await runRequest(env, new Request('https://replyflow.test/api/automations/import', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(tpl)
  }));
  assert.equal(impRes.status, 201);
  const imp = await impRes.json();
  assert.equal(imp.active, false, 'Imported template MUST start paused until user attaches a Reel!');
  return { minimalHealth: true, dlqRetried: true, analyticsVerified: true, templateRoundtrip: true };
});

// SCENARIO 31: BUC Multi-Bucket Worst-Pct Parsing + Poison-Pill Queue JSON Resilience
await runTest('31. Rate-Limiter BUC Multi-Bucket Fix + Poison-Pill Queue JSON Resilience', async () => {
  // 1) BUC header where Bucket A is 98% (regain 0) and Bucket B is 10% (regain 1) -> MUST report maxPct=98 AND regain=1!
  const headers = new Headers({
    'x-business-use-case-usage': JSON.stringify({
      '111': [
        { type: 'instagram', call_count: 98, total_cputime: 40, total_time: 50, estimated_time_to_regain_access: 0 },
        { type: 'pages', call_count: 10, total_cputime: 5, total_time: 8, estimated_time_to_regain_access: 1 }
      ]
    })
  });
  const parsed = parseMetaUsageHeaders(headers);
  assert.equal(parsed.maxPct, 98, 'Low-pct bucket with regain=1 MUST NOT overwrite 98% bucket!');
  assert.equal(parsed.bucUsage.maxPct, 98);
  assert.equal(parsed.estimatedRegainMin, 1, 'Regain time MUST still capture max regain across buckets!');

  // 2) Poison-pill malformed dm_payload_json in delivery_queue MUST NOT crash Cron!
  const { env, dbMock } = await seedEnv();
  const now = Date.now() - 5000;
  await dbMock.prepare(
    `INSERT INTO delivery_queue (id, comment_id, account_id, automation_id, automation_name, post_id, username, comment_text, comment_created_at, public_reply_text, dm_payload_json, status, priority, public_reply_done, dm_done, retries, next_run_at, lease_until, lease_owner, last_error, created_at, updated_at)
     VALUES ('q_poison', 'cmt_poison', 'acc_a', 'auto_a', 'Movies', 'reel_1', 'u_poison', 'hi', ?, 'رد عام', '{BROKEN_JSON', 'pending', 2, 0, 0, 0, ?, 0, '', '', ?, ?)`
  ).bind(now, now, now, now).run();
  await runCron(env); // MUST NOT THROW!
  return { bucMaxPctPreserved: parsed.maxPct, bucRegainPreserved: parsed.estimatedRegainMin, poisonPillSurvived: true };
});

// SCENARIO 32: uiLang Persistence + startsAt Schedule Window + Malformed JSON 400 Boundary
await runTest('32. Settings uiLang Persistence + startsAt Campaign Schedule + Malformed JSON 400', async (mock) => {
  const { env, dbMock } = await seedEnv();

  // 1) PUT /api/settings persists uiLang ('en' and 'ar')
  const rLang = await runRequest(env, new Request('https://replyflow.test/api/settings', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uiLang: 'en' })
  }));
  assert.equal(rLang.status, 200);
  const langData = await rLang.json();
  assert.equal(langData.uiLang, 'en', 'uiLang MUST persist via PUT /api/settings!');

  // 2) Malformed JSON on API route returns clean 400 (never uncaught 500!)
  const rBadJson = await runRequest(env, new Request('https://replyflow.test/api/posts', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: '{broken_json'
  }));
  assert.equal(rBadJson.status, 400, 'Malformed JSON MUST return 400 Bad Request!');

  // 3) Future startsAt blocks premature campaign trigger; past startsAt allows it!
  const row = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const main = JSON.parse(row.v);
  main.automations[0].startsAt = new Date(Date.now() + 3600000).toISOString();
  main.automations[0].flow.nodes[0].data.startsAt = main.automations[0].startsAt;
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(main), new Date().toISOString()).run();

  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'sched_future_1', 'early_bird', 'لينك'));
  assert.ok(!mock.state.privateRepliesByComment.has('sched_future_1'), 'Future startsAt MUST block premature comment trigger!');

  main.automations[0].startsAt = new Date(Date.now() - 60000).toISOString();
  main.automations[0].flow.nodes[0].data.startsAt = main.automations[0].startsAt;
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(main), new Date().toISOString()).run();

  await runRequest(env, makeCommentWebhook('111', 'reel_1', 'sched_active_1', 'on_time', 'لينك'));
  assert.ok(mock.state.privateRepliesByComment.has('sched_active_1'), 'Active startsAt MUST allow comment trigger!');
  return { uiLangPersisted: true, malformedJson400: true, startsAtEnforced: true };
});

// SCENARIO 33: CSPRNG Session Secret + 429 Retry-After + OAuth Nonce Clearing + Security Headers
await runTest('33. CSPRNG Session Secret + 429 Retry-After + OAuth Nonce Clearing + Security Headers', async () => {
  const { env, dbMock } = await seedEnv();
  // Set PIN without env.SESSION_SECRET / env.META_APP_SECRET -> MUST auto-generate CSPRNG sessionSecret in D1!
  const row = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const main = JSON.parse(row.v);
  main.settings.adminPin = '739152';
  await dbMock.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('main', ?, ?)").bind(JSON.stringify(main), new Date().toISOString()).run();

  const rLogin = await runRequest(env, new Request('https://replyflow.test/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '9.9.9.9' },
    body: JSON.stringify({ pin: '739152' })
  }));
  assert.equal(rLogin.status, 200);
  const authCookie = (rLogin.headers.get('set-cookie') || '').split(';')[0];
  const rowAfter = await dbMock.prepare("SELECT v FROM rf_store WHERE k = 'main'").first();
  const mainAfter = JSON.parse(rowAfter.v);
  assert.ok(mainAfter.settings.sessionSecret && mainAfter.settings.sessionSecret.length === 64, 'CSPRNG 64-hex sessionSecret MUST be auto-persisted!');
  // Verify sanitized state AND /api/backup NEVER leak sessionSecret
  const stRes = await runRequest(env, new Request('https://replyflow.test/api/state', { headers: { cookie: authCookie } }));
  const stTxt = await stRes.text();
  assert.ok(!stTxt.includes(mainAfter.settings.sessionSecret), 'sessionSecret MUST NEVER leak in /api/state!');
  const bakRes = await runRequest(env, new Request('https://replyflow.test/api/backup', { headers: { cookie: authCookie } }));
  const bakTxt = await bakRes.text();
  assert.ok(!bakTxt.includes(mainAfter.settings.sessionSecret), 'sessionSecret MUST NEVER leak in /api/backup!');

  // Fresh install first-time PIN setup via PUT /api/settings MUST persist sessionSecret BEFORE returning cookie!
  const freshEnv = await seedEnv();
  const rSetPin = await runRequest(freshEnv.env, new Request('https://replyflow.test/api/settings', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ adminPin: '654321' })
  }));
  assert.equal(rSetPin.status, 200);
  const setPinCookie = (rSetPin.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(setPinCookie.startsWith('rf_auth='), 'Setting PIN MUST issue rf_auth cookie!');
  const rNextState = await runRequest(freshEnv.env, new Request('https://replyflow.test/api/state', {
    headers: { cookie: setPinCookie }
  }));
  assert.equal(rNextState.status, 200, 'Immediate next /api/state with cookie from first-time PUT /api/settings MUST succeed (no 401 lockout)!');

  // Lockout returns Retry-After header
  for (let i = 0; i < 5; i++) {
    await runRequest(env, new Request('https://replyflow.test/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '8.8.8.8' },
      body: JSON.stringify({ pin: 'wrong' })
    }));
  }
  const r429 = await runRequest(env, new Request('https://replyflow.test/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '8.8.8.8' },
    body: JSON.stringify({ pin: '739152' })
  }));
  assert.equal(r429.status, 429);
  assert.ok(Number(r429.headers.get('retry-after')) > 0, '429 lockout MUST include Retry-After header!');

  // OAuth callback clears rf_oauth_nonce cookie even on error exit (missing code)
  const rCb = await runRequest(env, new Request('https://replyflow.test/auth/meta/callback?state=instagram|primary|abc123', {
    headers: { cookie: `${authCookie}; rf_oauth_nonce=abc123` }
  }));
  assert.equal(rCb.status, 302);
  assert.ok((rCb.headers.get('set-cookie') || '').includes('rf_oauth_nonce=;'), 'OAuth callback MUST clear rf_oauth_nonce cookie on exit!');

  // Security headers on /privacy & /data-deletion
  const rPriv = await runRequest(env, new Request('https://replyflow.test/privacy'));
  assert.equal(rPriv.headers.get('x-frame-options'), 'DENY');
  assert.equal(rPriv.headers.get('x-content-type-options'), 'nosniff');
  return { csprngSecretPersisted: true, retryAfterHeader: true, oauthNonceCleared: true, securityHeadersOk: true };
});

console.log('\n🎉 ALL 33 ISOLATED STRESS, SECURITY, AUTH, ARABIC-MATCHER, DLQ, ANALYTICS & RESILIENCE TESTS PASSED!');
