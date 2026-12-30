import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReconciler, exactMatchVote, normalize } from '../src/reconcile.js';
import { createDispatcher } from '../src/dispatch.js';
import { createQueue } from '../src/queue.js';
import { randomU64 } from '../src/tokens.js';
import { ipKey } from '../src/rateLimit.js';
import { sleep } from './helpers/setup.js';

const subs = (...answers) => answers.map((answer, i) => ({ workerId: 'abcdefgh'[i], answer }));
const collector = () => createDispatcher({ maxStreams: 10 });
const q = (id, extra = {}) => ({ id, question: 'q', options: null, payer: 'payer', ...extra });

test('vote: paraphrase-free majority with normalization', () => {
  const r = exactMatchVote(subs('Paris', ' paris. ', 'Lyon'));
  assert.deepEqual(r.matchingWorkerIds, ['a', 'b']);
  assert.ok(Math.abs(r.confidence - 2 / 3) < 1e-9);
});

test('vote: a tie stays below 0.6', () => {
  assert.equal(exactMatchVote(subs('x', 'y')).confidence, 0.5);
});

test('vote: answers made only of punctuation are not all the same', () => {
  assert.notEqual(normalize('?'), normalize('!'));
});

test('reconcile: no submissions → zero confidence', async () => {
  assert.equal((await createReconciler({})('q', [])).confidence, 0);
});

const claude = (reply, seen = []) => ({ messages: { create: async (body) => { seen.push(body); if (reply instanceof Error) throw reply; return reply; } } });
const says = (o, stop_reason = 'end_turn') => ({ stop_reason, content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(o) }] });

test('reconcile: confidence never exceeds matching/total, whatever Claude reports', async () => {
  const r = await createReconciler({}, { client: claude(says({ matching_ids: ['a1', 'a2'], confidence: 1 })) })('q', subs('5 km', '5 kilometres', 'six', 'nine'));
  assert.equal(r.confidence, 0.5);
  assert.deepEqual(r.matchingWorkerIds, ['a', 'b']);
  assert.equal(r.method, 'claude');
});

test('reconcile: a lower confidence from Claude is kept', async () => {
  const r = await createReconciler({}, { client: claude(says({ matching_ids: ['a1', 'a2'], confidence: 0.3 })) })('q', subs('x', 'y'));
  assert.equal(r.confidence, 0.3);
});

test('reconcile: invented and repeated ids do not count, and the answer is a worker\'s own words', async () => {
  const r = await createReconciler({}, { client: claude(says({ matching_ids: ['a1', 'a1', 'zz'], confidence: 1, consensus: 'model text' })) })('q', subs('x', 'y'));
  assert.deepEqual(r.matchingWorkerIds, ['a']);
  assert.equal(r.confidence, 0.5);
  assert.equal(r.consensus, 'x');
});

test('reconcile: Claude outage, refusal or bad output falls back to the vote', async () => {
  for (const reply of [new Error('down'), says({}, 'refusal'), says({ nope: 1 }), { stop_reason: 'end_turn', content: [] }]) {
    const r = await createReconciler({}, { client: claude(reply) })('q', subs('x', 'x', 'y'));
    assert.equal(r.method, 'exact-match');
    assert.equal(r.matchingWorkerIds.length, 2);
  }
});

test('reconcile: with options, or when everyone agrees, Claude is never asked', async () => {
  const seen = [];
  const reconcile = createReconciler({}, { client: claude(says({ matching_ids: ['a1', 'a2'], confidence: 1 }), seen) });
  assert.equal((await reconcile('q', subs('Yes', 'No'), ['Yes', 'No'])).confidence, 0.5);
  assert.equal((await reconcile('q', subs('same', 'Same.'))).confidence, 1);
  assert.equal(seen.length, 0);
});

test('reconcile: wallet addresses are not sent to Claude and no tool call is forced', async () => {
  const seen = [];
  await createReconciler({ anthropicModel: 'm' }, { client: claude(says({ matching_ids: [], confidence: 0 }), seen) })('q', [{ workerId: 'GWALLET1', answer: 'x' }, { workerId: 'GWALLET2', answer: 'y' }]);
  assert.ok(!JSON.stringify(seen[0]).includes('GWALLET'));
  assert.equal(seen[0].tool_choice, undefined);
  assert.equal(seen[0].output_config.format.type, 'json_schema');
});

test('collector: quorum finishes early, rejects duplicates and late answers', async () => {
  const d = collector();
  const p = d.collect(q('1'), { quorumSize: 2, timeoutMs: 10_000 });
  d.submit('1', 'a', 'x');
  assert.throws(() => d.submit('1', 'a', 'x'), { code: 'already_answered' });
  d.submit('1', 'b', 'x');
  assert.equal((await p).length, 2);
  assert.throws(() => d.submit('1', 'c', 'x'), { code: 'question_closed' });
});

test('collector: timeout resolves with partial answers', async () => {
  const d = collector();
  const p = d.collect(q('2'), { quorumSize: 3, timeoutMs: 50 });
  d.submit('2', 'a', 'x');
  assert.equal((await p).length, 1);
});

test('collector: the payer cannot answer and options are enforced', async () => {
  const d = collector();
  const p = d.collect(q('3', { options: ['Yes', 'No'] }), { quorumSize: 2, timeoutMs: 20 });
  assert.throws(() => d.submit('3', 'payer', 'Yes'), { code: 'own_question' });
  assert.throws(() => d.submit('3', 'a', 'Maybe'), { code: 'invalid_option' });
  await p;
});

test('collector: an answer that cannot be stored does not count', async () => {
  const d = createDispatcher({ maxStreams: 1, onAnswer: () => { throw new Error('disk full'); } });
  const p = d.collect(q('4'), { quorumSize: 1, timeoutMs: 20 });
  assert.throws(() => d.submit('4', 'a', 'x'));
  assert.equal((await p).length, 0);
});

test('queue: one job at a time, in order, and a failure does not block the next', async () => {
  const queue = createQueue();
  const seen = [];
  const job = (n, fail) => queue.run(async () => { seen.push(`start${n}`); await sleep(5); seen.push(`end${n}`); if (fail) throw new Error('x'); return n; });
  const results = await Promise.allSettled([job(1), job(2, true), job(3)]);
  assert.deepEqual(seen, ['start1', 'end1', 'start2', 'end2', 'start3', 'end3']);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
});

test('ids: 10,000 random ids are unique and fit in a u64', () => {
  const ids = new Set(Array.from({ length: 10_000 }, randomU64));
  assert.equal(ids.size, 10_000);
  for (const id of ids) assert.ok(/^\d+$/.test(id) && BigInt(id) < 2n ** 64n);
});

test('rate limit key: IPv4 as is, IPv6 by /64', () => {
  assert.equal(ipKey('::ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(ipKey('2001:db8:1:2:3::1'), ipKey('2001:db8:1:2:ffff:1:2:3'));
  assert.notEqual(ipKey('2001:db8:1:2::1'), ipKey('2001:db8:1:3::1'));
  assert.equal(ipKey('::1'), '0:0:0:0');
});
