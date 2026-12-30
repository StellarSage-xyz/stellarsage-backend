import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Account, Networks, TransactionBuilder, WebAuth } from '@stellar/stellar-sdk';
import { loadConfig } from '../src/config.js';
import { CONTRACT, fakeChain, makeService, newKey, serve, signXdr, sleep, testConfig, until } from './helpers/setup.js';

// --- Asking ---

test('ask → 402, pay, claim → 200 resolved, with live workers', async (t) => {
  const s = await serve(t, { config: testConfig({ quorumTimeoutMs: 3000 }) });
  const [payer, a, b, c] = [newKey(), newKey(), newKey(), newKey()];
  const streams = [];
  const tokens = [];
  for (const kp of [a, b, c]) { tokens.push(await s.login(kp)); streams.push(await s.stream(tokens.at(-1))); }
  const res = await s.post('/oracle', { body: { question: ' Best? ', payer: payer.publicKey(), options: ['Yes', ' No '] } });
  assert.equal(res.status, 402);
  const q = res.body;
  assert.deepEqual(Object.keys(q).sort(), ['accessToken', 'amount', 'amountStroops', 'asset', 'contractId', 'expiresAt', 'instructions', 'network', 'onlineWorkers', 'options', 'payer', 'questionId'].sort());
  assert.deepEqual([q.options, q.amountStroops, q.onlineWorkers], [['Yes', 'No'], '2500000', 3]);
  assert.equal((await s.claim(q)).status, 402);

  s.chain.pay(payer.publicKey(), q.questionId);
  const claim = s.claim(q, { 'X-Payment-Tx': 'ignored' });
  const seen = await streams[0].wait('question');
  assert.deepEqual([seen.questionId, seen.question, seen.options, seen.quorumSize], [q.questionId, 'Best?', ['Yes', 'No'], 3]);
  assert.ok(seen.expiresInMs > 0 && seen.expiresInMs <= 3000);

  const answer = (i, text) => s.post('/app/answer', { token: tokens[i], body: { questionId: q.questionId, answer: text } });
  assert.equal((await answer(0, 'Maybe')).body.code, 'invalid_option');
  assert.equal((await answer(0, 'Yes')).status, 200);
  assert.equal((await answer(0, 'Yes')).body.code, 'already_answered');
  await answer(1, 'No');
  await answer(2, 'Yes');

  const final = await claim;
  assert.equal(final.status, 200);
  assert.deepEqual(final.body, {
    questionId: q.questionId, status: 'resolved', question: 'Best?', options: ['Yes', 'No'], answer: 'Yes', confidence: 2 / 3,
    reconciliationMethod: 'exact-match', totalAnswers: 3, matchingWorkers: 2, payoutTx: 'resolve-1',
  });
  assert.deepEqual(await streams[0].wait('closed'), { questionId: q.questionId });
  assert.deepEqual(await streams[0].wait('result'), { questionId: q.questionId, outcome: 'resolved', matched: true, earnedStroops: '1000000', tx: 'resolve-1' });
  assert.equal((await streams[1].wait('result')).matched, false);

  const me = (await s.get('/app/me', { token: tokens[0] })).body;
  assert.deepEqual([me.address, me.answered, me.matched, me.earnedStroops], [a.publicKey(), 1, 1, '1000000']);
  assert.deepEqual({ ...me.recent[0], at: null }, { questionId: q.questionId, question: 'Best?', answer: 'Yes', outcome: 'resolved', matched: true, earnedStroops: '1000000', tx: 'resolve-1', at: null });

  // Repeats return the result and never dispatch again.
  assert.equal((await s.claim(q)).body.payoutTx, 'resolve-1');
  assert.deepEqual(s.chain.settlements(), ['resolve']);
});

test('double submit over HTTP: one waits, the other gets 202, one settlement', async (t) => {
  const s = await serve(t);
  const payer = newKey();
  const q = await s.ask(payer);
  s.chain.pay(payer.publicKey(), q.questionId);
  const [x, y] = await Promise.all([s.claim(q), s.claim(q)]);
  assert.deepEqual([x.status, y.status].sort(), [200, 202]);
  assert.deepEqual(s.chain.settlements(), ['refund']);
});

test('Prefer: respond-async returns 202 at once, and the result can be polled', async (t) => {
  const s = await serve(t);
  const payer = newKey();
  const q = await s.ask(payer);
  s.chain.pay(payer.publicKey(), q.questionId);
  const res = await s.claim(q, { Prefer: 'respond-async' });
  assert.equal(res.status, 202);
  assert.deepEqual(res.body, { questionId: q.questionId, status: 'in_progress' });
  const status = async () => (await s.get(`/oracle/${q.questionId}`, { token: q.accessToken })).body;
  const done = await until(async () => { const b = await status(); return b.status !== 'in_progress' && b; });
  assert.deepEqual(done, { questionId: q.questionId, status: 'refunded', question: 'Capital of France?', options: null, reason: 'no worker answered in time', totalAnswers: 0, refundTx: 'refund-1' });
});

test('a dropped connection does not lose the result', async (t) => {
  const s = await serve(t);
  const payer = newKey();
  const q = await s.ask(payer);
  s.chain.pay(payer.publicKey(), q.questionId);
  await assert.rejects(fetch(`${s.base}/oracle`, { method: 'POST', headers: { 'X-Question-Id': q.questionId, Authorization: `Bearer ${q.accessToken}` }, signal: AbortSignal.timeout(30) }));
  await until(async () => (await s.get(`/oracle/${q.questionId}`, { token: q.accessToken })).body.status === 'refunded');
});

test('questions are private: only their token or their payer\'s session opens them', async (t) => {
  const s = await serve(t);
  const [payer, other] = [newKey(), newKey()];
  const q = await s.ask(payer);
  const q2 = await s.ask(other);
  const url = `/oracle/${q.questionId}`;
  assert.equal((await s.get(url)).status, 401);
  assert.equal((await s.get(url, { token: q2.accessToken })).status, 404);
  assert.equal((await s.get(url, { token: await s.login(other) })).status, 404);
  assert.equal((await s.get('/oracle/123', { token: q.accessToken })).status, 404);
  assert.equal((await s.get(`${url}?token=${q.accessToken}`)).status, 401);
  assert.equal((await s.get(url, { token: q.accessToken })).body.status, 'awaiting_payment');
  const session = await s.login(payer);
  assert.equal((await s.get(url, { token: session })).status, 200);

  assert.equal((await s.post('/oracle', { headers: { 'X-Question-Id': q.questionId } })).status, 401);
  assert.equal((await s.claim({ ...q, accessToken: q2.accessToken })).status, 404);

  // Anyone can create unpaid questions for any address, so the history shows paid ones only.
  assert.deepEqual((await s.get('/me/questions', { token: session })).body.questions, []);
  s.chain.pay(payer.publicKey(), q.questionId);
  await s.claim(q);
  const mine = (await s.get('/me/questions', { token: session })).body.questions;
  assert.deepEqual(mine.map((x) => x.questionId), [q.questionId]);
  assert.ok(Date.parse(mine[0].createdAt));
  assert.equal((await s.get('/me/questions')).status, 401);
  assert.equal((await s.get('/app/me', { token: q.accessToken })).status, 401); // an access token is not a session
});

test('bad questions are refused', async (t) => {
  const s = await serve(t);
  const payer = newKey().publicKey();
  for (const body of [
    {}, { question: 'q' }, { question: 'q', payer: 'G123' }, { question: '  ', payer }, { question: 'x'.repeat(2001), payer }, { question: 5, payer },
    ...[['one'], 'Yes', ['a', 'a'], ['Yes', 'yes!'], ['a', ''], ['a', 5], Array(7).fill(0).map((_, i) => `o${i}`)].map((options) => ({ question: 'q', payer, options })),
  ]) {
    const r = await s.post('/oracle', { body });
    assert.deepEqual([r.status, r.body.code], [400, 'invalid_request'], JSON.stringify(body).slice(0, 80));
  }
  const raw = await fetch(`${s.base}/oracle`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{nope' });
  assert.deepEqual([raw.status, (await raw.json()).code], [400, 'invalid_request']);
  assert.equal((await s.post('/oracle', { body: { question: 'x'.repeat(40_000), payer } })).status, 413);
});

// --- Login ---

test('login: a challenge works once', async (t) => {
  const s = await serve(t);
  const kp = newKey();
  const { body } = await s.get(`/auth/challenge?address=${kp.publicKey()}`);
  assert.equal(body.networkPassphrase, Networks.TESTNET);
  const transaction = signXdr(body.transaction, kp, s.config);
  const first = await s.post('/auth/token', { body: { transaction } });
  assert.equal(first.body.address, kp.publicKey());
  assert.ok(Date.parse(first.body.expiresAt) > Date.now());
  const replay = await s.post('/auth/token', { body: { transaction } });
  assert.deepEqual([replay.status, replay.body.code], [401, 'invalid_challenge']);
  assert.equal(s.store.getSession(first.body.token, Date.now()), undefined); // stored hashed
});

test('login: used challenges and sessions survive a restart', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stellarsage-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const config = testConfig({ dataDir });
  const kp = newKey();
  const a = makeService({ config });
  const signed = signXdr(a.auth.challenge(kp.publicKey()).transaction, kp, config);
  const open = signXdr(a.auth.challenge(kp.publicKey()).transaction, kp, config);
  const { token } = await a.auth.login(signed);
  a.store.close();
  const b = makeService({ config });
  assert.equal(b.auth.session(token), kp.publicKey());
  await assert.rejects(b.auth.login(signed), { status: 401 });
  assert.equal((await b.auth.login(open)).address, kp.publicKey());
  b.store.close();
});

test('login: expired, unsigned, foreign or altered challenges fail', async () => {
  let clock = Date.now();
  const s = makeService({ now: () => clock });
  const kp = newKey();
  const challenge = () => s.auth.challenge(kp.publicKey()).transaction;
  const denied = (xdr, why) => assert.rejects(s.auth.login(xdr), { status: 401, code: 'invalid_challenge' }, why);
  await denied(challenge(), 'unsigned');
  await denied(signXdr(challenge(), newKey(), s.config), 'signed by another key');
  await denied(signXdr(signXdr(challenge(), kp, s.config), newKey(), s.config), 'extra signature');
  await denied(signXdr(WebAuth.buildChallengeTx(newKey(), kp.publicKey(), 'localhost', 300, s.config.networkPassphrase, 'localhost'), kp, s.config), 'other server');
  await denied(signXdr(WebAuth.buildChallengeTx(s.config.platform, kp.publicKey(), 'localhost', 300, s.config.networkPassphrase, 'localhost'), kp, s.config), 'platform key is not the login key');
  await denied('garbage');
  await denied('');
  const plain = new TransactionBuilder(new Account(kp.publicKey(), '1'), { fee: '100', networkPassphrase: s.config.networkPassphrase }).setTimeout(100).build();
  await denied(plain.toXDR(), 'not a challenge');
  const old = signXdr(challenge(), kp, s.config);
  clock += 301_000;
  await denied(old, 'expired');
  assert.throws(() => s.auth.challenge('nope'), { status: 400 });
});

test('sessions: expiry and logout', async (t) => {
  let offset = 0;
  const s = await serve(t, { now: () => Date.now() + offset, keepAliveMs: 10 });
  const kp = newKey();
  const token = await s.login(kp);
  const stream = await s.stream(token);
  assert.equal(stream.status, 200);
  await until(() => stream.raw.includes(': keep-alive'));
  await s.post('/auth/logout', { token });
  assert.equal((await s.get('/app/me', { token })).status, 401);
  await until(() => stream.ended, 'the stream to end after logout');
  const second = await s.login(kp);
  offset = s.config.sessionTtlMs + 1;
  assert.equal((await s.get('/app/me', { token: second })).status, 401);
});

// --- Working ---

test('events: needs a session and a trustline', async (t) => {
  const s = await serve(t);
  const kp = newKey();
  assert.equal((await s.get(`/app/events?worker=${kp.publicKey()}`)).status, 401);
  const token = await s.login(kp);
  assert.equal((await s.get(`/app/events?token=${token}`)).status, 401);
  s.chain.noTrustline.add(kp.publicKey());
  const r = await s.stream(token);
  assert.deepEqual([r.status, r.body.code], [403, 'not_onboarded']);
  assert.equal((await s.post('/app/answer', { token, body: { questionId: '1', answer: 'x' } })).body.code, 'not_onboarded');
  assert.equal((await s.post('/app/answer', { body: { questionId: '1', answer: 'x' } })).status, 401);
  s.chain.usdcStatus = async () => { throw new Error('rpc down'); };
  assert.equal((await s.stream(token)).status, 503);
});

test('events: a second connection replaces the first, which is told not to come back', async (t) => {
  const s = await serve(t);
  const kp = newKey();
  const token = await s.login(kp);
  const first = await s.stream(token);
  assert.equal((await first.wait('connected')).worker, kp.publicKey());
  const second = await s.stream(token);
  await until(() => first.ended);
  assert.equal(first.events.at(-1).event, 'replaced');
  await second.wait('connected');
  await sleep(20); // the close of the old connection must not unregister the new one
  assert.equal((await s.get('/health')).body.onlineWorkers, 1);
  second.close();
  await until(async () => (await s.get('/health')).body.onlineWorkers === 0);
});

test('events: open questions are sent again on reconnect, but not answered or own ones', async (t) => {
  const s = await serve(t, { config: testConfig({ quorumTimeoutMs: 2000 }) });
  const [payer, worker] = [newKey(), newKey()];
  const q = await s.ask(payer);
  s.chain.pay(payer.publicKey(), q.questionId);
  await s.claim(q, { Prefer: 'respond-async' });
  const token = await s.login(worker);
  const again = await (await s.stream(token)).wait('question');
  assert.equal(again.questionId, q.questionId);
  await s.post('/app/answer', { token, body: { questionId: q.questionId, answer: 'x' } });

  const payerToken = await s.login(payer);
  assert.equal((await s.post('/app/answer', { token: payerToken, body: { questionId: q.questionId, answer: 'x' } })).body.code, 'own_question');
  for (const stream of [await s.stream(token), await s.stream(payerToken)]) {
    await stream.wait('connected');
    await sleep(20);
    assert.deepEqual(stream.events.map((e) => e.event), ['connected']);
  }
  await s.oracle.stop();
});

test('events: cap on open streams', async (t) => {
  const s = await serve(t, { config: testConfig({ maxStreams: 1 }) });
  const [a, b] = [await s.login(newKey()), await s.login(newKey())];
  assert.equal((await s.stream(a)).status, 200);
  assert.equal((await s.stream(b)).status, 503);
  assert.equal((await s.stream(a)).status, 200); // replacing your own is fine
});

// --- Limits, headers, files ---

test('rate limits: 429 with Retry-After, per route, and the window resets', async (t) => {
  let offset = 0;
  const s = await serve(t, { now: () => Date.now() + offset, config: testConfig({ maxUnpaidPerClient: 100 }) });
  const address = newKey().publicKey();
  const ask = () => s.post('/oracle', { body: { question: 'q', payer: address } });
  for (let i = 0; i < 30; i += 1) assert.equal((await ask()).status, 402);
  const r = await ask();
  assert.deepEqual([r.status, r.body.code], [429, 'rate_limited']);
  const wait = Number(r.headers.get('retry-after'));
  assert.ok(wait > 0 && wait <= 60);
  assert.equal((await s.get(`/auth/challenge?address=${address}`)).status, 200);
  offset = 61_000;
  assert.equal((await ask()).status, 402);
  for (let i = 0; i < 10; i += 1) assert.equal((await s.post('/sponsor/onboard/submit', { body: { xdr: 'x' } })).status, 400);
  assert.equal((await s.post('/sponsor/onboard/submit', { body: { xdr: 'x' } })).status, 429);
});

test('TRUST_PROXY: forwarded addresses count only when configured', async (t) => {
  const hit = async (trustProxy, header) => {
    const s = await serve(t, { config: testConfig({ trustProxy }) });
    let last;
    for (let i = 0; i < 31; i += 1) last = await s.get('/auth/challenge?address=x', { headers: { [header]: `9.9.9.${i}` } });
    return last.status;
  };
  assert.equal(await hit(0, 'X-Forwarded-For'), 429);
  assert.equal(await hit(0, 'X-Real-IP'), 429);
  assert.equal(await hit(1, 'X-Real-IP'), 429);
  assert.equal(await hit(1, 'X-Forwarded-For'), 400);
  assert.equal(await hit('x-real-ip', 'X-Real-IP'), 400);
});

test('CORS: only configured origins', async (t) => {
  const s = await serve(t, { config: testConfig({ corsOrigins: ['https://app.example'] }) });
  const origin = async (Origin) => (await s.get('/config', { headers: { Origin } })).headers.get('access-control-allow-origin');
  assert.equal(await origin('https://app.example'), 'https://app.example');
  assert.equal(await origin('https://evil.example'), null);
});

test('static app: clean URLs, security headers, JSON 404', async (t) => {
  const appDist = fs.mkdtempSync(path.join(os.tmpdir(), 'stellarsage-app-'));
  t.after(() => fs.rmSync(appDist, { recursive: true, force: true }));
  fs.writeFileSync(path.join(appDist, 'index.html'), 'home');
  fs.writeFileSync(path.join(appDist, 'ask.html'), 'ask page');
  fs.mkdirSync(path.join(appDist, 'assets'));
  fs.writeFileSync(path.join(appDist, 'assets', 'a.js'), '1');
  const s = await serve(t, { config: testConfig({ appDist, cspConnectExtra: ['wss://relay.example'] }) });
  assert.equal((await s.get('/')).text, 'home');
  const ask = await s.get('/ask');
  assert.equal(ask.text, 'ask page');
  assert.equal(ask.headers.get('cache-control'), 'no-cache');
  assert.match((await s.get('/assets/a.js')).headers.get('cache-control'), /immutable/);
  const csp = ask.headers.get('content-security-policy');
  const directive = (name) => csp.split('; ').find((d) => d.startsWith(name));
  assert.equal(directive('script-src'), "script-src 'self'");
  for (const src of [s.config.horizonUrl, s.config.rpcUrl, 'wss://*.walletconnect.org', 'wss://relay.example']) assert.ok(directive('connect-src').includes(src));
  assert.ok(directive('frame-src').includes('https://hot-labs.org') && directive('connect-src').includes('https://h4n.app'));
  assert.equal(ask.headers.get('x-powered-by'), null);
  const missing = await s.get('/nope');
  assert.deepEqual([missing.status, missing.body.code], [404, 'not_found']);
});

test('logs never contain tokens, questions or answers', async (t) => {
  const lines = [];
  const add = (event, fields) => lines.push(JSON.stringify({ event, ...fields }));
  const s = await serve(t, { log: { info: add, warn: add, error: add } });
  const payer = newKey();
  const q = await s.ask(payer, { question: 'secret question' });
  const token = await s.login(payer);
  s.chain.pay(payer.publicKey(), q.questionId);
  s.chain.script = ['reject', 'reject'];
  await s.claim(q);
  const text = lines.join('\n');
  for (const event of ['question_issued', 'login', 'question_paid', 'settlement_failed']) assert.ok(text.includes(event), event);
  for (const secret of [q.accessToken, token, 'secret question', s.config.platform.secret()]) assert.ok(!text.includes(secret));
});

// --- Configuration ---

test('config: reports every problem at once, without values', () => {
  const good = { ORACLE_CONTRACT_ID: CONTRACT, PLATFORM_SECRET: newKey().secret() };
  assert.equal(loadConfig(good).minAnswers, 2);
  const fails = (env, ...patterns) => assert.throws(() => loadConfig({ ...good, ...env }), (e) => patterns.every((p) => p.test(e.message)));
  fails({ ORACLE_CONTRACT_ID: '', PLATFORM_SECRET: '' }, /ORACLE_CONTRACT_ID/, /PLATFORM_SECRET is required/);
  assert.throws(() => loadConfig({ ...good, PLATFORM_SECRET: 'SOOPS' }), (e) => !e.message.includes('SOOPS'));
  fails({ PLATFORM_ADDRESS: newKey().publicKey() }, /does not match/);
  fails({ NETWORK_PASSPHRASE: Networks.PUBLIC }, /ALLOW_MAINNET/);
  assert.ok(loadConfig({ ...good, NETWORK_PASSPHRASE: Networks.PUBLIC, ALLOW_MAINNET: 'true' }));
  fails({ QUORUM_SIZE: '21' }, /QUORUM_SIZE/);
  fails({ MIN_ANSWERS: '1' }, /MIN_ANSWERS/);
  fails({ MIN_ANSWERS: '4' }, /not be larger/);
  fails({ MIN_CONFIDENCE: '0.5' }, /above 0.5/);
  fails({ TRUST_PROXY: 'true' }, /TRUST_PROXY/);
  fails({ SOROBAN_RPC_URL: 'http://rpc.example' }, /https/);
  fails({ CORS_ORIGINS: 'https://a.example/path' }, /CORS_ORIGINS/);
});

// --- Hardening ---

test('login: an existing account needs enough weight for its medium threshold', async (t) => {
  const s = await serve(t);
  const [account, other] = [newKey(), newKey()];
  const login = async (...keys) => {
    let xdr = (await s.get(`/auth/challenge?address=${account.publicKey()}`)).body.transaction;
    for (const k of keys) xdr = signXdr(xdr, k, s.config);
    return (await s.post('/auth/token', { body: { transaction: xdr } })).status;
  };
  const is = (signers, threshold) => s.chain.signers.set(account.publicKey(), { signers: signers.map(([k, weight]) => ({ key: k.publicKey(), weight })), threshold });
  is([[account, 1]], 0);
  assert.equal(await login(account), 200);
  is([[other, 1]], 0); // the account's own key was disabled
  assert.equal(await login(account), 401);
  assert.equal(await login(other), 200);
  is([[account, 1], [other, 1]], 2);
  assert.equal(await login(account), 401);
  assert.equal(await login(account, other), 200);
  s.chain.accountSigners = async () => { throw new Error('rpc down'); };
  assert.equal(await login(account, other), 503);
});

test('events: a replaced stream that cannot finish does not take the server down', async (t) => {
  const s = await serve(t, { keepAliveMs: 10 });
  const [a, b] = [newKey(), newKey()];
  const [ta, tb] = [await s.login(a), await s.login(b)];
  const { hostname, port } = new URL(s.base);
  const socket = net.connect(port, hostname);
  t.after(() => socket.destroy());
  socket.on('error', () => {});
  // Two requests on one connection: the second response has to wait for the first, which never ends.
  socket.write([ta, tb].map((x) => `GET /app/events HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${x}\r\n\r\n`).join(''));
  await until(() => s.dispatcher.onlineCount() === 2, 'both online');
  const newer = await s.stream(tb);
  await newer.wait('connected');
  await sleep(100); // several keep-alives
  assert.equal((await s.get('/health')).body.onlineWorkers, 2);
});

test('events: a frozen or full trustline gets its own answer, not the setup step', async (t) => {
  const s = await serve(t);
  const kp = newKey();
  const token = await s.login(kp);
  s.chain.unpayable.add(kp.publicKey());
  const r = await s.stream(token);
  assert.deepEqual([r.status, r.body.code], [403, 'trustline_unusable']);
  assert.equal((await s.post('/app/answer', { token, body: { questionId: '1', answer: 'x' } })).body.code, 'trustline_unusable');
  assert.equal((await s.post('/sponsor/onboard/build', { body: { address: kp.publicKey() } })).body.code, 'trustline_unusable');
});

test('unpaid questions are limited per client, and paying makes room', async (t) => {
  const s = await serve(t, { config: testConfig({ maxUnpaidPerClient: 2 }) });
  const payer = newKey();
  const q = await s.ask(payer);
  await s.ask(payer);
  assert.equal((await s.ask(payer)).code, 'too_many_unpaid');
  s.chain.pay(payer.publicKey(), q.questionId);
  await s.claim(q);
  assert.ok((await s.ask(payer)).questionId);
});

test('events: after logout a stalled worker is offline at once', async (t) => {
  const s = await serve(t, { keepAliveMs: 10 });
  const [a, b] = [newKey(), newKey()];
  const [ta, tb] = [await s.login(a), await s.login(b)];
  const { hostname, port } = new URL(s.base);
  const socket = net.connect(port, hostname);
  t.after(() => socket.destroy());
  socket.on('error', () => {});
  socket.write([ta, tb].map((x) => `GET /app/events HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${x}\r\n\r\n`).join(''));
  await until(() => s.dispatcher.onlineCount() === 2, 'both online');
  await s.post('/auth/logout', { token: tb }); // its response waits behind the first one and cannot finish
  await until(() => s.dispatcher.onlineCount() === 1, 'offline');
});
