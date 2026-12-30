import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Times are epoch milliseconds. Tokens are stored only as SHA-256 hashes.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY,
  payer TEXT NOT NULL,
  question TEXT NOT NULL,
  options TEXT,
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL,          -- awaiting_payment|in_progress|resolved|refunded|expired|settlement_failed
  result TEXT,                   -- JSON, public result fields
  amount INTEGER,                -- stroops found in escrow
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  settled_at INTEGER,
  next_check_at INTEGER NOT NULL,
  checks INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS questions_status ON questions (status, next_check_at);
CREATE INDEX IF NOT EXISTS questions_payer ON questions (payer, created_at);

-- Every settlement transaction, written before it is sent.
CREATE TABLE IF NOT EXISTS settlement_txs (
  hash TEXT PRIMARY KEY,
  question_id TEXT NOT NULL REFERENCES questions (id) ON DELETE CASCADE,
  method TEXT NOT NULL,          -- resolve|refund
  plan TEXT NOT NULL,            -- JSON, what to record if this transaction succeeds
  max_time INTEGER NOT NULL,     -- epoch seconds, after which it can no longer be applied
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS settlement_txs_question ON settlement_txs (question_id);

CREATE TABLE IF NOT EXISTS answers (
  question_id TEXT NOT NULL REFERENCES questions (id) ON DELETE CASCADE,
  worker TEXT NOT NULL,
  answer TEXT NOT NULL,
  matched INTEGER NOT NULL DEFAULT 0,
  earned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (question_id, worker)
);
CREATE INDEX IF NOT EXISTS answers_worker ON answers (worker, created_at);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS used_challenges (
  hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sponsored_fees (
  id INTEGER PRIMARY KEY,
  question_id TEXT NOT NULL,
  payer TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS onboardings (
  id INTEGER PRIMARY KEY,
  address TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

const DAY = 86_400_000;
const questionRow = (r) => r && { ...r, options: r.options ? JSON.parse(r.options) : null, result: r.result ? JSON.parse(r.result) : null };

export function openStore(dataDir) {
  const memory = dataDir === ':memory:';
  if (!memory) fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(memory ? ':memory:' : path.join(dataDir, 'stellarsage.db'));
  // FULL: a settlement hash must be on disk before the transaction is sent.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);

  const cache = new Map();
  const sql = (text) => {
    if (!cache.has(text)) cache.set(text, db.prepare(text));
    return cache.get(text);
  };
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  return {
    close: () => db.close(),

    // Returns false if the id is already taken.
    insertQuestion(q) {
      return sql(`INSERT OR IGNORE INTO questions (id, payer, question, options, token_hash, status, created_at, expires_at, next_check_at)
        VALUES (?, ?, ?, ?, ?, 'awaiting_payment', ?, ?, ?)`)
        .run(q.id, q.payer, q.question, q.options ? JSON.stringify(q.options) : null, q.tokenHash, q.createdAt, q.expiresAt, q.expiresAt).changes === 1;
    },
    getQuestion: (id) => questionRow(sql('SELECT * FROM questions WHERE id = ?').get(id)),
    countUnpaid: (now) => sql("SELECT COUNT(*) AS n FROM questions WHERE status = 'awaiting_payment' AND expires_at > ?").get(now).n,
    countActive: () => sql("SELECT COUNT(*) AS n FROM questions WHERE status = 'in_progress'").get().n,
    deleteExpired: (id) => sql("DELETE FROM questions WHERE id = ? AND status = 'expired'").run(id),
    // Only questions whose payment was seen on-chain: anyone can create an unpaid one for any address.
    questionsByPayer: (payer, limit) => sql('SELECT * FROM questions WHERE payer = ? AND amount IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT ?').all(payer, limit).map(questionRow),

    // Atomic state change; false if the question was not in one of the `from` states.
    transition(id, from, to) {
      return sql('UPDATE questions SET status = ? WHERE id = ? AND status IN (SELECT value FROM json_each(?))')
        .run(to, id, JSON.stringify(from)).changes === 1;
    },
    setAmount: (id, amount) => sql('UPDATE questions SET amount = ? WHERE id = ?').run(BigInt(amount), id),
    scheduleCheck: (id, at) => sql('UPDATE questions SET next_check_at = ?, checks = checks + 1 WHERE id = ?').run(at, id),

    // Work for the sweeper, money at risk first.
    dueForSweep(now, limit, skip = []) {
      return sql(`SELECT id FROM questions
        WHERE id NOT IN (SELECT value FROM json_each(?)) AND (status = 'in_progress'
           OR (next_check_at <= ? AND status IN ('settlement_failed', 'awaiting_payment', 'expired')))
        ORDER BY CASE status WHEN 'expired' THEN 2 WHEN 'awaiting_payment' THEN 1 ELSE 0 END, next_check_at LIMIT ?`)
        .all(JSON.stringify(skip), now, limit).map((r) => r.id);
    },

    // Records the final outcome with what each worker gets. False if it was already recorded.
    settle(id, { status, result, matched = [], paid = [], share = 0n, at }) {
      return tx(() => {
        const done = sql("UPDATE questions SET status = ?, result = ?, settled_at = ? WHERE id = ? AND status NOT IN ('resolved', 'refunded')")
          .run(status, JSON.stringify(result), at, id).changes === 1;
        if (!done) return false;
        for (const w of matched) sql('UPDATE answers SET matched = 1 WHERE question_id = ? AND worker = ?').run(id, w);
        for (const w of paid) sql('UPDATE answers SET earned = ? WHERE question_id = ? AND worker = ?').run(share, id, w);
        return true;
      });
    },

    insertSettlementTx: (t) => sql('INSERT INTO settlement_txs (hash, question_id, method, plan, max_time, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (hash) DO NOTHING')
      .run(t.hash, t.questionId, t.method, JSON.stringify(t.plan), t.maxTime, t.createdAt),
    settlementTxs: (questionId) => sql('SELECT * FROM settlement_txs WHERE question_id = ? ORDER BY rowid DESC').all(questionId)
      .map((r) => ({ ...r, plan: JSON.parse(r.plan) })),

    insertAnswer: (a) => sql('INSERT INTO answers (question_id, worker, answer, created_at) VALUES (?, ?, ?, ?)')
      .run(a.questionId, a.worker, a.answer, a.createdAt),
    answersFor: (questionId) => sql('SELECT worker, answer, matched, earned FROM answers WHERE question_id = ?').all(questionId),
    workerTotals: (worker) => sql('SELECT COUNT(*) AS answered, COALESCE(SUM(matched), 0) AS matched, COALESCE(SUM(earned), 0) AS earned FROM answers WHERE worker = ?').get(worker),
    workerRecent: (worker, limit) => sql(`SELECT a.question_id, a.answer, a.matched, a.earned, a.created_at, q.question, q.status, q.result
      FROM answers a JOIN questions q ON q.id = a.question_id WHERE a.worker = ? ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?`).all(worker, limit)
      .map((r) => ({ ...r, result: r.result ? JSON.parse(r.result) : null })),

    insertSession: (s) => sql('INSERT INTO sessions (token_hash, address, expires_at) VALUES (?, ?, ?)').run(s.tokenHash, s.address, s.expiresAt),
    getSession: (tokenHash, now) => sql('SELECT address, expires_at FROM sessions WHERE token_hash = ? AND expires_at > ?').get(tokenHash, now),
    deleteSession: (tokenHash) => sql('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash),
    // Returns false if the challenge was already used.
    useChallenge: (hash, expiresAt) => sql('INSERT OR IGNORE INTO used_challenges (hash, expires_at) VALUES (?, ?)').run(hash, expiresAt).changes === 1,

    // Takes one slot of the rolling 24h onboarding budget; null when it is used up.
    reserveOnboarding(address, cap, now) {
      return tx(() => {
        if (sql('SELECT COUNT(*) AS n FROM onboardings WHERE created_at > ?').get(now - DAY).n >= cap) return null;
        return sql('INSERT INTO onboardings (address, created_at) VALUES (?, ?)').run(address, now).lastInsertRowid;
      });
    },
    onboardingsToday: (now) => sql('SELECT COUNT(*) AS n FROM onboardings WHERE created_at > ?').get(now - DAY).n,
    releaseOnboarding: (id) => sql('DELETE FROM onboardings WHERE id = ?').run(id),

    // Books one sponsored network fee; null when one of the limits is reached.
    reserveFee({ questionId, payer, now, perQuestion, perPayer, total }) {
      return tx(() => {
        const since = now - DAY;
        const n = sql(`SELECT COUNT(*) AS total, COALESCE(SUM(payer = ?), 0) AS payer, COALESCE(SUM(question_id = ?), 0) AS question
          FROM sponsored_fees WHERE created_at > ?`).get(payer, questionId, since);
        if (n.question >= perQuestion || n.payer >= perPayer || n.total >= total) return null;
        return sql('INSERT INTO sponsored_fees (question_id, payer, created_at) VALUES (?, ?, ?)').run(questionId, payer, now).lastInsertRowid;
      });
    },
    feesToday: (now) => sql('SELECT COUNT(*) AS n FROM sponsored_fees WHERE created_at > ?').get(now - DAY).n,
    releaseFee: (id) => sql('DELETE FROM sponsored_fees WHERE id = ?').run(id),

    // Drops what no longer matters. Paid questions are kept, and so are the `busy` ones.
    purge(now, maxExpired, busy = []) {
      sql('DELETE FROM sessions WHERE expires_at <= ?').run(now);
      sql('DELETE FROM used_challenges WHERE expires_at <= ?').run(now);
      sql('DELETE FROM onboardings WHERE created_at <= ?').run(now - 2 * DAY);
      sql('DELETE FROM sponsored_fees WHERE created_at <= ?').run(now - 2 * DAY);
      // Never paid. Cost nothing to create, so they must not pile up: only the newest are kept. The oracle deletes them after the grace period.
      sql(`DELETE FROM questions WHERE id IN (SELECT id FROM questions WHERE status = 'expired' ORDER BY expires_at DESC LIMIT -1 OFFSET ?)
        AND id NOT IN (SELECT value FROM json_each(?))`).run(maxExpired, JSON.stringify(busy));
    },
  };
}
