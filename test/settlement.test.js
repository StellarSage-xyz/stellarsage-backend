import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../src/store.js';
import { fakeChain, makeService, newKey, PRICE, sleep, testConfig } from './helpers/setup.js';

const payer = newKey().publicKey();
const workers = Array.from({ length: 4 }, () => newKey().publicKey());
const HOUR = 3_600_000;

function service(options = {}) {
  const s = makeService(options);
  return {
    ...s,
    issue: (extra) => s.oracle.issue({ question: 'q?', options: null, payer, ...extra }).questionId,
    // Pays, dispatches, answers, and waits for the settlement.
    async run(answers, id = this.issue()) {
      s.chain.pay(payer, id);
      const { done } = await s.oracle.start(id);
      answers.forEach((a, i) => s.dispatcher.submit(id, workers[i], a));
      await done;
      return s.oracle.get(id);
    },
  };
}

test('agreement: exactly one resolve, to the matching workers only', async () => {
  const s = service();
  const q = await s.run(['Paris', 'paris', 'Lyon']);
  assert.equal(q.status, 'resolved');
  assert.deepEqual(q.result, { answer: 'Paris', confidence: 2 / 3, reconciliationMethod: 'exact-match', totalAnswers: 3, matchingWorkers: 2, payoutTx: 'resolve-1' });
  assert.deepEqual(s.chain.settlements(), ['resolve']);
  assert.deepEqual(s.chain.calls[0].workers, workers.slice(0, 2));
  assert.deepEqual(workers.map((w) => s.store.workerTotals(w).earned), [1_000_000, 1_000_000, 0, 0]);
});

for (const [name, answers, reason] of [
  ['no answers', [], /no worker answered/],
  ['one lone answer', ['Paris'], /only 1 of at least 2/],
  ['disagreement', ['a', 'b', 'c'], /no two answers matched/],
  ['a tie', ['a', 'b'], /no two answers matched/],
]) {
  test(`${name}: exactly one refund`, async () => {
    const s = service();
    const q = await s.run(answers);
    assert.equal(q.status, 'refunded');
    assert.match(q.result.reason, reason);
    assert.equal(q.result.totalAnswers, answers.length);
    assert.equal(q.result.refundTx, 'refund-1');
    assert.deepEqual(s.chain.settlements(), ['refund']);
  });
}

const fixed = (confidence, n = 2) => async (_q, subs) => ({ consensus: 'x', confidence, matchingWorkerIds: subs.slice(0, n).map((x) => x.workerId), method: 'claude' });

test('confidence exactly at the threshold resolves, just below refunds', async () => {
  assert.equal((await service({ reconcile: fixed(0.6) }).run(['x', 'x', 'y'])).status, 'resolved');
  assert.equal((await service({ reconcile: fixed(0.5999) }).run(['x', 'x', 'y'])).status, 'refunded');
});

test('one matching worker is never enough, even with full confidence', async () => {
  assert.equal((await service({ reconcile: fixed(1, 1) }).run(['x', 'y', 'z'])).status, 'refunded');
});

test('reconcile throws: refund', async () => {
  const s = service({ reconcile: async () => { throw new Error('boom'); } });
  const q = await s.run(['x', 'x', 'x']);
  assert.equal(q.status, 'refunded');
  assert.ok(!q.result.reason.includes('boom'));
  assert.deepEqual(s.chain.settlements(), ['refund']);
});

for (const step of ['reject', 'fail']) {
  test(`resolve ends in "${step}": refund`, async () => {
    const s = service();
    s.chain.script = [step];
    const q = await s.run(['x', 'x', 'x']);
    assert.equal(q.status, 'refunded');
    assert.match(q.result.reason, /payout failed/);
    assert.deepEqual(s.chain.settlements(), ['resolve', 'refund']);
    assert.ok(s.store.answersFor(q.id).every((a) => a.earned === 0 && a.matched === 0));
  });
}

test('resolve applied but its reply lost: recorded as resolved, no refund sent', async () => {
  const s = service();
  s.chain.script = ['lost'];
  const q = await s.run(['x', 'x', 'x']);
  assert.equal(q.status, 'resolved');
  assert.equal(q.result.payoutTx, 'resolve-1');
  assert.deepEqual(s.chain.settlements(), ['resolve']);
  assert.equal(s.store.answersFor(q.id)[0].earned, 666_666);
});

test('resolve unclear and the contract unreadable: nothing else is sent until it can be read', async () => {
  let clock = Date.now();
  const s = service({ now: () => clock });
  const id = s.issue();
  s.chain.pay(payer, id);
  const { done } = await s.oracle.start(id);
  s.chain.script = ['lost'];
  s.chain.readsFail = 1;
  for (const w of workers.slice(0, 3)) s.dispatcher.submit(id, w, 'x');
  await done;
  assert.equal(s.oracle.get(id).status, 'settlement_failed');
  assert.deepEqual(s.chain.settlements(), ['resolve']);
  clock += HOUR;
  await s.oracle.sweep();
  assert.equal(s.oracle.get(id).status, 'resolved');
  assert.deepEqual(s.chain.settlements(), ['resolve']);
});

test('refund fails once, then succeeds', async () => {
  const s = service();
  s.chain.script = ['reject', 'ok'];
  const q = await s.run([]);
  assert.equal(q.status, 'refunded');
  assert.equal(q.result.refundTx, 'refund-2');
});

test('both refunds fail: settlement_failed, and the sweeper keeps retrying', async () => {
  let clock = Date.now();
  const s = service({ now: () => clock });
  s.chain.script = ['reject', 'fail', 'reject', 'reject', 'ok'];
  const q = await s.run([]);
  assert.equal(q.status, 'settlement_failed');
  assert.equal(s.chain.calls.length, 2);
  clock += HOUR;
  await s.oracle.sweep();
  assert.equal(s.oracle.get(q.id).status, 'settlement_failed');
  clock += HOUR;
  await s.oracle.sweep();
  assert.equal(s.oracle.get(q.id).status, 'refunded');
  assert.equal(s.chain.calls.length, 5);
});

test('refund applied but its reply lost: recorded once, not repeated', async () => {
  const s = service();
  s.chain.script = ['lost'];
  const q = await s.run([]);
  assert.equal(q.status, 'refunded');
  assert.equal(q.result.refundTx, 'refund-1');
  assert.deepEqual(s.chain.settlements(), ['refund']);
});

test('matching worker without a usable trustline is left out, the others are paid in full', async () => {
  const s = service();
  s.chain.unpayable.add(workers[1]);
  const q = await s.run(['x', 'x', 'x']);
  assert.equal(q.status, 'resolved');
  assert.deepEqual(s.chain.calls[0].workers, [workers[0], workers[2]]);
  assert.deepEqual(workers.slice(0, 3).map((w) => { const x = s.store.workerTotals(w); return [x.matched, x.earned]; }), [[1, 1_000_000], [1, 0], [1, 1_000_000]]);
});

test('no matching worker is payable: refund', async () => {
  const s = service();
  workers.forEach((w) => s.chain.unpayable.add(w));
  const q = await s.run(['x', 'x', 'x']);
  assert.equal(q.status, 'refunded');
  assert.match(q.result.reason, /can receive USDC/);
  assert.deepEqual(s.chain.settlements(), ['refund']);
});

test('trustline check unavailable: the payout is still tried', async () => {
  const s = service();
  s.chain.usdcStatus = async () => { throw new Error('rpc down'); };
  assert.equal((await s.run(['x', 'x', 'x'])).status, 'resolved');
});

test('double submit: concurrent claims dispatch once and settle once', async () => {
  const s = service();
  const id = s.issue();
  s.chain.pay(payer, id);
  const started = await Promise.all([s.oracle.start(id), s.oracle.start(id), s.oracle.start(id)]);
  assert.equal(started.filter((x) => x.done).length, 1);
  await Promise.all(started.map((x) => x.done));
  assert.equal((await s.oracle.start(id)).done, undefined);
  assert.deepEqual(s.chain.settlements(), ['refund']);
});

test('claim and sweeper at the same moment: the question has one owner', async () => {
  let clock = Date.now();
  const s = service({ now: () => clock });
  const id = s.issue();
  s.chain.pay(payer, id);
  clock += s.config.pendingTtlMs + 1;
  const read = s.chain.getQuestion;
  s.chain.getQuestion = async (...args) => { const q = await read(...args); await sleep(20); return q; };
  const claim = s.oracle.start(id);
  await sleep(5);
  const sweep = s.oracle.sweep();
  assert.equal((await claim).done, undefined);
  await sweep;
  assert.equal(s.oracle.get(id).status, 'refunded');
  assert.deepEqual(s.chain.settlements(), ['refund']);
});

test('the sweeper leaves questions alone while they are being answered', async () => {
  const s = service();
  const id = s.issue();
  s.chain.pay(payer, id);
  const { done } = await s.oracle.start(id);
  await s.oracle.sweep();
  assert.equal(s.chain.calls.length, 0);
  assert.equal(s.oracle.get(id).status, 'in_progress');
  await done;
});

test('unpaid questions are not dispatched, and escrow of another payer does not count', async () => {
  const s = service();
  const id = s.issue();
  await assert.rejects(s.oracle.start(id), { status: 402 });
  s.chain.pay(newKey().publicKey(), id);
  await assert.rejects(s.oracle.start(id), { status: 402 });
  s.chain.readsFail = 1;
  await assert.rejects(s.oracle.start(id), { status: 503 });
  assert.equal(s.oracle.get(id).status, 'awaiting_payment');
});

for (const [name, amount] of [['too little', PRICE - 1n], ['too much', PRICE + 1n]]) {
  test(`paid ${name}: refunded without asking anyone`, async () => {
    const s = service();
    const id = s.issue();
    s.chain.pay(payer, id, { amount });
    assert.equal((await s.oracle.start(id)).done, undefined);
    const q = s.oracle.get(id);
    assert.equal(q.status, 'refunded');
    assert.match(q.result.reason, new RegExp(`paid ${amount} stroops instead of ${PRICE}`));
    assert.deepEqual(s.chain.settlements(), ['refund']);
  });
}

test('escrow age: work starts up to 360 ledgers after submit, an older payment is refunded', async () => {
  const s = service();
  const fresh = s.issue();
  s.chain.pay(payer, fresh, { ageLedgers: 360 });
  const { done } = await s.oracle.start(fresh);
  assert.ok(done);
  await done;
  for (const ageLedgers of [361, NaN]) {
    const old = s.issue();
    s.chain.pay(payer, old, { ageLedgers });
    assert.equal((await s.oracle.start(old)).done, undefined);
    assert.equal(s.oracle.get(old).status, 'refunded');
    assert.match(s.oracle.get(old).result.reason, /too old/);
  }
});

test('sweeper: unpaid question expires, and a late payment in the grace period is refunded', async () => {
  let clock = Date.now();
  const s = service({ now: () => clock });
  const id = s.issue();
  await s.oracle.sweep();
  assert.equal(s.oracle.get(id).status, 'awaiting_payment');
  clock += s.config.pendingTtlMs + 1;
  await s.oracle.sweep();
  assert.equal(s.oracle.get(id).status, 'expired');
  s.chain.pay(payer, id);
  clock += HOUR;
  await s.oracle.sweep();
  assert.equal(s.oracle.get(id).status, 'refunded');
  assert.deepEqual(s.chain.settlements(), ['refund']);
});

test('sweeper: expired questions are checked one last time, then forgotten', async () => {
  let clock = Date.now();
  const s = service({ now: () => clock });
  const [id, late] = [s.issue(), s.issue()];
  clock += s.config.pendingTtlMs + 1;
  await s.oracle.sweep();
  clock += s.config.latePaymentGraceMs + HOUR;
  s.chain.pay(payer, late); // after the last hourly check
  s.chain.readsFail = 2;
  await s.oracle.sweep();
  assert.ok(s.oracle.get(id)); // not known yet, so not forgotten
  clock += HOUR;
  await s.oracle.sweep();
  assert.equal(s.oracle.get(id), undefined);
  assert.equal(s.oracle.get(late).status, 'refunded');
  assert.deepEqual(s.chain.settlements(), ['refund']);
});

test('unpaid questions do not pile up: only the newest expired ones are kept', async () => {
  let clock = Date.now();
  const s = service({ now: () => clock, config: testConfig({ maxExpiredQuestions: 2 }) });
  const ids = [1, 2, 3, 4].map(() => { clock += 1000; return s.issue(); });
  clock += s.config.pendingTtlMs + 1;
  await s.oracle.sweep(); // expires them
  await s.oracle.sweep(); // drops the oldest
  assert.deepEqual(ids.map((id) => Boolean(s.oracle.get(id))), [false, false, true, true]);
});

test('sweeper: questions being worked on do not crowd out refunds', async () => {
  const s = service();
  const busy = [s.issue(), s.issue()];
  for (const id of busy) s.store.transition(id, ['awaiting_payment'], 'in_progress');
  const late = s.issue();
  const at = Date.now() + s.config.pendingTtlMs + 1;
  assert.deepEqual(s.store.dueForSweep(at, 2, busy), [late]);
});

test('sweeper: a flood of unpaid questions is cleared in one sweep and stops counting when it expires', async () => {
  let clock = Date.now();
  const s = service({ now: () => clock, config: testConfig({ maxPendingQuestions: 450 }) });
  for (let i = 0; i < 449; i += 1) s.issue();
  const paid = s.issue();
  assert.throws(() => s.issue(), { code: 'busy' });
  s.chain.pay(payer, paid);
  clock += s.config.pendingTtlMs + 1;
  s.issue(); // room again before the sweeper ran
  await s.oracle.sweep();
  assert.equal(s.oracle.get(paid).status, 'refunded');
  assert.equal(s.store.countUnpaid(0), 1);
});

test('a question somebody is working on is never deleted', async () => {
  let clock = Date.now();
  const s = service({ now: () => clock });
  const id = s.issue();
  clock += s.config.pendingTtlMs + 1;
  await s.oracle.sweep();
  s.store.purge(clock, 0, [id]);
  assert.ok(s.oracle.get(id));
  s.store.purge(clock, 0);
  assert.equal(s.oracle.get(id), undefined);
  assert.deepEqual(await s.oracle.start(id), {});
});

test('questions in progress are limited; a paid one that has to wait is not lost', async () => {
  let clock = Date.now();
  const s = service({ now: () => clock, config: testConfig({ maxActiveQuestions: 1 }) });
  const [a, b] = [s.issue(), s.issue()];
  s.chain.pay(payer, a);
  s.chain.pay(payer, b);
  const first = await s.oracle.start(a);
  await assert.rejects(s.oracle.start(b), { status: 503, code: 'busy' });
  assert.throws(() => s.issue(), { status: 503, code: 'busy' });
  await first.done;
  assert.equal(s.oracle.get(b).status, 'awaiting_payment');
  await (await s.oracle.start(b)).done;
  assert.equal(s.oracle.get(b).status, 'refunded'); // nobody is online
});

test('the same settlement transaction can be recorded twice', () => {
  const s = service();
  const tx = { hash: 'h', questionId: s.issue(), method: 'refund', plan: {}, maxTime: 1, createdAt: 1 };
  s.store.insertSettlementTx(tx);
  s.store.insertSettlementTx(tx);
  assert.equal(s.store.settlementTxs(tx.questionId).length, 1);
});

test('sweeper: paid, but the client never came back → refund', async () => {
  let clock = Date.now();
  const s = service({ now: () => clock });
  const id = s.issue();
  s.chain.pay(payer, id);
  clock += s.config.pendingTtlMs + 1;
  await s.oracle.sweep();
  assert.equal(s.oracle.get(id).status, 'refunded');
  assert.match(s.oracle.get(id).result.reason, /not requested in time/);
});

test('claiming an expired question that was paid late refunds it at once', async () => {
  let clock = Date.now();
  const s = service({ now: () => clock });
  const id = s.issue();
  clock += s.config.pendingTtlMs + 1;
  await s.oracle.sweep();
  s.chain.pay(payer, id);
  assert.equal((await s.oracle.start(id)).done, undefined);
  assert.equal(s.oracle.get(id).status, 'refunded');
});

test('a question reclaimed before it was claimed is recorded as refunded', async () => {
  const s = service();
  const id = s.issue();
  s.chain.pay(payer, id, { status: 'Refunded' });
  await s.oracle.start(id);
  const q = s.oracle.get(id);
  assert.equal(q.status, 'refunded');
  assert.match(q.result.reason, /reclaimed/);
  assert.equal(q.result.refundTx, null);
  assert.equal(s.chain.calls.length, 0);
});

for (const [method, answers] of [['refund', []], ['resolve', ['x', 'x', 'x']]]) {
  test(`reclaimed while our ${method} is on its way (error 6): recorded as reclaimed, nothing more sent`, async () => {
    const s = service();
    const real = s.chain[method];
    s.chain[method] = (p, id, ...rest) => { s.chain.pay(p, id, { status: 'Refunded' }); return real(p, id, ...rest); };
    const q = await s.run(answers);
    assert.equal(q.status, 'refunded');
    assert.match(q.result.reason, /reclaimed/);
    assert.equal(q.result.refundTx, null);
    assert.deepEqual(s.chain.settlements(), [method]);
    assert.ok(s.store.answersFor(q.id).every((a) => a.earned === 0));
  });
}

test('settled on-chain, but our transaction is not visible yet: wait, then record it', async () => {
  let clock = Date.now();
  const s = service({ now: () => clock });
  s.chain.script = ['lost'];
  const outcome = s.chain.outcome;
  s.chain.outcome = async () => 'UNKNOWN';
  const q = await s.run([]);
  assert.equal(q.status, 'settlement_failed');
  s.chain.outcome = outcome;
  clock += HOUR;
  await s.oracle.sweep();
  assert.equal(s.oracle.get(q.id).result.refundTx, 'refund-1');
  assert.deepEqual(s.chain.settlements(), ['refund']);
});

test('settled on-chain, and our transaction is too old to look up: recorded without a hash', async () => {
  let clock = Date.now();
  const s = service({ now: () => clock });
  s.chain.script = ['lost'];
  s.chain.outcome = async () => 'UNKNOWN';
  const q = await s.run([]);
  clock += HOUR;
  await s.oracle.sweep();
  const { status, result } = s.oracle.get(q.id);
  assert.deepEqual([status, result.refundTx, result.reason], ['refunded', null, 'no worker answered in time']);
});

test('pending cap', () => {
  const s = service({ config: testConfig({ maxPendingQuestions: 2 }) });
  s.issue(); s.issue();
  assert.throws(() => s.issue(), { status: 503, code: 'busy' });
});

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stellarsage-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('restart: everything survives, and interrupted work is refunded once', async (t) => {
  const config = testConfig({ dataDir: tempDir(t), quorumTimeoutMs: 60_000 });
  const chain = fakeChain();

  const a = service({ config, chain });
  const finished = a.issue({ question: 'finished' });
  const running = a.issue({ question: 'interrupted' });
  const waiting = a.issue({ question: 'paid, not claimed yet', options: ['Yes', 'No'] });
  await a.run(['x', 'x', 'x'], finished);
  chain.pay(payer, running);
  await a.oracle.start(running);
  a.dispatcher.submit(running, workers[0], 'half-way');
  chain.pay(payer, waiting);
  await a.oracle.stop();
  assert.equal(a.oracle.get(running).status, 'in_progress');
  assert.throws(() => a.issue(), { status: 503 });
  a.store.close();

  const b = service({ config, chain });
  assert.equal(b.oracle.get(finished).result.payoutTx, 'resolve-1');
  await b.oracle.sweep();
  assert.equal(b.oracle.get(running).status, 'refunded');
  assert.match(b.oracle.get(running).result.reason, /restarted/);
  assert.equal(b.oracle.get(running).result.totalAnswers, 1);
  assert.deepEqual(b.store.answersFor(running).map((x) => x.answer), ['half-way']);

  const { done } = await b.oracle.start(waiting); // still claimable
  assert.deepEqual(b.oracle.get(waiting).options, ['Yes', 'No']);
  for (const w of workers.slice(0, 3)) b.dispatcher.submit(waiting, w, 'Yes');
  await done;
  assert.equal(b.oracle.get(waiting).status, 'resolved');
  assert.deepEqual(chain.settlements(), ['resolve', 'refund', 'resolve']);
  b.store.close();
});

test('restart after a payout was sent but not recorded: recorded as resolved with its earnings', async (t) => {
  const config = testConfig({ dataDir: tempDir(t) });
  const chain = fakeChain();
  const store = openStore(config.dataDir);
  const a = service({ config, chain, store: { ...store, settle: () => { throw new Error('process died here'); } } });
  const q = await a.run(['x', 'x', 'x']);
  assert.equal(q.status, 'settlement_failed');
  store.close();

  let clock = Date.now() + HOUR;
  const b = service({ config, chain, now: () => clock });
  await b.oracle.sweep();
  assert.equal(b.oracle.get(q.id).status, 'resolved');
  assert.equal(b.oracle.get(q.id).result.answer, 'x');
  assert.equal(b.store.workerTotals(workers[0]).earned, 666_666);
  assert.deepEqual(chain.settlements(), ['resolve']);
  b.store.close();
});

test('stop waits for a settlement that is under way', async () => {
  const s = service();
  const id = s.issue();
  s.chain.pay(payer, id);
  const real = s.chain.resolve;
  s.chain.resolve = async (...args) => { await sleep(40); return real(...args); };
  await s.oracle.start(id);
  for (const w of workers.slice(0, 3)) s.dispatcher.submit(id, w, 'x');
  await sleep(10);
  await s.oracle.stop();
  assert.equal(s.oracle.get(id).status, 'resolved');
});
