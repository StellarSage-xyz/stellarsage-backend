import { ApiError } from './errors.js';
import { newToken, hashToken, randomU64 } from './tokens.js';

const MIN_MATCHING = 2; // one person agreeing with themselves is not a consensus
const HOUR = 3_600_000;
// Anyone can reclaim an escrow 720 ledgers (about an hour) after submit. Work only starts in the
// first half of that, so answers can never be collected for money that is taken back before the payout.
const MAX_ESCROW_AGE_LEDGERS = 360;

const iso = (ms) => new Date(ms).toISOString();

export const publicView = (q) => ({ questionId: q.id, status: q.status, question: q.question, options: q.options, ...q.result });

// The life of a question: issued, paid, answered, settled. Every paid question ends in exactly
// one resolve or refund. The contract enforces that on-chain; this module never guesses the
// outcome: after any failure it reads the contract before it does anything else.
export function createOracle({ config, store, chain, dispatcher, reconcile, log, now = Date.now }) {
  const busy = new Map(); // questionId -> promise; whoever is in here owns the question
  let stopping = false;

  function track(id, job) {
    const p = (async () => {
      try {
        return await job();
      } catch (e) {
        log.error('question_error', { questionId: id, error: e.message }); // the sweeper picks it up
      } finally {
        busy.delete(id);
      }
    })();
    busy.set(id, p); // before the finally above can run: the job is awaited
    return p;
  }

  // Unpaid questions per client, in memory only: client addresses are never stored.
  const unpaidBy = new Map(); // client -> question ids
  function unpaidOf(client) {
    const ids = (unpaidBy.get(client) ?? []).filter((id) => {
      const q = store.getQuestion(id);
      return q?.status === 'awaiting_payment' && q.expires_at > now();
    });
    if (ids.length) unpaidBy.set(client, ids); else unpaidBy.delete(client);
    return ids;
  }

  function issue({ question, options, payer, client = null }) {
    if (stopping) throw new ApiError(503, 'busy', 'the service is restarting, try again shortly', { retryAfter: 30 });
    const mine = client === null ? [] : unpaidOf(client);
    if (mine.length >= config.maxUnpaidPerClient) {
      throw new ApiError(429, 'too_many_unpaid', 'you have too many unpaid questions: pay for one or wait for them to expire', { retryAfter: 60 });
    }
    if (store.countUnpaid(now()) >= config.maxPendingQuestions || store.countActive() >= config.maxActiveQuestions) {
      throw new ApiError(503, 'busy', 'too many open questions, try again shortly', { retryAfter: 60 });
    }
    const accessToken = newToken();
    const createdAt = now();
    const expiresAt = createdAt + config.pendingTtlMs;
    let id;
    do { id = randomU64(); } while (!store.insertQuestion({ id, payer, question, options, tokenHash: hashToken(accessToken), createdAt, expiresAt }));
    if (client !== null) unpaidBy.set(client, [...mine, id]);
    log.info('question_issued', { questionId: id, payer });
    return {
      questionId: id,
      payer,
      options,
      amount: config.priceDisplay,
      amountStroops: config.priceStroops.toString(),
      asset: { code: config.usdcCode, issuer: config.usdcIssuer, sacId: config.usdcSacId },
      contractId: config.contractId,
      network: config.networkPassphrase,
      accessToken,
      expiresAt: iso(expiresAt),
      onlineWorkers: dispatcher.onlineCount(),
      instructions:
        `Before ${iso(expiresAt)}, invoke submit(${payer}, ${id}, ${config.priceStroops}) on contract ${config.contractId}, signed by ${payer}. `
        + `Then repeat POST /oracle with the headers X-Question-Id: ${id} and Authorization: Bearer <accessToken>. `
        + 'No XLM? Sign the submit() transaction and send it to POST /sponsor/pay to have the fee paid for you.',
    };
  }

  // Starts work on a paid question at most once. Returns {done} for the caller that started it.
  async function start(id) {
    if (store.getQuestion(id)?.status === 'in_progress') return {};
    await busy.get(id); // the sweeper is looking at it right now
    const row = store.getQuestion(id);
    if (!row) return {}; // deleted a moment ago
    if (row.status === 'expired') await recover(id); // a payment that arrived too late is refunded right away
    if (row.status !== 'awaiting_payment') return {};

    let escrow;
    try {
      escrow = await chain.getQuestion(row.payer, id);
    } catch (e) {
      log.warn('payment_check_failed', { questionId: id, error: e.message });
      throw new ApiError(503, 'network_unavailable', 'could not read the payment from the network, try again shortly', { retryAfter: 5 });
    }
    if (escrow && escrow.status !== 'Pending') {
      await recover(id);
      return {};
    }
    if (!escrow) {
      if (store.getQuestion(id).status !== 'awaiting_payment') return {};
      throw new ApiError(402, 'payment_required', 'payment not found on-chain');
    }
    // An escrow entry cannot be topped up or renewed, so these can only be refunded.
    const unusable = escrow.amount !== config.priceStroops ? `paid ${escrow.amount} stroops instead of ${config.priceStroops}`
      : !(escrow.ageLedgers <= MAX_ESCROW_AGE_LEDGERS) ? 'the payment is too old to start collecting answers'
      : null;
    if (unusable) {
      await recover(id, unusable);
      return {};
    }
    if (stopping) throw new ApiError(503, 'busy', 'the service is restarting, try again shortly', { retryAfter: 30 });
    // Settlements go out one by one, and must be done before the payer can reclaim. A question that
    // has to wait too long for its turn is refunded by the sweeper.
    if (store.countActive() >= config.maxActiveQuestions) throw new ApiError(503, 'busy', 'too many questions in progress, your payment is safe: try again shortly', { retryAfter: 15 });
    // No await from here to track(): two requests, or a request and the sweeper, cannot both pass.
    if (busy.has(id) || !store.transition(id, ['awaiting_payment'], 'in_progress')) return {};
    store.setAmount(id, escrow.amount);
    log.info('question_paid', { questionId: id, amount: escrow.amount.toString() });
    return { done: track(id, () => fulfil(store.getQuestion(id))) };
  }

  async function fulfil(row) {
    let submissions = [];
    let r = { consensus: null, confidence: 0, matchingWorkerIds: [], method: 'error' };
    let reason = null;
    try {
      submissions = await dispatcher.collect(row, { quorumSize: config.quorumSize, timeoutMs: config.quorumTimeoutMs });
      if (submissions.length >= config.minAnswers) r = await reconcile(row.question, submissions, row.options);
    } catch (e) {
      if (stopping) return; // stays in_progress: refunded at the next start
      log.error('fulfil_error', { questionId: row.id, error: e.message });
      reason = 'internal error while collecting answers';
    }

    const total = submissions.length;
    const matched = r.matchingWorkerIds;
    reason ??= total === 0 ? 'no worker answered in time'
      : total < config.minAnswers ? `only ${total} of at least ${config.minAnswers} answers arrived in time`
      : matched.length < MIN_MATCHING ? 'no two answers matched'
      : r.confidence < config.minConfidence ? `agreement ${r.confidence.toFixed(2)} is below ${config.minConfidence}`
      : null;

    if (!reason) {
      const paid = await payable(matched);
      if (!paid.length) {
        reason = 'none of the matching workers can receive USDC';
      } else {
        const plan = { answer: r.consensus, confidence: r.confidence, reconciliationMethod: r.method, totalAnswers: total, matched, paid };
        let state;
        try {
          state = await attempt(row, 'resolve', plan);
        } catch (e) {
          return markFailed(row.id, e);
        }
        if (state === 'settled') return;
        reason = 'payout failed';
      }
    }
    await refund(row, { reason, totalAnswers: total });
  }

  // Leaves out workers whose trustline is gone or frozen: one failing transfer would undo the whole payout.
  async function payable(workers) {
    const ok = await Promise.all(workers.map(async (w) => {
      try {
        return (await chain.usdcStatus(w)).payable;
      } catch {
        return true; // not known: let the contract call decide, a failure there ends in a refund
      }
    }));
    const dropped = workers.filter((_, i) => !ok[i]);
    if (dropped.length) log.warn('workers_not_payable', { workers: dropped });
    return workers.filter((_, i) => ok[i]);
  }

  // One settlement transaction. Returns 'settled', or what the contract says after a failure
  // ('pending' or 'missing'). Throws when the contract cannot be read.
  async function attempt(row, method, plan) {
    const onSigned = ({ hash, maxTime }) => store.insertSettlementTx({ hash, questionId: row.id, method, plan, maxTime, createdAt: now() });
    try {
      const hash = method === 'resolve'
        ? await chain.resolve(row.payer, row.id, plan.paid, onSigned)
        : await chain.refund(row.payer, row.id, onSigned);
      record(row.id, method, plan, hash);
      return 'settled';
    } catch (e) {
      log.warn('settlement_attempt_failed', { questionId: row.id, method, error: e.message });
    }
    return syncFromChain(row);
  }

  async function refund(row, plan) {
    try {
      for (let i = 0; i < 2; i += 1) {
        // A moment for a busy network, and so that the second transaction is not a copy of the first.
        if (i) await new Promise((r) => { setTimeout(r, config.settlementRetryMs); });
        if (await attempt(row, 'refund', plan) === 'settled') return;
      }
      markFailed(row.id, new Error('both refund attempts failed'));
    } catch (e) {
      markFailed(row.id, e);
    }
  }

  function markFailed(id, e) {
    store.transition(id, ['in_progress', 'settlement_failed'], 'settlement_failed');
    postpone(id, 10 * 60_000);
    log.error('settlement_failed', { questionId: id, error: e.message });
  }

  function postpone(id, maxMs) {
    const { checks } = store.getQuestion(id);
    store.scheduleCheck(id, now() + Math.min(maxMs, config.sweepIntervalMs * 2 ** Math.min(checks, 20)));
  }

  // Reads the contract and, if the question is already settled there, records what really happened.
  async function syncFromChain(row) {
    const escrow = await chain.getQuestion(row.payer, row.id);
    if (!escrow) return 'missing';
    store.setAmount(row.id, escrow.amount);
    if (escrow.status === 'Pending') return 'pending';

    const method = escrow.status === 'Resolved' ? 'resolve' : 'refund';
    const ours = store.settlementTxs(row.id).filter((t) => t.method === method);
    let unknown = false;
    for (const t of ours) {
      const outcome = await chain.outcome(t.hash, t.max_time);
      if (outcome === 'SUCCESS') {
        record(row.id, method, t.plan, t.hash);
        return 'settled';
      }
      if (outcome === 'UNKNOWN') {
        if (now() < t.max_time * 1000 + 120_000) throw new Error('settled on-chain, transaction not visible yet');
        unknown = true; // too old for the RPC server to still know it
      }
    }
    if (method === 'resolve') {
      record(row.id, method, ours[0]?.plan ?? { answer: null, confidence: 0, reconciliationMethod: 'unknown', totalAnswers: 0, matched: [], paid: [] }, ours[0]?.hash ?? null);
    } else if (unknown) {
      record(row.id, method, ours[0].plan, null);
    } else {
      record(row.id, method, { reason: 'reclaimed on-chain after the timeout', totalAnswers: store.answersFor(row.id).length }, null);
    }
    return 'settled';
  }

  function record(id, method, plan, tx) {
    const status = method === 'resolve' ? 'resolved' : 'refunded';
    const { matched = [], paid = [] } = plan;
    // Same integer maths as the contract: 80% split evenly, the rest to the platform.
    const amount = BigInt(store.getQuestion(id).amount ?? config.priceStroops);
    const share = paid.length ? (amount - amount / 5n) / BigInt(paid.length) : 0n;
    const result = method === 'resolve'
      ? { answer: plan.answer, confidence: plan.confidence, reconciliationMethod: plan.reconciliationMethod, totalAnswers: plan.totalAnswers, matchingWorkers: matched.length, payoutTx: tx }
      : { reason: plan.reason, totalAnswers: plan.totalAnswers, refundTx: tx };
    if (!store.settle(id, { status, result, matched, paid, share, at: now() })) return;
    log.info(`question_${status}`, { questionId: id, tx, ...(method === 'resolve' ? { paidWorkers: paid.length } : { reason: plan.reason }) });
    for (const a of store.answersFor(id)) {
      dispatcher.notify(a.worker, 'result', { questionId: id, outcome: status, matched: Boolean(a.matched), earnedStroops: String(a.earned), tx });
    }
  }

  // Brings one question that nobody is working on to its end. Safe to call at any time.
  function recover(id, why = null) {
    if (busy.has(id) || stopping) return busy.get(id);
    return track(id, async () => {
      const row = store.getQuestion(id);
      if (!row || ['resolved', 'refunded'].includes(row.status)) return;
      // A transaction sent just before a crash may still land: wait for its fate first.
      const [last] = store.settlementTxs(id);
      const waitMs = last ? last.max_time * 1000 + 30_000 - now() : 0;
      if (waitMs > 0) await chain.outcome(last.hash, last.max_time, { waitMs });

      let state;
      try {
        state = await syncFromChain(row);
      } catch (e) {
        log.warn('recover_postponed', { questionId: id, error: e.message });
        return postpone(id, row.status === 'settlement_failed' ? 10 * 60_000 : 5 * 60_000);
      }
      if (state === 'settled') return;
      const unpaid = ['awaiting_payment', 'expired'].includes(row.status);
      if (state === 'missing') {
        if (!unpaid) return markFailed(id, new Error('escrow entry not found'));
        if (row.status === 'expired' && row.expires_at <= now() - config.latePaymentGraceMs) return store.deleteExpired(id); // checked one last time
        if (store.transition(id, ['awaiting_payment'], 'expired')) log.info('question_expired', { questionId: id });
        return postpone(id, HOUR);
      }
      if (unpaid && !store.transition(id, [row.status], 'in_progress')) return;
      const reason = why ?? (unpaid ? 'paid, but the answer was not requested in time'
        : row.status === 'in_progress' ? 'the service restarted before the question was settled'
        : last?.plan.reason ?? 'settlement was delayed');
      await refund(row, { reason, totalAnswers: store.answersFor(id).length });
    });
  }

  let sweeping = null;
  function sweep() {
    sweeping ??= (async () => {
      try {
        store.purge(now(), config.maxExpiredQuestions, [...busy.keys()]);
        for (const client of [...unpaidBy.keys()]) unpaidOf(client);
        const seen = new Set(); // each question once per sweep
        while (!stopping) {
          const ids = store.dueForSweep(now(), 200, [...busy.keys(), ...seen]);
          if (!ids.length) break;
          for (const id of ids) seen.add(id);
          const next = async () => { while (ids.length && !stopping) await recover(ids.shift()); };
          await Promise.all([next(), next(), next(), next()]);
        }
      } catch (e) {
        log.error('sweep_error', { error: e.message });
      }
    })().finally(() => { sweeping = null; }); // not inside: a sweep with nothing to do ends before `sweeping` is set
    return sweeping;
  }

  return {
    issue,
    start,
    sweep,
    get: (id) => store.getQuestion(id),
    // Only a question that is still waiting for this payer's money may be sponsored.
    isPayable(id, payer) {
      const q = store.getQuestion(id);
      return Boolean(q) && q.payer === payer && q.status === 'awaiting_payment' && now() < q.expires_at;
    },
    // Stops new work and waits for settlements that are already under way.
    async stop() {
      stopping = true;
      dispatcher.stop();
      await Promise.all([...busy.values()]);
    },
  };
}
