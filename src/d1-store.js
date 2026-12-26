/**
 * ReplyFlow — Relational D1 Storage, Crash-Safe Queue, Dedup, Cache & Metrics
 * Designed strictly for Cloudflare Free Plan:
 *   - Workers Free: 100k req/day, 10ms CPU, 50 external subrequests/invocation
 *   - D1 Free: 5M row reads/day, 100k row writes/day, 50 queries/invocation, 2MB/row, 500MB/DB
 *   - KV Free: 1k writes/day (not used for hot paths when D1 is bound)
 */

export const CF_FREE_LIMITS = {
  workerRequestsPerDay: 100000,
  workerCpuMs: 10,
  workerSubrequestsPerInvocation: 50,
  safeSubrequestsPerInvocation: 36,
  d1QueriesPerInvocation: 50,
  safeD1QueriesPerInvocation: 38,
  d1RowReadsPerDay: 5000000,
  d1RowWritesPerDay: 100000,
  d1MaxRowBytes: 2000000,
  d1MaxDbBytes: 500 * 1024 * 1024,
  kvReadsPerDay: 100000,
  kvWritesPerDay: 1000
};

export const RETENTION_POLICY = {
  dedupDays: 30,
  apiEventsHours: 24,
  completedQueueDays: 7,
  logsDays: 0, // 0 = NEVER auto-delete user activity logs (permanent until manually cleared)
  maxLogRows: 0, // 0 = unlimited activity logs
  maxMessagesPerThread: 500,
  profileCacheTtlMs: 0, // 0 = unlimited by time; evicted oldest-first ONLY when D1 approaches capacity!
  profileCacheStorageTriggerRatio: 0.75, // Trigger oldest-first username cache trim at 75% of 500 MB (~375 MB)
  profileCacheEvictBatch: 5000, // Trim oldest 5,000 cached usernames per hourly pass when above trigger
  pendingFollowupHours: 24
};

// Instagram DM message IDs (mid) share the exact same 40+ character base64 prefix!
// Hashing the full meta_id prevents primary-key collisions on INSERT OR IGNORE.
async function makeMetaMsgId(metaId) {
  const raw = String(metaId || '');
  if (!raw) return `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  const hex = [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  return `msg_${hex.slice(0, 24)}`;
}

export function createInvocationBudget(overrides = {}) {
  return {
    subrequests: 0,
    maxSubrequests: overrides.maxSubrequests ?? CF_FREE_LIMITS.safeSubrequestsPerInvocation,
    d1Queries: 0,
    maxD1Queries: overrides.maxD1Queries ?? CF_FREE_LIMITS.safeD1QueriesPerInvocation,
    d1Reads: 0,
    d1Writes: 0,
    kvOps: 0,
    metaCalls: 0,
    metaPrivateReplies: 0,
    metaCommentReplies: 0,
    metaProfileCalls: 0,
    metaErrors: 0,
    metaRateLimits: 0,
    canFetch(need = 1) {
      return (this.subrequests + need) <= this.maxSubrequests;
    },
    canQuery(need = 1) {
      return (this.d1Queries + need) <= this.maxD1Queries;
    },
    useFetch(n = 1) {
      this.subrequests += n;
    },
    useQuery(reads = 1, writes = 0, stmts = 1) {
      this.d1Queries += stmts;
      this.d1Reads += reads;
      this.d1Writes += writes;
    }
  };
}

const _schemaReadyDbs = new WeakSet();

export async function ensureRelationalSchema(env, budget = null) {
  if (!env?.DB) return false;
  if (_schemaReadyDbs.has(env.DB)) return true;

  const ddl = [
    `CREATE TABLE IF NOT EXISTS rf_store (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS event_dedup (
      event_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'comment',
      account_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_event_dedup_created ON event_dedup(created_at)`,
    `CREATE TABLE IF NOT EXISTS delivery_queue (
      id TEXT PRIMARY KEY,
      comment_id TEXT UNIQUE,
      account_id TEXT NOT NULL,
      automation_id TEXT NOT NULL,
      automation_name TEXT NOT NULL DEFAULT '',
      post_id TEXT NOT NULL DEFAULT '',
      username TEXT NOT NULL DEFAULT '',
      comment_text TEXT NOT NULL DEFAULT '',
      comment_created_at INTEGER NOT NULL,
      public_reply_text TEXT,
      dm_payload_json TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      priority INTEGER NOT NULL DEFAULT 1,
      public_reply_done INTEGER NOT NULL DEFAULT 0,
      dm_done INTEGER NOT NULL DEFAULT 0,
      retries INTEGER NOT NULL DEFAULT 0,
      next_run_at INTEGER NOT NULL,
      lease_until INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_queue_due ON delivery_queue(status, next_run_at)`,
    `CREATE INDEX IF NOT EXISTS idx_queue_acc ON delivery_queue(account_id, status)`,
    `CREATE TABLE IF NOT EXISTS rate_limit_state (
      scope TEXT PRIMARY KEY,
      call_count_pct REAL NOT NULL DEFAULT 0,
      cpu_pct REAL NOT NULL DEFAULT 0,
      total_time_pct REAL NOT NULL DEFAULT 0,
      estimated_regain_min INTEGER NOT NULL DEFAULT 0,
      blocked_until INTEGER NOT NULL DEFAULT 0,
      block_reason TEXT NOT NULL DEFAULT '',
      backoff_level INTEGER NOT NULL DEFAULT 0,
      last_header_json TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS api_call_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT '',
      endpoint TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'other',
      status_code INTEGER NOT NULL DEFAULT 200,
      ok INTEGER NOT NULL DEFAULT 1,
      ts INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_api_events_ts ON api_call_events(ts)`,
    `CREATE INDEX IF NOT EXISTS idx_api_events_acc_ts ON api_call_events(account_id, ts)`,
    `CREATE TABLE IF NOT EXISTS meta_user_cache (
      cache_key TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      is_follower INTEGER,
      follower_checked_at INTEGER NOT NULL DEFAULT 0,
      last_user_interaction_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_user_cache_updated ON meta_user_cache(updated_at)`,
    `CREATE TABLE IF NOT EXISTS inbox_threads (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT 'instagram',
      sender_id TEXT NOT NULL DEFAULT '',
      username TEXT NOT NULL,
      is_follower INTEGER,
      paused_bot INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      unread INTEGER NOT NULL DEFAULT 0,
      last_user_interaction_at INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_threads_updated ON inbox_threads(updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_threads_acc_user ON inbox_threads(account_id, username)`,
    `CREATE TABLE IF NOT EXISTS inbox_messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      sender TEXT NOT NULL,
      text TEXT NOT NULL,
      meta_id TEXT,
      live_sent INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_msgs_thread_at ON inbox_messages(thread_id, created_at ASC)`,
    `CREATE TABLE IF NOT EXISTS contacts_tbl (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT 'instagram',
      account_id TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      whatsapp TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      interactions INTEGER NOT NULL DEFAULT 1,
      is_follower INTEGER,
      starred INTEGER NOT NULL DEFAULT 0,
      last_comment TEXT NOT NULL DEFAULT '',
      last_seen TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_contacts_seen ON contacts_tbl(last_seen DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_contacts_user ON contacts_tbl(username)`,
    `CREATE TABLE IF NOT EXISTS activity_logs (
      id TEXT PRIMARY KEY,
      timestamp TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'meta_webhook',
      account_id TEXT NOT NULL DEFAULT '',
      username TEXT NOT NULL DEFAULT '',
      post_id TEXT NOT NULL DEFAULT '',
      comment_text TEXT NOT NULL DEFAULT '',
      automation_name TEXT NOT NULL DEFAULT '',
      public_reply_sent TEXT NOT NULL DEFAULT '-',
      status TEXT NOT NULL DEFAULT 'success',
      meta_code TEXT NOT NULL DEFAULT '',
      priority INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_logs_ts ON activity_logs(timestamp DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_logs_status_acc_user ON activity_logs(status, account_id, username)`,
    `CREATE TABLE IF NOT EXISTS auth_rate_limits (
      ip TEXT PRIMARY KEY,
      fails INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS pending_followups (
      cache_key TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      automation_id TEXT NOT NULL,
      messages_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS cf_daily_metrics (
      date TEXT PRIMARY KEY,
      worker_requests INTEGER NOT NULL DEFAULT 0,
      webhook_requests INTEGER NOT NULL DEFAULT 0,
      cron_runs INTEGER NOT NULL DEFAULT 0,
      d1_reads INTEGER NOT NULL DEFAULT 0,
      d1_writes INTEGER NOT NULL DEFAULT 0,
      kv_ops INTEGER NOT NULL DEFAULT 0,
      meta_calls INTEGER NOT NULL DEFAULT 0,
      meta_private_replies INTEGER NOT NULL DEFAULT 0,
      meta_comment_replies INTEGER NOT NULL DEFAULT 0,
      meta_profile_calls INTEGER NOT NULL DEFAULT 0,
      meta_errors INTEGER NOT NULL DEFAULT 0,
      meta_rate_limits INTEGER NOT NULL DEFAULT 0
    )`
  ];

  await env.DB.batch(ddl.map(sql => env.DB.prepare(sql)));
  // Safe idempotent migration for live D1 databases created before priority column existed
  try {
    await env.DB.prepare(`ALTER TABLE delivery_queue ADD COLUMN priority INTEGER NOT NULL DEFAULT 1`).run();
  } catch {}
  try {
    await env.DB.prepare(`ALTER TABLE activity_logs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0`).run();
  } catch {}
  try {
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_queue_priority ON delivery_queue(status, priority, next_run_at)`).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_queue_user_post ON delivery_queue(account_id, post_id, username)`).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_logs_status_acc_user ON activity_logs(status, account_id, username)`).run();
  } catch {}
  if (budget) budget.useQuery(0, 0, 1);
  _schemaReadyDbs.add(env.DB);
  return true;
}

/**
 * One-time safe migration from legacy rf_store JSON shards -> relational D1 tables.
 * Preserves legacy shards untouched in rf_store as cold backup; never drops existing data!
 */
export async function migrateLegacyToRelational(env, legacyDb, budget = null) {
  if (!env?.DB) return false;
  await ensureRelationalSchema(env, budget);

  const flag = await env.DB.prepare("SELECT v FROM rf_store WHERE k = 'schema_v2_migrated'").first();
  if (budget) budget.useQuery(1, 0, 1);
  if (flag?.v === '1') return false;

  const stmts = [];
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  // 1. Migrate Contacts
  for (const c of legacyDb.contacts || []) {
    if (!c?.id) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO contacts_tbl
          (id, username, name, platform, account_id, tags_json, whatsapp, email, notes, interactions, is_follower, starred, last_comment, last_seen, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        String(c.id),
        String(c.username || 'user'),
        String(c.name || c.username || 'user'),
        c.platform === 'facebook' ? 'facebook' : 'instagram',
        String(c.accountId || ''),
        JSON.stringify(Array.isArray(c.tags) ? [...new Set(c.tags.filter(Boolean))] : []),
        String(c.whatsapp || ''),
        String(c.email || ''),
        String(c.notes || ''),
        Number(c.interactions || 1),
        c.isFollower === true ? 1 : (c.isFollower === false ? 0 : null),
        c.starred ? 1 : 0,
        String(c.lastComment || ''),
        String(c.lastSeen || nowIso),
        String(c.createdAt || c.lastSeen || nowIso)
      )
    );
  }

  // 2. Migrate Inbox Threads & Messages
  for (const t of legacyDb.inbox || []) {
    if (!t?.id) continue;
    const msgs = Array.isArray(t.messages) ? t.messages : [];
    const lastUserMsg = [...msgs].reverse().find(m => m.from === 'user');
    const lastUserTs = lastUserMsg?.at ? (Date.parse(lastUserMsg.at) || 0) : 0;
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO inbox_threads
          (id, account_id, platform, sender_id, username, is_follower, paused_bot, pinned, unread, last_user_interaction_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        String(t.id),
        String(t.accountId || ''),
        t.platform === 'facebook' ? 'facebook' : 'instagram',
        String(t.senderId || ''),
        String(t.username || 'user'),
        t.isFollower === true ? 1 : (t.isFollower === false ? 0 : null),
        t.pausedBot ? 1 : 0,
        t.pinned ? 1 : 0,
        t.unread ? 1 : 0,
        lastUserTs,
        String(t.updatedAt || nowIso)
      )
    );
    for (let idx = 0; idx < msgs.length; idx++) {
      const m = msgs[idx];
      const msgId = m.metaId ? await makeMetaMsgId(m.metaId) : `msg_${t.id}_${idx}`;
      stmts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO inbox_messages (id, thread_id, sender, text, meta_id, live_sent, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          msgId,
          String(t.id),
          String(m.from || 'user'),
          String(m.text || ''),
          m.metaId ? String(m.metaId) : null,
          m.liveSent ? 1 : 0,
          String(m.at || t.updatedAt || nowIso)
        )
      );
    }
  }

  // 3. Migrate Activity Logs
  for (const l of legacyDb.logs || []) {
    if (!l?.id) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO activity_logs
          (id, timestamp, source, account_id, username, post_id, comment_text, automation_name, public_reply_sent, status, meta_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        String(l.id),
        String(l.timestamp || nowIso),
        String(l.source || 'meta_webhook'),
        String(l.accountId || ''),
        String(l.username || ''),
        String(l.postId || ''),
        String(l.commentText || ''),
        String(l.automationName || ''),
        String(l.publicReplySent || '-'),
        String(l.status || 'success'),
        String(l.metaCode || '')
      )
    );
  }

  // 4. Migrate Dedup IDs
  for (const eid of legacyDb.processedCommentIds || []) {
    if (!eid) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO event_dedup (event_key, kind, account_id, created_at) VALUES (?, 'legacy', '', ?)`
      ).bind(String(eid), now)
    );
  }

  // 5. Migrate Pending Queue Items
  for (const q of legacyDb.queue || []) {
    if (!q?.id) continue;
    const cTs = q.createdAt ? (Date.parse(q.createdAt) || now) : now;
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO delivery_queue
          (id, comment_id, account_id, automation_id, automation_name, post_id, username, comment_text, comment_created_at, public_reply_text, dm_payload_json, status, retries, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
      ).bind(
        String(q.id),
        q.commentId ? String(q.commentId) : String(q.id),
        String(q.accountId || ''),
        String(q.automationId || ''),
        String(q.automationName || ''),
        String(q.postId || ''),
        String(q.username || ''),
        String(q.commentText || ''),
        cTs,
        q.publicReplyText || null,
        q.dmPayload ? JSON.stringify(q.dmPayload) : null,
        Number(q.retries || 0),
        now,
        cTs,
        now
      )
    );
  }

  // Execute in chunks of 30 statements to stay well below D1 per-batch limits
  const chunkSize = 30;
  for (let i = 0; i < stmts.length; i += chunkSize) {
    await env.DB.batch(stmts.slice(i, i + chunkSize));
  }

  await env.DB.prepare(
    "INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('schema_v2_migrated', '1', ?)"
  ).bind(nowIso).run();
  if (budget) budget.useQuery(0, stmts.length + 1, Math.ceil(stmts.length / chunkSize) + 1);
  return true;
}

/**
 * Atomic Event Deduplication (Eliminates Webhook Duplicate Races!)
 * Returns true ONLY if this event_key has never been processed before.
 */
export async function claimEventDedup(env, eventKey, kind = 'comment', accountId = '', budget = null) {
  if (!eventKey) return false;
  if (!env?.DB) return true;
  await ensureRelationalSchema(env, budget);
  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO event_dedup (event_key, kind, account_id, created_at) VALUES (?, ?, ?, ?)`
  ).bind(String(eventKey), String(kind), String(accountId || ''), Date.now()).run();
  if (budget) budget.useQuery(0, res?.meta?.changes ? 1 : 0, 1);
  return Number(res?.meta?.changes || 0) > 0;
}

/**
 * Per-User Per-Story Cooldown (prevents rapid duplicate DMs when someone replies multiple times to the SAME story!).
 * NEVER used on comments (repeat comments remain unrestricted).
 */
export async function claimStoryCooldown(env, accountId, storyId, senderId, cooldownMs = 10 * 60 * 1000, budget = null) {
  if (!env?.DB || !accountId || !senderId) return true;
  await ensureRelationalSchema(env, budget);
  const now = Date.now();
  const key = `story_cool:${String(accountId)}:${String(storyId || 'all')}:${String(senderId)}`;
  const existing = await env.DB.prepare(`SELECT created_at FROM event_dedup WHERE event_key = ?`).bind(key).first();
  if (budget) budget.useQuery(1, 0, 1);
  if (existing && (now - Number(existing.created_at || 0)) < cooldownMs) {
    return false;
  }
  await env.DB.prepare(
    `INSERT OR REPLACE INTO event_dedup (event_key, kind, account_id, created_at) VALUES (?, 'story_cooldown', ?, ?)`
  ).bind(key, String(accountId), now).run();
  if (budget) budget.useQuery(0, 1, 1);
  return true;
}

/**
 * Interactive Button Tap Spam Protection (START, CHECK_FOLLOW, Quick Replies):
 * - Prevents rapid/duplicate button taps from burning Meta API quota (0 Meta calls on blocked repeats!).
 * - Never affects Web URL Link buttons (those open the user's browser with 0 Meta calls anyway).
 */
export async function claimButtonTapGuard(env, { accountId, keySuffix, senderId, cooldownMs = 24 * 3600 * 1000 }, budget = null) {
  if (!env?.DB || !accountId || !senderId || !keySuffix) return true;
  await ensureRelationalSchema(env, budget);
  const now = Date.now();
  const key = `btn_guard:${String(accountId)}:${String(keySuffix)}:${String(senderId)}`;
  const existing = await env.DB.prepare(`SELECT created_at FROM event_dedup WHERE event_key = ?`).bind(key).first();
  if (budget) budget.useQuery(1, 0, 1);
  if (existing && (cooldownMs <= 0 || (now - Number(existing.created_at || 0)) < cooldownMs)) {
    return false;
  }
  await env.DB.prepare(
    `INSERT OR REPLACE INTO event_dedup (event_key, kind, account_id, created_at) VALUES (?, 'btn_guard', ?, ?)`
  ).bind(key, String(accountId), now).run();
  if (budget) budget.useQuery(0, 1, 1);
  return true;
}

export async function isButtonFlowCompleted(env, { accountId, keySuffix, senderId }, budget = null) {
  if (!env?.DB || !accountId || !senderId || !keySuffix) return false;
  await ensureRelationalSchema(env, budget);
  const key = `btn_done:${String(accountId)}:${String(keySuffix)}:${String(senderId)}`;
  const row = await env.DB.prepare(`SELECT 1 AS hit FROM event_dedup WHERE event_key = ?`).bind(key).first();
  if (budget) budget.useQuery(1, 0, 1);
  return !!row;
}

export async function markButtonFlowCompleted(env, { accountId, keySuffix, senderId }, budget = null) {
  if (!env?.DB || !accountId || !senderId || !keySuffix) return;
  await ensureRelationalSchema(env, budget);
  const key = `btn_done:${String(accountId)}:${String(keySuffix)}:${String(senderId)}`;
  await env.DB.prepare(
    `INSERT OR REPLACE INTO event_dedup (event_key, kind, account_id, created_at) VALUES (?, 'btn_done', ?, ?)`
  ).bind(key, String(accountId), Date.now()).run();
  if (budget) budget.useQuery(0, 1, 1);
}

/**
 * Count how many failed CHECK_FOLLOW attempts this user made on this automation in the last 24h.
 * Uses a tight PRIMARY KEY B-tree range scan (<= 5 rows) so non-followers spamming "عملت فولو"
 * cannot drain Meta API quota indefinitely.
 */
export async function getFailedFollowAttemptCount(env, { accountId, automationId, senderId, windowMs = 24 * 3600 * 1000 }, budget = null) {
  if (!env?.DB || !accountId || !automationId || !senderId) return 0;
  await ensureRelationalSchema(env, budget);
  const prefix = `follow_fail:${String(accountId)}:${String(automationId)}:${String(senderId)}:`;
  const cutoff = Date.now() - Math.max(60000, Number(windowMs || 24 * 3600 * 1000));
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM event_dedup
     WHERE event_key >= ? AND event_key < ? AND created_at > ?`
  ).bind(prefix, `${prefix}~`, cutoff).first();
  if (budget) budget.useQuery(Math.max(1, Number(row?.cnt || 0)), 0, 1);
  return Number(row?.cnt || 0);
}

export async function recordFailedFollowAttempt(env, { accountId, automationId, senderId }, budget = null) {
  if (!env?.DB || !accountId || !automationId || !senderId) return;
  await ensureRelationalSchema(env, budget);
  const now = Date.now();
  const key = `follow_fail:${String(accountId)}:${String(automationId)}:${String(senderId)}:${now}_${Math.floor(Math.random() * 1000)}`;
  await env.DB.prepare(
    `INSERT OR IGNORE INTO event_dedup (event_key, kind, account_id, created_at) VALUES (?, 'follow_fail', ?, ?)`
  ).bind(key, String(accountId), now).run();
  if (budget) budget.useQuery(0, 1, 1);
}

/**
 * Account Token Auth Alert Store (Meta Error #190 / #102)
 * Stored in a single lightweight rf_store row ('token_alerts') so healthy webhooks do ZERO reads/writes!
 */
export async function getTokenAlerts(env, budget = null) {
  if (!env?.DB) return {};
  await ensureRelationalSchema(env, budget);
  const row = await env.DB.prepare(`SELECT v FROM rf_store WHERE k = 'token_alerts'`).first();
  if (budget) budget.useQuery(1, 0, 1);
  if (!row?.v) return {};
  try {
    const parsed = JSON.parse(row.v);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch {
    return {};
  }
}

export async function recordTokenAlert(env, accountId, { handle = '', code = 190, message = '' } = {}, budget = null) {
  if (!env?.DB || !accountId) return { shouldNotify: false, alert: null };
  await ensureRelationalSchema(env, budget);
  const now = Date.now();
  const all = await getTokenAlerts(env, budget);
  const prev = all[accountId] || null;
  const shouldNotify = !prev || (now - Number(prev.lastNotifiedAt || 0)) >= 6 * 3600 * 1000;
  const alert = {
    accountId: String(accountId),
    handle: String(handle || prev?.handle || accountId),
    code: Number(code || 190),
    message: String(message || 'انتهت صلاحية ربط الحساب أو تم إلغاؤها من Meta').slice(0, 220),
    at: new Date(now).toISOString(),
    lastNotifiedAt: shouldNotify ? now : Number(prev?.lastNotifiedAt || now)
  };
  all[accountId] = alert;
  await env.DB.prepare(
    `INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('token_alerts', ?, ?)`
  ).bind(JSON.stringify(all), new Date(now).toISOString()).run();
  if (budget) budget.useQuery(0, 1, 1);
  return { shouldNotify, alert };
}

export async function clearTokenAlert(env, accountId, budget = null) {
  if (!env?.DB || !accountId) return false;
  await ensureRelationalSchema(env, budget);
  const all = await getTokenAlerts(env, budget);
  if (!all[accountId]) return false;
  delete all[accountId];
  await env.DB.prepare(
    `INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('token_alerts', ?, ?)`
  ).bind(JSON.stringify(all), new Date().toISOString()).run();
  if (budget) budget.useQuery(0, 1, 1);
  return true;
}

/**
 * Prevent duplicate queued Priority-1 button jobs when a user impatiently re-taps "عملت فولو"
 * multiple times (even 15s+ apart) while their first tap is still waiting in delivery_queue during a 95%+ surge!
 */
export async function hasPendingDeferredPostback(env, { accountId, automationId, senderId }, budget = null) {
  if (!env?.DB || !accountId || !automationId || !senderId) return false;
  await ensureRelationalSchema(env, budget);
  const row = await env.DB.prepare(
    `SELECT 1 AS hit FROM delivery_queue
     WHERE account_id = ? AND automation_id = ? AND status IN ('pending', 'processing')
       AND dm_payload_json LIKE ? AND dm_payload_json LIKE '%"deferredPostback":true%'
     LIMIT 1`
  ).bind(String(accountId), String(automationId), `%"recipientId":"${String(senderId)}"%`).first();
  if (budget) budget.useQuery(1, 0, 1);
  return !!row;
}

/**
 * Count how many comments this user already triggered on this post (zero-write indexed lookup on delivery_queue!).
 * - count === 0 -> 1st comment (Priority 2, immediate!)
 * - count 1..3 -> Repeat comment (Priority 4, queued LAST until calm <50%!)
 * - count >= 4 -> Spam safety cap exceeded (1st + 3 repeats = 4 total replies/post -> ignored cleanly with 0 Meta calls & 0 queue writes!)
 */
export async function getUserPostCommentStatus(env, accountId, postId, userKey, maxTotalPerUserPost = 4, budget = null) {
  if (!env?.DB || !accountId || !userKey) return { count: 0, isFirst: true, exceedsCap: false };
  await ensureRelationalSchema(env, budget);
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM delivery_queue
     WHERE account_id = ? AND post_id = ? AND lower(username) = lower(?)`
  ).bind(String(accountId), String(postId || 'all'), String(userKey).trim()).first();
  if (budget) budget.useQuery(1, 0, 1);
  const count = Number(row?.cnt || 0);
  return { count, isFirst: count === 0, exceedsCap: count >= maxTotalPerUserPost };
}

export async function claimUserPostFirstComment(env, accountId, postId, userKey, budget = null) {
  const st = await getUserPostCommentStatus(env, accountId, postId, userKey, 4, budget);
  return st.isFirst;
}

export async function hasHigherPriorityPendingJobs(env, accountId = '', budget = null) {
  if (!env?.DB) return false;
  const row = accountId
    ? await env.DB.prepare(
        `SELECT 1 AS hit FROM delivery_queue WHERE status IN ('pending', 'processing') AND priority < 4 AND account_id = ? LIMIT 1`
      ).bind(String(accountId)).first()
    : await env.DB.prepare(
        `SELECT 1 AS hit FROM delivery_queue WHERE status IN ('pending', 'processing') AND priority < 4 LIMIT 1`
      ).first();
  if (budget) budget.useQuery(1, 0, 1);
  return !!row;
}

export async function hasDueDeliveryJobs(env, budget = null) {
  if (!env?.DB) return false;
  await ensureRelationalSchema(env, budget);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT 1 AS due FROM delivery_queue
     WHERE (status = 'pending' AND next_run_at <= ?)
        OR (status = 'processing' AND lease_until < ?)
     LIMIT 1`
  ).bind(now, now).first();
  if (budget) budget.useQuery(1, 0, 1);
  return !!row;
}

/**
 * Atomic Crash-Safe Delivery Queue Helpers
 */
export async function enqueueDeliveryJob(env, job, budget = null) {
  if (!env?.DB) return { inserted: false };
  await ensureRelationalSchema(env, budget);
  const now = Date.now();
  const commentCreatedAt = job.commentCreatedAt || now;
  const nextRunAt = job.nextRunAt || now;
  const status = job.status || 'pending';
  const priority = Math.min(4, Math.max(1, Number(job.priority || 2)));
  const leaseUntil = status === 'processing' ? Number(job.leaseUntil || (now + 90000)) : 0;
  const leaseOwner = status === 'processing' ? String(job.leaseOwner || 'webhook') : '';
  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO delivery_queue
      (id, comment_id, account_id, automation_id, automation_name, post_id, username, comment_text, comment_created_at, public_reply_text, dm_payload_json, status, priority, public_reply_done, dm_done, retries, next_run_at, lease_until, lease_owner, last_error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`
  ).bind(
    String(job.id),
    String(job.commentId || job.id),
    String(job.accountId || ''),
    String(job.automationId || ''),
    String(job.automationName || ''),
    String(job.postId || ''),
    String(job.username || ''),
    String(job.commentText || ''),
    commentCreatedAt,
    job.publicReplyText || null,
    job.dmPayload ? JSON.stringify(job.dmPayload) : null,
    status,
    priority,
    job.publicReplyDone ? 1 : 0,
    job.dmDone ? 1 : 0,
    Number(job.retries || 0),
    nextRunAt,
    leaseUntil,
    leaseOwner,
    now,
    now
  ).run();
  if (budget) budget.useQuery(0, 1, 1);
  return { inserted: Number(res?.meta?.changes || 0) > 0 };
}

export async function claimDeliveryJobById(env, id, leaseOwner, leaseMs = 90000, budget = null) {
  if (!env?.DB) return false;
  const now = Date.now();
  const res = await env.DB.prepare(
    `UPDATE delivery_queue
     SET status = 'processing', lease_owner = ?, lease_until = ?, updated_at = ?
     WHERE id = ? AND (status = 'pending' OR (status = 'processing' AND lease_until < ?))`
  ).bind(leaseOwner, now + leaseMs, now, id, now).run();
  if (budget) budget.useQuery(1, 1, 1);
  return Number(res?.meta?.changes || 0) > 0;
}

export async function claimNextDueJobs(env, { limit = 10, leaseOwner = 'cron', leaseMs = 90000, blockedAccountIds = [], maxPriorityByAccount = {} }, budget = null) {
  if (!env?.DB) return [];
  await ensureRelationalSchema(env, budget);
  const now = Date.now();
  const fetchLimit = Math.min(40, limit * 3);

  // Filter blocked accounts & ineligible priorities DIRECTLY in SQL (prevents head-of-line blocking & wasted Cron reschedules!)
  const whereParts = [`((status = 'pending' AND next_run_at <= ?) OR (status = 'processing' AND lease_until < ?))`];
  const binds = [now, now];

  const cleanBlocked = (blockedAccountIds || []).filter(Boolean);
  if (cleanBlocked.length) {
    whereParts.push(`account_id NOT IN (${cleanBlocked.map(() => '?').join(', ')})`);
    binds.push(...cleanBlocked);
  }
  for (const [accId, maxP] of Object.entries(maxPriorityByAccount || {})) {
    const p = Number(maxP);
    if (accId && p >= 1 && p < 4 && !cleanBlocked.includes(accId)) {
      whereParts.push(`NOT (account_id = ? AND priority > ?)`);
      binds.push(String(accId), p);
    }
  }
  binds.push(fetchLimit);

  const res = await env.DB.prepare(
    `SELECT * FROM delivery_queue
     WHERE ${whereParts.join(' AND ')}
     ORDER BY priority ASC, comment_created_at ASC, created_at ASC
     LIMIT ?`
  ).bind(...binds).all();
  if (budget) budget.useQuery(res?.results?.length || 1, 0, 1);

  const candidates = [];
  for (const row of res?.results || []) {
    if (candidates.length >= limit) break;
    // Reserve ~7 D1 statements per claimed job (strictly stays below CF Free 50-statement cap!)
    if (budget && !budget.canQuery(7 * (candidates.length + 1) + 4)) break;
    candidates.push(row);
  }
  if (!candidates.length) return [];

  // Single-statement atomic lease claim for ALL candidates (counts as 1 D1 query instead of N!)
  const leaseUntil = now + leaseMs;
  const placeholders = candidates.map(() => '?').join(', ');
  const claimRes = await env.DB.prepare(
    `UPDATE delivery_queue
     SET status = 'processing', lease_owner = ?, lease_until = ?, updated_at = ?
     WHERE id IN (${placeholders}) AND (status = 'pending' OR (status = 'processing' AND lease_until < ?))`
  ).bind(leaseOwner, leaseUntil, now, ...candidates.map(r => r.id), now).run();
  const claimedCount = Number(claimRes?.meta?.changes || 0);
  if (budget) budget.useQuery(candidates.length, claimedCount, 1);
  if (claimedCount <= 0) return [];

  // Race-safety guard: if another concurrent Worker/manual drain claimed a subset of these IDs in the exact same millisecond,
  // verify ownership strictly so ZERO duplicate deliveries can ever occur!
  let ownedCandidates = candidates;
  if (claimedCount < candidates.length) {
    const ownedRes = await env.DB.prepare(
      `SELECT id FROM delivery_queue WHERE id IN (${placeholders}) AND lease_owner = ?`
    ).bind(...candidates.map(r => r.id), leaseOwner).all();
    const ownedIds = new Set((ownedRes?.results || []).map(r => r.id));
    ownedCandidates = candidates.filter(r => ownedIds.has(r.id));
    if (budget) budget.useQuery(candidates.length, 0, 1);
  }

  return ownedCandidates.map(row => {
    let parsedDm = null;
    if (row.dm_payload_json) {
      try { parsedDm = JSON.parse(row.dm_payload_json); }
      catch { parsedDm = null; }
    }
    return {
      id: row.id,
      commentId: row.comment_id,
      accountId: row.account_id,
      automationId: row.automation_id,
      automationName: row.automation_name,
      postId: row.post_id,
      username: row.username,
      commentText: row.comment_text,
      commentCreatedAt: Number(row.comment_created_at || now),
      publicReplyText: row.public_reply_text || null,
      dmPayload: parsedDm,
      priority: Number(row.priority || 1),
      publicReplyDone: !!row.public_reply_done,
      dmDone: !!row.dm_done,
      retries: Number(row.retries || 0),
      createdAt: Number(row.created_at || now)
    };
  });
}

export async function completeDeliveryJobWithLog(env, id, { publicReplyDone = true, dmDone = true, status = 'done', lastError = '' } = {}, log = null, budget = null) {
  if (!env?.DB) return;
  const now = Date.now();
  const stmts = [
    env.DB.prepare(
      `UPDATE delivery_queue
       SET status = ?, public_reply_done = ?, dm_done = ?, lease_until = 0, lease_owner = '', last_error = ?, updated_at = ?
       WHERE id = ?`
    ).bind(status, publicReplyDone ? 1 : 0, dmDone ? 1 : 0, String(lastError || '').slice(0, 300), now, id)
  ];
  if (log) {
    // Clean up any earlier temporary 'queued' placeholder log for this completed job so Logs never show stale queued counts!
    if (log.status && log.status !== 'queued' && log.username && log.commentText) {
      stmts.push(
        env.DB.prepare(
          `DELETE FROM activity_logs
           WHERE status = 'queued' AND account_id = ? AND username = ? AND comment_text = ?`
        ).bind(String(log.accountId || ''), String(log.username || ''), String(log.commentText || '').slice(0, 300))
      );
    }
    stmts.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO activity_logs
          (id, timestamp, source, account_id, username, post_id, comment_text, automation_name, public_reply_sent, status, meta_code, priority)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        String(log.id || `log_${crypto.randomUUID().slice(0, 8)}`),
        String(log.timestamp || new Date().toISOString()),
        String(log.source || 'meta_webhook'),
        String(log.accountId || ''),
        String(log.username || 'user'),
        String(log.postId || ''),
        String(log.commentText || '').slice(0, 300),
        String(log.automationName || ''),
        String(log.publicReplySent || '').slice(0, 300),
        String(log.status || 'success'),
        String(log.metaCode || ''),
        Number(log.priority || 0)
      )
    );
  }
  await env.DB.batch(stmts);
  if (budget) budget.useQuery(0, stmts.length, stmts.length);
}

export async function checkpointDeliveryJob(env, id, { publicReplyDone, dmDone, lastError }, budget = null) {
  if (!env?.DB) return;
  const sets = ['updated_at = ?'];
  const vals = [Date.now()];
  if (typeof publicReplyDone === 'boolean') { sets.push('public_reply_done = ?'); vals.push(publicReplyDone ? 1 : 0); }
  if (typeof dmDone === 'boolean') { sets.push('dm_done = ?'); vals.push(dmDone ? 1 : 0); }
  if (typeof lastError === 'string') { sets.push('last_error = ?'); vals.push(lastError.slice(0, 300)); }
  vals.push(id);
  await env.DB.prepare(`UPDATE delivery_queue SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
  if (budget) budget.useQuery(0, 1, 1);
}

export async function completeDeliveryJob(env, id, { publicReplyDone = true, dmDone = true, status = 'done', lastError = '' } = {}, budget = null) {
  if (!env?.DB) return;
  await env.DB.prepare(
    `UPDATE delivery_queue
     SET status = ?, public_reply_done = ?, dm_done = ?, lease_until = 0, lease_owner = '', last_error = ?, updated_at = ?
     WHERE id = ?`
  ).bind(status, publicReplyDone ? 1 : 0, dmDone ? 1 : 0, String(lastError || '').slice(0, 300), Date.now(), id).run();
  if (budget) budget.useQuery(0, 1, 1);
}

export async function rescheduleDeliveryJob(env, id, { nextRunAt, retries, lastError = '', publicReplyDone, dmDone, priority }, budget = null) {
  if (!env?.DB) return;
  const sets = ["status = 'pending'", 'next_run_at = ?', 'retries = ?', 'lease_until = 0', "lease_owner = ''", 'last_error = ?', 'updated_at = ?'];
  const vals = [nextRunAt, retries, String(lastError || '').slice(0, 300), Date.now()];
  if (typeof publicReplyDone === 'boolean') { sets.push('public_reply_done = ?'); vals.push(publicReplyDone ? 1 : 0); }
  if (typeof dmDone === 'boolean') { sets.push('dm_done = ?'); vals.push(dmDone ? 1 : 0); }
  if (typeof priority === 'number' && priority >= 1 && priority <= 4) { sets.push('priority = ?'); vals.push(priority); }
  vals.push(id);
  await env.DB.prepare(`UPDATE delivery_queue SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
  if (budget) budget.useQuery(0, 1, 1);
}

export async function getQueueSummary(env, budget = null) {
  if (!env?.DB) return { pending: 0, processing: 0, failed: 0, expired: 0, done24h: 0, byAccount: {} };
  await ensureRelationalSchema(env, budget);
  const now = Date.now();
  const dayAgo = now - 24 * 3600 * 1000;
  const [byStatus, byAcc] = await env.DB.batch([
    env.DB.prepare(
      `SELECT status, COUNT(*) AS cnt, MIN(next_run_at) AS next_at
       FROM delivery_queue
       WHERE status IN ('pending', 'processing', 'failed', 'expired') OR (status = 'done' AND updated_at > ?)
       GROUP BY status`
    ).bind(dayAgo),
    env.DB.prepare(
      `SELECT account_id, COUNT(*) AS cnt
       FROM delivery_queue
       WHERE status IN ('pending', 'processing')
       GROUP BY account_id`
    )
  ]);
  if (budget) budget.useQuery(10, 0, 2);

  const out = { pending: 0, processing: 0, failed: 0, expired: 0, done24h: 0, nextRunAt: 0, byAccount: {} };
  for (const r of byStatus?.results || []) {
    if (r.status === 'pending') { out.pending = Number(r.cnt || 0); out.nextRunAt = Number(r.next_at || 0); }
    else if (r.status === 'processing') out.processing = Number(r.cnt || 0);
    else if (r.status === 'failed') out.failed = Number(r.cnt || 0);
    else if (r.status === 'expired') out.expired = Number(r.cnt || 0);
    else if (r.status === 'done') out.done24h = Number(r.cnt || 0);
  }
  for (const r of byAcc?.results || []) {
    out.byAccount[r.account_id] = Number(r.cnt || 0);
  }
  return out;
}

/**
 * Meta User Profile Cache (Unlimited by time; evicted oldest-first ONLY if D1 approaches capacity; NEVER used stale for follow_gate!)
 */
export async function getCachedMetaUser(env, accountId, senderId, budget = null) {
  if (!env?.DB || !accountId || !senderId) return null;
  await ensureRelationalSchema(env, budget);
  const key = `${accountId}:${senderId}`;
  const row = await env.DB.prepare(`SELECT * FROM meta_user_cache WHERE cache_key = ?`).bind(key).first();
  if (budget) budget.useQuery(1, 0, 1);
  if (!row) return null;
  return {
    username: row.username || '',
    name: row.name || '',
    isFollower: row.is_follower === 1 ? true : (row.is_follower === 0 ? false : null),
    followerCheckedAt: Number(row.follower_checked_at || 0),
    lastUserInteractionAt: Number(row.last_user_interaction_at || 0),
    updatedAt: Number(row.updated_at || 0)
  };
}

export async function upsertCachedMetaUser(env, accountId, senderId, data = {}, budget = null) {
  if (!env?.DB || !accountId || !senderId) return;
  await ensureRelationalSchema(env, budget);
  const key = `${accountId}:${senderId}`;
  const now = Date.now();
  const isF = data.isFollower === true ? 1 : (data.isFollower === false ? 0 : null);
  const fChecked = typeof data.isFollower === 'boolean' ? now : 0;
  const lastInt = data.touchUserInteraction ? now : Number(data.lastUserInteractionAt || 0);
  const hasProfileFields = Boolean(data.username || data.name);
  const profileUpdatedAt = hasProfileFields ? now : 0;
  await env.DB.prepare(
    `INSERT INTO meta_user_cache
      (cache_key, account_id, sender_id, username, name, is_follower, follower_checked_at, last_user_interaction_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET
       username = CASE WHEN excluded.username != '' THEN excluded.username ELSE meta_user_cache.username END,
       name = CASE WHEN excluded.name != '' THEN excluded.name ELSE meta_user_cache.name END,
       is_follower = COALESCE(excluded.is_follower, meta_user_cache.is_follower),
       follower_checked_at = CASE WHEN excluded.follower_checked_at > 0 THEN excluded.follower_checked_at ELSE meta_user_cache.follower_checked_at END,
       last_user_interaction_at = MAX(meta_user_cache.last_user_interaction_at, excluded.last_user_interaction_at),
       updated_at = CASE WHEN excluded.updated_at > 0 THEN excluded.updated_at ELSE meta_user_cache.updated_at END`
  ).bind(key, String(accountId), String(senderId), String(data.username || ''), String(data.name || ''), isF, fChecked, lastInt, profileUpdatedAt).run();
  if (budget) budget.useQuery(0, 1, 1);
}

/**
 * Pending Chained Follow-Ups (Meta Policy: NEVER send 2nd DM directly after comment Private Reply;
 * store here and deliver ONLY once user replies or taps a button to open the 24h messaging window!)
 */
export async function savePendingFollowups(env, accountId, senderId, automationId, messages, budget = null) {
  if (!env?.DB || !accountId || !senderId || !messages?.length) return;
  await ensureRelationalSchema(env, budget);
  const key = `${accountId}:${senderId}`;
  await env.DB.prepare(
    `INSERT OR REPLACE INTO pending_followups (cache_key, account_id, sender_id, automation_id, messages_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(key, String(accountId), String(senderId), String(automationId || ''), JSON.stringify(messages), Date.now()).run();
  if (budget) budget.useQuery(0, 1, 1);
}

export async function popPendingFollowups(env, accountId, senderId, budget = null) {
  if (!env?.DB || !accountId || !senderId) return [];
  await ensureRelationalSchema(env, budget);
  const key = `${accountId}:${senderId}`;
  const row = await env.DB.prepare(`SELECT messages_json, created_at FROM pending_followups WHERE cache_key = ?`).bind(key).first();
  if (budget) budget.useQuery(1, 0, 1);
  if (!row) return [];
  await env.DB.prepare(`DELETE FROM pending_followups WHERE cache_key = ?`).bind(key).run();
  if (budget) budget.useQuery(0, 1, 1);
  const ageMs = Date.now() - Number(row.created_at || 0);
  if (ageMs > RETENTION_POLICY.pendingFollowupHours * 3600 * 1000) return [];
  try { return JSON.parse(row.messages_json || '[]'); } catch { return []; }
}

/**
 * Relational Activity Logs, Contacts & Inbox Operations
 */
export async function insertActivityLog(env, log, budget = null) {
  if (!env?.DB || !log) return;
  await ensureRelationalSchema(env, budget);
  await env.DB.prepare(
    `INSERT OR REPLACE INTO activity_logs
      (id, timestamp, source, account_id, username, post_id, comment_text, automation_name, public_reply_sent, status, meta_code, priority)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    String(log.id),
    String(log.timestamp || new Date().toISOString()),
    String(log.source || 'meta_webhook'),
    String(log.accountId || ''),
    String(log.username || ''),
    String(log.postId || ''),
    String(log.commentText || ''),
    String(log.automationName || ''),
    String(log.publicReplySent || '-'),
    String(log.status || 'success'),
    String(log.metaCode || ''),
    Number(log.priority || 0)
  ).run();
  if (budget) budget.useQuery(0, 1, 1);
}

export async function upsertContactRow(env, c, budget = null) {
  if (!env?.DB || !c?.username) return;
  await ensureRelationalSchema(env, budget);
  const nowIso = new Date().toISOString();
  const existing = await env.DB.prepare(
    `SELECT id, tags_json, interactions FROM contacts_tbl WHERE lower(username) = lower(?) LIMIT 1`
  ).bind(String(c.username)).first();
  if (budget) budget.useQuery(1, 0, 1);

  if (existing) {
    let tags = [];
    try { tags = JSON.parse(existing.tags_json || '[]'); } catch {}
    for (const t of c.tags || []) {
      if (t && !tags.includes(t)) tags.push(t);
    }
    const nextInteractions = Number(existing.interactions || 1) + Number(c.incInteractions || 0);
    await env.DB.prepare(
      `UPDATE contacts_tbl
       SET name = CASE WHEN ? != '' THEN ? ELSE name END,
           account_id = CASE WHEN ? != '' THEN ? ELSE account_id END,
           tags_json = ?,
           is_follower = COALESCE(?, is_follower),
           interactions = ?,
           last_comment = CASE WHEN ? != '' THEN ? ELSE last_comment END,
           last_seen = ?
       WHERE id = ?`
    ).bind(
      String(c.name || ''), String(c.name || ''),
      String(c.accountId || ''), String(c.accountId || ''),
      JSON.stringify(tags),
      c.isFollower === true ? 1 : (c.isFollower === false ? 0 : null),
      Math.max(1, nextInteractions),
      String(c.lastComment || ''), String(c.lastComment || ''),
      String(c.lastSeen || nowIso),
      existing.id
    ).run();
    if (budget) budget.useQuery(0, 1, 1);
  } else {
    await env.DB.prepare(
      `INSERT INTO contacts_tbl
        (id, username, name, platform, account_id, tags_json, whatsapp, email, notes, interactions, is_follower, starred, last_comment, last_seen, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      String(c.id || `cnt_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`),
      String(c.username),
      String(c.name || c.username),
      c.platform === 'facebook' ? 'facebook' : 'instagram',
      String(c.accountId || ''),
      JSON.stringify(Array.isArray(c.tags) ? [...new Set(c.tags.filter(Boolean))] : []),
      String(c.whatsapp || ''),
      String(c.email || ''),
      String(c.notes || ''),
      Number(c.interactions || 1),
      c.isFollower === true ? 1 : (c.isFollower === false ? 0 : null),
      c.starred ? 1 : 0,
      String(c.lastComment || ''),
      String(c.lastSeen || nowIso),
      nowIso
    ).run();
    if (budget) budget.useQuery(0, 1, 1);
  }
}

export async function recordInboxRelational(env, { username, accountId, platform = 'instagram', senderId = '', isFollower = null, from = 'user', text = '', metaId = null, liveSent = false, at = null }, budget = null) {
  if (!env?.DB || !text) return null;
  await ensureRelationalSchema(env, budget);
  const cleanUser = String(username || 'متابع').replace(/^@/, '').trim();
  const cleanSenderId = String(senderId || '').trim();
  const nowIso = at || new Date().toISOString();
  const nowMs = Date.parse(nowIso) || Date.now();
  const isUserSide = from === 'user';

  let thread = null;
  if (cleanSenderId) {
    thread = await env.DB.prepare(
      `SELECT * FROM inbox_threads WHERE sender_id = ? AND account_id = ? LIMIT 1`
    ).bind(cleanSenderId, String(accountId || '')).first();
    if (budget) budget.useQuery(1, 0, 1);
  }
  if (!thread) {
    thread = await env.DB.prepare(
      `SELECT * FROM inbox_threads WHERE lower(username) = lower(?) AND account_id = ? LIMIT 1`
    ).bind(cleanUser, String(accountId || '')).first();
    if (budget) budget.useQuery(1, 0, 1);
  }

  let threadId = thread?.id;
  if (!threadId) {
    threadId = `thr_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
    await env.DB.prepare(
      `INSERT INTO inbox_threads
        (id, account_id, platform, sender_id, username, is_follower, paused_bot, pinned, unread, last_user_interaction_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`
    ).bind(
      threadId,
      String(accountId || ''),
      platform === 'facebook' ? 'facebook' : 'instagram',
      cleanSenderId,
      cleanUser,
      isFollower === true ? 1 : (isFollower === false ? 0 : null),
      isUserSide ? 1 : 0,
      isUserSide ? nowMs : 0,
      nowIso
    ).run();
    if (budget) budget.useQuery(0, 1, 1);
  } else {
    const nextUserName = (cleanUser && !/^user_\d+$/i.test(cleanUser) && cleanUser !== 'متابع') ? cleanUser : thread.username;
    await env.DB.prepare(
      `UPDATE inbox_threads
       SET username = ?,
           sender_id = CASE WHEN ? != '' THEN ? ELSE sender_id END,
           is_follower = COALESCE(?, is_follower),
           unread = CASE WHEN ? = 1 THEN 1 ELSE unread END,
           last_user_interaction_at = CASE WHEN ? = 1 THEN MAX(last_user_interaction_at, ?) ELSE last_user_interaction_at END,
           updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
       WHERE id = ?`
    ).bind(
      nextUserName,
      cleanSenderId, cleanSenderId,
      isFollower === true ? 1 : (isFollower === false ? 0 : null),
      isUserSide ? 1 : 0,
      isUserSide ? 1 : 0, nowMs,
      nowIso, nowIso,
      threadId
    ).run();
    if (budget) budget.useQuery(0, 1, 1);
  }

  const msgId = metaId ? await makeMetaMsgId(metaId) : `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
  await env.DB.prepare(
    `INSERT OR IGNORE INTO inbox_messages (id, thread_id, sender, text, meta_id, live_sent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(msgId, threadId, String(from), String(text), metaId ? String(metaId) : null, liveSent ? 1 : 0, nowIso).run();
  if (budget) budget.useQuery(0, 1, 1);
  return threadId;
}

/**
 * Load relational collections cleanly for dashboard /api/state (fast bounded reads!).
 */
export async function loadRelationalCollections(env, { maxThreads = 150, maxMsgsTotal = 2500, maxContacts = 1000, maxLogs = 500, includeInbox = true, includeContacts = true } = {}, budget = null) {
  if (!env?.DB) return null;
  await ensureRelationalSchema(env, budget);

  const stmts = [];
  const keys = [];
  if (includeInbox) {
    stmts.push(
      env.DB.prepare(`SELECT * FROM inbox_threads ORDER BY pinned DESC, updated_at DESC LIMIT ?`).bind(maxThreads),
      env.DB.prepare(
        `SELECT m.* FROM inbox_messages m
         INNER JOIN (SELECT id FROM inbox_threads ORDER BY pinned DESC, updated_at DESC LIMIT ?) t ON t.id = m.thread_id
         ORDER BY m.created_at ASC LIMIT ?`
      ).bind(maxThreads, maxMsgsTotal)
    );
    keys.push('threads', 'msgs');
  }
  if (includeContacts) {
    stmts.push(env.DB.prepare(`SELECT * FROM contacts_tbl ORDER BY starred DESC, last_seen DESC LIMIT ?`).bind(maxContacts));
    keys.push('contacts');
  }
  stmts.push(
    env.DB.prepare(`SELECT * FROM activity_logs ORDER BY timestamp DESC LIMIT ?`).bind(maxLogs),
    env.DB.prepare(`SELECT id, comment_id, account_id, automation_id, automation_name, username, comment_text, priority, dm_done, public_reply_done, status, retries, next_run_at, last_error, created_at FROM delivery_queue WHERE status IN ('pending', 'processing') ORDER BY priority ASC, comment_created_at ASC, created_at ASC LIMIT 200`)
  );
  keys.push('logs', 'queue');

  const results = await env.DB.batch(stmts);
  const resMap = {};
  keys.forEach((k, i) => { resMap[k] = results[i]; });
  const estReads = (includeInbox ? 120 : 0) + (includeContacts ? 40 : 0) + 40;
  if (budget) budget.useQuery(estReads, 0, stmts.length);

  const threadsRes = resMap.threads;
  const msgsRes = resMap.msgs;
  const contactsRes = resMap.contacts;
  const logsRes = resMap.logs;
  const queueRes = resMap.queue;

  const msgsByThread = new Map();
  for (const m of msgsRes?.results || []) {
    let arr = msgsByThread.get(m.thread_id);
    if (!arr) { arr = []; msgsByThread.set(m.thread_id, arr); }
    arr.push({
      id: m.id,
      from: m.sender,
      text: m.text,
      at: m.created_at,
      metaId: m.meta_id || undefined,
      liveSent: !!m.live_sent
    });
  }

  const inbox = (threadsRes?.results || []).map(t => ({
    id: t.id,
    accountId: t.account_id,
    platform: t.platform,
    senderId: t.sender_id,
    username: t.username,
    isFollower: t.is_follower === 1 ? true : (t.is_follower === 0 ? false : null),
    pausedBot: !!t.paused_bot,
    pinned: !!t.pinned,
    unread: !!t.unread,
    lastUserInteractionAt: Number(t.last_user_interaction_at || 0),
    updatedAt: t.updated_at,
    messages: msgsByThread.get(t.id) || []
  }));

  const contacts = (contactsRes?.results || []).map(c => {
    let tags = [];
    try { tags = [...new Set(JSON.parse(c.tags_json || '[]').filter(Boolean))]; } catch {}
    return {
      id: c.id,
      username: c.username,
      name: c.name,
      platform: c.platform,
      accountId: c.account_id,
      tags,
      whatsapp: c.whatsapp,
      email: c.email,
      notes: c.notes,
      interactions: Number(c.interactions || 1),
      isFollower: c.is_follower === 1 ? true : (c.is_follower === 0 ? false : null),
      starred: !!c.starred,
      lastComment: c.last_comment,
      lastSeen: c.last_seen,
      createdAt: c.created_at
    };
  });

  const logs = (logsRes?.results || []).map(l => ({
    id: l.id,
    timestamp: l.timestamp,
    source: l.source,
    accountId: l.account_id,
    username: l.username,
    postId: l.post_id,
    commentText: l.comment_text,
    automationName: l.automation_name,
    publicReplySent: l.public_reply_sent,
    status: l.status,
    metaCode: l.meta_code || '',
    priority: Number(l.priority || 0)
  }));

  const queue = (queueRes?.results || []).map(q => ({
    id: q.id,
    commentId: q.comment_id,
    accountId: q.account_id,
    automationId: q.automation_id,
    automationName: q.automation_name,
    username: q.username,
    commentText: q.comment_text || '',
    priority: Number(q.priority || 2),
    dmDone: !!q.dm_done,
    publicReplyDone: !!q.public_reply_done,
    isDirectDm: String(q.comment_id || '').startsWith('dm:'),
    status: q.status,
    retries: Number(q.retries || 0),
    nextRunAt: Number(q.next_run_at || 0),
    lastError: q.last_error || '',
    createdAt: new Date(Number(q.created_at || Date.now())).toISOString()
  }));

  return { inbox, contacts, logs, queue };
}

/**
 * Daily Cloudflare & Meta Usage Counters (Atomic SQLite Upsert!)
 */
export async function recordDailyMetrics(env, delta = {}, budget = null) {
  if (!env?.DB) return;
  await ensureRelationalSchema(env, budget);
  const date = new Date().toISOString().slice(0, 10);
  const wReq = Number(delta.workerRequests || 0);
  const whReq = Number(delta.webhookRequests || 0);
  const crons = Number(delta.cronRuns || 0);
  const d1R = Number(delta.d1Reads || 0);
  const d1W = Number(delta.d1Writes || 0);
  const kv = Number(delta.kvOps || 0);
  const mCalls = Number(delta.metaCalls || 0);
  const mPriv = Number(delta.metaPrivateReplies || 0);
  const mCmt = Number(delta.metaCommentReplies || 0);
  const mProf = Number(delta.metaProfileCalls || 0);
  const mErr = Number(delta.metaErrors || 0);
  const mRl = Number(delta.metaRateLimits || 0);

  if (!(wReq || whReq || crons || d1R || d1W || kv || mCalls || mPriv || mCmt || mProf || mErr || mRl)) return;

  await env.DB.prepare(
    `INSERT INTO cf_daily_metrics
      (date, worker_requests, webhook_requests, cron_runs, d1_reads, d1_writes, kv_ops, meta_calls, meta_private_replies, meta_comment_replies, meta_profile_calls, meta_errors, meta_rate_limits)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(date) DO UPDATE SET
       worker_requests = worker_requests + excluded.worker_requests,
       webhook_requests = webhook_requests + excluded.webhook_requests,
       cron_runs = cron_runs + excluded.cron_runs,
       d1_reads = d1_reads + excluded.d1_reads,
       d1_writes = d1_writes + excluded.d1_writes,
       kv_ops = kv_ops + excluded.kv_ops,
       meta_calls = meta_calls + excluded.meta_calls,
       meta_private_replies = meta_private_replies + excluded.meta_private_replies,
       meta_comment_replies = meta_comment_replies + excluded.meta_comment_replies,
       meta_profile_calls = meta_profile_calls + excluded.meta_profile_calls,
       meta_errors = meta_errors + excluded.meta_errors,
       meta_rate_limits = meta_rate_limits + excluded.meta_rate_limits`
  ).bind(date, wReq, whReq, crons, d1R, d1W, kv, mCalls, mPriv, mCmt, mProf, mErr, mRl).run();
}

/**
 * Periodic Retention Cleanup (Runs at most once/hour via Cron — transparent & non-destructive!)
 * - NEVER auto-deletes user activity_logs, inbox, or contacts.
 * - Keeps meta_user_cache unlimited by time; trims ONLY the oldest cached usernames if estimated DB size crosses 75% of 500 MB.
 */
export async function runPeriodicRetention(env, budget = null, opts = {}) {
  if (!env?.DB) return { ran: false, cacheEvicted: 0 };
  if (budget && !budget.canQuery(10)) return { ran: false, cacheEvicted: 0 };
  await ensureRelationalSchema(env, budget);

  const now = Date.now();
  if (!opts.force) {
    const last = await env.DB.prepare("SELECT v FROM rf_store WHERE k = 'last_retention_at'").first();
    if (budget) budget.useQuery(1, 0, 1);
    if (last && (now - Number(last.v || 0)) < 3600 * 1000) return { ran: false, cacheEvicted: 0 };
  }

  const dedupCut = now - RETENTION_POLICY.dedupDays * 24 * 3600 * 1000;
  const apiCut = now - RETENTION_POLICY.apiEventsHours * 3600 * 1000;
  const qCut = now - RETENTION_POLICY.completedQueueDays * 24 * 3600 * 1000;
  const fuCut = now - RETENTION_POLICY.pendingFollowupHours * 3600 * 1000;

  // Prune ONLY internal technical housekeeping tables (NEVER activity_logs, inbox, contacts, or time-based user cache!)
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM event_dedup WHERE created_at < ?`).bind(dedupCut),
    env.DB.prepare(`DELETE FROM api_call_events WHERE ts < ?`).bind(apiCut),
    env.DB.prepare(`DELETE FROM delivery_queue WHERE status IN ('done', 'expired', 'failed') AND updated_at < ?`).bind(qCut),
    env.DB.prepare(`DELETE FROM pending_followups WHERE created_at < ?`).bind(fuCut),
    env.DB.prepare(`DELETE FROM auth_rate_limits WHERE expires_at < ?`).bind(now),
    env.DB.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('last_retention_at', ?, ?)").bind(String(now), new Date(now).toISOString())
  ]);
  if (budget) budget.useQuery(0, 5, 5);

  // Smart Storage Guard: if estimated DB size crosses 75% of 500 MB, trim ONLY oldest cached usernames (LRU)
  let cacheEvicted = 0;
  try {
    const [rStoreSz, rCounts] = await env.DB.batch([
      env.DB.prepare(`SELECT SUM(length(v)) AS total_bytes FROM rf_store`),
      env.DB.prepare(
        `SELECT
           (SELECT COUNT(*) FROM inbox_messages) AS msgs,
           (SELECT COUNT(*) FROM contacts_tbl) AS contacts,
           (SELECT COUNT(*) FROM activity_logs) AS logs,
           (SELECT COUNT(*) FROM event_dedup) AS dedup,
           (SELECT COUNT(*) FROM meta_user_cache) AS cache`
      )
    ]);
    if (budget) budget.useQuery(6, 0, 2);

    const storeBytes = Number(rStoreSz?.results?.[0]?.total_bytes || 0);
    const tc = rCounts?.results?.[0] || {};
    const cacheCount = Number(tc.cache || 0);
    const estimatedBytes = storeBytes
      + (Number(tc.msgs || 0) * 220)
      + (Number(tc.contacts || 0) * 280)
      + (Number(tc.logs || 0) * 260)
      + (Number(tc.dedup || 0) * 64)
      + (cacheCount * 130);
    const triggerBytes = Number(opts.triggerBytes ?? Math.floor(CF_FREE_LIMITS.d1MaxDbBytes * RETENTION_POLICY.profileCacheStorageTriggerRatio));
    const evictBatch = Math.max(1, Number(opts.evictBatch ?? RETENTION_POLICY.profileCacheEvictBatch));

    if (estimatedBytes >= triggerBytes && cacheCount > 0) {
      const delRes = await env.DB.prepare(
        `DELETE FROM meta_user_cache
         WHERE cache_key IN (
           SELECT cache_key FROM meta_user_cache
           ORDER BY MAX(updated_at, last_user_interaction_at) ASC
           LIMIT ?
         )`
      ).bind(evictBatch).run();
      cacheEvicted = Number(delRes?.meta?.changes || 0);
      if (budget) budget.useQuery(Math.min(cacheCount, evictBatch), cacheEvicted, 1);
    }
  } catch {}

  // One-time safe cleanup of legacy pre-v2 cold JSON shards in rf_store (data already safely in relational tables!)
  let legacyPurged = false;
  try {
    const flags = await env.DB.prepare(
      `SELECT k, v FROM rf_store WHERE k IN ('schema_v2_migrated', 'legacy_shards_purged')`
    ).all();
    const flagMap = new Map((flags?.results || []).map(r => [r.k, r.v]));
    if (flagMap.get('schema_v2_migrated') === '1' && flagMap.get('legacy_shards_purged') !== '1') {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM rf_store WHERE k IN ('inbox', 'contacts', 'logs', 'metaLogs', 'queue', 'processedIds')`),
        env.DB.prepare("INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES ('legacy_shards_purged', '1', ?)").bind(new Date(now).toISOString())
      ]);
      legacyPurged = true;
      if (budget) budget.useQuery(2, 2, 2);
    }
  } catch {}

  return { ran: true, cacheEvicted, legacyPurged };
}

/**
 * D1-backed Login Brute-Force Rate Limiting (Eliminates mandatory KV dependency & KV write exhaustion!)
 */
export async function checkAuthRateLimit(env, ip) {
  const key = String(ip || 'unknown').slice(0, 64);
  const now = Date.now();
  if (env?.DB) {
    await ensureRelationalSchema(env);
    const row = await env.DB.prepare(`SELECT fails, expires_at FROM auth_rate_limits WHERE ip = ?`).bind(key).first();
    if (!row || Number(row.expires_at || 0) <= now) return { fails: 0, blocked: false };
    return { fails: Number(row.fails || 0), blocked: Number(row.fails || 0) >= 5, retryAfterSec: Math.ceil((Number(row.expires_at) - now) / 1000) };
  }
  if (env?.STATE_KV) {
    const fails = Number((await env.STATE_KV.get(`rl_pin::${key}`)) || 0);
    return { fails, blocked: fails >= 5, retryAfterSec: 900 };
  }
  return { fails: 0, blocked: false };
}

export async function recordAuthFailure(env, ip, windowMs = 900000) {
  const key = String(ip || 'unknown').slice(0, 64);
  const now = Date.now();
  const nextExp = now + windowMs;
  if (env?.DB) {
    await ensureRelationalSchema(env);
    await env.DB.prepare(
      `INSERT INTO auth_rate_limits (ip, fails, expires_at) VALUES (?, 1, ?)
       ON CONFLICT(ip) DO UPDATE SET
         fails = CASE WHEN auth_rate_limits.expires_at > ? THEN auth_rate_limits.fails + 1 ELSE 1 END,
         expires_at = ?`
    ).bind(key, nextExp, now, nextExp).run();
    const row = await env.DB.prepare(`SELECT fails FROM auth_rate_limits WHERE ip = ?`).bind(key).first();
    return Number(row?.fails || 1);
  }
  if (env?.STATE_KV) {
    const prev = Number((await env.STATE_KV.get(`rl_pin::${key}`)) || 0);
    await env.STATE_KV.put(`rl_pin::${key}`, String(prev + 1), { expirationTtl: Math.ceil(windowMs / 1000) });
    return prev + 1;
  }
  return 1;
}

export async function clearAuthFailures(env, ip) {
  const key = String(ip || 'unknown').slice(0, 64);
  if (env?.DB) {
    await ensureRelationalSchema(env);
    await env.DB.prepare(`DELETE FROM auth_rate_limits WHERE ip = ?`).bind(key).run();
    return;
  }
  if (env?.STATE_KV) {
    await env.STATE_KV.delete(`rl_pin::${key}`);
  }
}

/**
 * Dead-Letter Queue (DLQ) Helpers — Inspect, retry, or dismiss failed/expired jobs cleanly
 */
export async function listFailedDeliveryJobs(env, limit = 50, budget = null) {
  if (!env?.DB) return [];
  await ensureRelationalSchema(env, budget);
  const lim = Math.min(200, Math.max(1, Number(limit || 50)));
  const res = await env.DB.prepare(
    `SELECT id, comment_id, account_id, automation_id, automation_name, post_id, username, comment_text, status, retries, last_error, priority, created_at, updated_at
     FROM delivery_queue
     WHERE status IN ('failed', 'expired')
     ORDER BY updated_at DESC
     LIMIT ?`
  ).bind(lim).all();
  const rows = res?.results || [];
  if (budget) budget.useQuery(rows.length, 0, 1);
  return rows.map(r => ({
    id: r.id,
    commentId: r.comment_id,
    accountId: r.account_id,
    automationId: r.automation_id,
    automationName: r.automation_name,
    postId: r.post_id,
    username: r.username,
    commentText: r.comment_text,
    status: r.status,
    retries: Number(r.retries || 0),
    lastError: r.last_error || '',
    priority: Number(r.priority || 1),
    createdAt: Number(r.created_at || 0),
    updatedAt: Number(r.updated_at || 0)
  }));
}

export async function retryFailedDeliveryJob(env, id, budget = null) {
  if (!env?.DB || !id) return false;
  await ensureRelationalSchema(env, budget);
  const now = Date.now();
  const res = await env.DB.prepare(
    `UPDATE delivery_queue
     SET status = 'pending', next_run_at = ?, retries = 0, lease_until = 0, lease_owner = '', last_error = '', updated_at = ?
     WHERE id = ? AND status IN ('failed', 'expired')`
  ).bind(now, now, String(id)).run();
  if (budget) budget.useQuery(1, Number(res?.meta?.changes || 0), 1);
  return Number(res?.meta?.changes || 0) > 0;
}

export async function clearFailedDeliveryJobs(env, budget = null) {
  if (!env?.DB) return 0;
  await ensureRelationalSchema(env, budget);
  const res = await env.DB.prepare(`DELETE FROM delivery_queue WHERE status IN ('failed', 'expired')`).run();
  const deleted = Number(res?.meta?.changes || 0);
  if (budget) budget.useQuery(0, deleted, 1);
  return deleted;
}

/**
 * Analytics Rollup from D1 Activity Logs & Daily Metrics (Powers real 7d/30d charts!)
 */
export async function getAnalyticsSummary(env, days = 14, budget = null) {
  if (!env?.DB) return { days: [], totals: { success: 0, error: 0, ignored: 0, queued: 0 }, byAutomation: [] };
  await ensureRelationalSchema(env, budget);
  const d = Math.min(90, Math.max(1, Number(days || 14)));
  const sinceIso = new Date(Date.now() - d * 24 * 3600 * 1000).toISOString();
  const [byDayRes, byAutoRes, dailyMetricsRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT substr(timestamp, 1, 10) AS day, status, COUNT(*) AS cnt
       FROM activity_logs
       WHERE timestamp >= ?
       GROUP BY day, status
       ORDER BY day ASC`
    ).bind(sinceIso),
    env.DB.prepare(
      `SELECT automation_name, status, COUNT(*) AS cnt
       FROM activity_logs
       WHERE timestamp >= ? AND automation_name != '' AND automation_name != 'لم يطابق أي أوتوميشن'
       GROUP BY automation_name, status
       ORDER BY cnt DESC
       LIMIT 100`
    ).bind(sinceIso),
    env.DB.prepare(
      `SELECT date, webhook_requests, meta_calls, meta_private_replies, meta_comment_replies, meta_errors, meta_rate_limits
       FROM cf_daily_metrics
       WHERE date >= ?
       ORDER BY date ASC`
    ).bind(sinceIso.slice(0, 10))
  ]);
  if (budget) budget.useQuery(10, 0, 3);

  const dayMap = new Map();
  const totals = { success: 0, error: 0, ignored: 0, queued: 0 };
  for (const r of byDayRes?.results || []) {
    const day = r.day || '';
    if (!dayMap.has(day)) dayMap.set(day, { date: day, success: 0, error: 0, ignored: 0, queued: 0 });
    const bucket = dayMap.get(day);
    const st = String(r.status || 'success');
    const c = Number(r.cnt || 0);
    if (st in bucket) bucket[st] += c;
    if (st in totals) totals[st] += c;
  }
  const autoMap = new Map();
  for (const r of byAutoRes?.results || []) {
    const name = r.automation_name;
    if (!autoMap.has(name)) autoMap.set(name, { name, success: 0, error: 0, total: 0 });
    const a = autoMap.get(name);
    const c = Number(r.cnt || 0);
    if (r.status === 'success') a.success += c;
    else if (r.status === 'error') a.error += c;
    a.total += c;
  }
  return {
    days: Array.from(dayMap.values()),
    totals,
    byAutomation: Array.from(autoMap.values()).sort((a, b) => b.total - a.total).slice(0, 20),
    dailyMetrics: dailyMetricsRes?.results || []
  };
}
