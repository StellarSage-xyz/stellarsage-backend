import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Account, Asset, BASE_FEE, Contract, Keypair, Memo, Operation, SorobanDataBuilder, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { addressArg, createChain, i128Arg, u64Arg } from '../src/chain.js';
import { CONTRACT, makeService, newKey, PRICE, signXdr, sleep, testConfig } from './helpers/setup.js';
import { createBalanceCheck } from '../src/balance.js';
import { fakeRpc } from './helpers/rpc.js';

function setup(over = {}) {
  const config = testConfig(over);
  const server = fakeRpc(config);
  let offset = 0;
  const now = () => Date.now() + offset;
  const chain = createChain(config, { server, pollMs: 1, readTimeoutMs: 30, retryDelayMs: 1, now });
  return { ...makeService({ config, chain, now }), server, advance: (ms) => { offset += ms; } };
}
const payer = newKey();
const worker = newKey();

// --- Reading the contract ---

test('get_question: decoded, with its age in ledgers', async () => {
  const { chain, server } = setup();
  server.question = { payer: payer.publicKey(), amount: PRICE, status: 'Pending', createdAt: 900 };
  assert.deepEqual(await chain.getQuestion(payer.publicKey(), '7'), { payer: payer.publicKey(), amount: PRICE, status: 'Pending', ageLedgers: 100 });
});

test('get_question: only QuestionNotFound (5) means "no such question"', async () => {
  const { chain, server } = setup();
  server.simError = 'HostError: Error(Contract, #5)\n\nEvent log';
  assert.equal(await chain.getQuestion(payer.publicKey(), '7'), null);
  for (const error of ['HostError: Error(Contract, #50)', 'HostError: Error(Storage, MissingValue)', 'HostError: Error(Contract, #6)']) {
    server.simError = error;
    await assert.rejects(chain.getQuestion(payer.publicKey(), '7'));
  }
});

test('usdcStatus: needs an authorized trustline with room for a payout', async () => {
  const { chain, server } = setup();
  const address = worker.publicKey();
  assert.deepEqual(await chain.usdcStatus(address), { exists: false, trustline: false, payable: false });
  server.accounts.add(address);
  const payable = async (line) => { server.trustlines.set(address, line); return (await chain.usdcStatus(address)).payable; };
  assert.equal(await payable({}), true);
  assert.equal(await payable({ flags: 0 }), false);
  assert.equal(await payable({ flags: 2 }), false); // may only keep what it has
  assert.equal(await payable({ balance: 10n, limit: PRICE }), false);
  assert.equal(await payable({ limit: PRICE }), true);
  assert.equal(await payable({ limit: PRICE, buying: 1n }), false);
});

// --- Settlement transactions ---

test('settlement: signed by the platform, recorded before sending, one at a time', async () => {
  const { chain, server, config } = setup();
  const seen = [];
  let sending = 0;
  const send = server.sendTransaction;
  server.sendTransaction = async (tx) => {
    seen.push('sent');
    sending += 1;
    assert.equal(sending, 1);
    await sleep(5);
    sending -= 1;
    return send(tx);
  };
  await Promise.all([1, 2, 3].map((id) => chain.refund(payer.publicKey(), id, () => seen.push('recorded'))));
  assert.deepEqual(seen, ['recorded', 'sent', 'recorded', 'sent', 'recorded', 'sent']);
  assert.deepEqual(server.sent.map((tx) => tx.sequence), ['101', '102', '103']);
  for (const tx of server.sent) assert.ok(config.platform.verify(tx.hash(), tx.signatures[0].signature.toBytes()));
});

test('settlement: arguments are payer, question id and workers', async () => {
  const { chain, server } = setup();
  await chain.resolve(payer.publicKey(), '18446744073709551615', [worker.publicKey()]);
  const call = server.sent[0].operations[0].func.toXDR('base64');
  const { xdr } = await import('@stellar/stellar-sdk');
  const expected = Operation.fromXDRObject(new Contract(CONTRACT).call('resolve', addressArg(payer.publicKey()), u64Arg('18446744073709551615'), xdr.ScVal.scvVec([addressArg(worker.publicKey())])));
  assert.equal(call, expected.func.toXDR('base64'));
});

test('sending: every way it can go wrong says whether it may still land', async () => {
  const { chain, server, advance } = setup();
  const refund = () => chain.refund(payer.publicKey(), 1);

  server.sendStatus = 'ERROR';
  server.errorResult = { result: { type: 'txBadSeq' } };
  await assert.rejects(refund(), { sent: false, code: 'txBadSeq' });
  server.sendStatus = 'TRY_AGAIN_LATER';
  await assert.rejects(refund(), { sent: false });

  server.sendStatus = 'PENDING';
  server.txStatus = 'FAILED';
  await assert.rejects(refund(), { sent: true, code: 'FAILED' });

  server.txStatus = 'NOT_FOUND';
  server.closeTime = () => Math.floor(Date.now() / 1000) + 61;
  await assert.rejects(refund(), { sent: false, code: 'EXPIRED' });

  server.getTransaction = async () => { advance(20_000); throw new Error('rpc down'); };
  await assert.rejects(refund(), { sent: true, code: 'UNKNOWN' });
});

test('sending: a lost reply to sendTransaction is not a failure if the transaction landed', async () => {
  const { chain, server } = setup();
  server.sendTransaction = async () => { throw new Error('socket hang up'); };
  assert.match(await chain.refund(payer.publicKey(), 1), /^[0-9a-f]{64}$/);
});

test('reads: timeouts and transport errors are tried three times in all', async () => {
  for (const broken of [() => new Promise(() => {}), async () => { throw new Error('socket hang up'); }]) {
    const { chain, server } = setup();
    // One method per case, each failing twice before it works.
    const flaky = (method) => {
      const real = server[method];
      const seen = { calls: 0 };
      server[method] = (...args) => { seen.calls += 1; return seen.calls <= 2 ? broken() : real(...args); };
      return seen;
    };
    const seen = ['getAccount', 'prepareTransaction', 'getTransaction', 'getLedgerEntries', 'simulateTransaction'].map(flaky);
    server.question = { payer: payer.publicKey(), amount: PRICE, status: 'Pending', createdAt: 900 };
    await chain.refund(payer.publicKey(), 1);
    await chain.usdcStatus(worker.publicKey());
    await chain.getQuestion(payer.publicKey(), 1);
    assert.deepEqual(seen.map((x) => x.calls), [3, 3, 3, 3, 3]);
    assert.equal(server.sent.length, 1);

    let calls = 0;
    server.getLedgerEntries = () => { calls += 1; return broken(); };
    await assert.rejects(chain.usdcStatus(worker.publicKey()));
    assert.equal(calls, 3);
  }
});

test('reads: a clear answer is not asked for again', async () => {
  const { chain, server } = setup();
  let calls = 0;
  server.prepareTransaction = async () => { calls += 1; throw new Error('HostError: Error(Contract, #6)'); };
  await assert.rejects(chain.refund(payer.publicKey(), 1), /#6/);
  assert.equal(calls, 1);
  server.getLedgerEntries = async () => { calls += 1; throw { code: -32602, message: 'invalid params' }; };
  await assert.rejects(chain.usdcStatus(worker.publicKey()));
  assert.equal(calls, 2);
});

test('sendTransaction is never repeated, whatever happens to its reply', async () => {
  const { chain, server } = setup();
  let sends = 0;
  server.sendTransaction = async () => { sends += 1; throw new Error('socket hang up'); };
  await chain.refund(payer.publicKey(), 1); // landed anyway
  assert.equal(sends, 1);
  server.txStatus = 'NOT_FOUND';
  server.closeTime = () => Math.floor(Date.now() / 1000) + 61;
  await assert.rejects(chain.refund(payer.publicKey(), 2), { code: 'EXPIRED' });
  assert.equal(sends, 2);
});

// --- Onboarding ---

test('onboarding: build, sign, submit; the account is ready at once', async () => {
  for (const exists of [false, true]) {
    const { sponsor, server, config, store } = setup();
    if (exists) server.accounts.add(worker.publicKey());
    const built = await sponsor.buildOnboarding(worker.publicKey());
    assert.equal(await sponsor.isReady(worker.publicKey()), false);
    await sponsor.submitOnboarding(signXdr(built, worker, config));
    assert.deepEqual(server.sent[0].operations.map((o) => o.type), [
      'beginSponsoringFutureReserves', ...(exists ? [] : ['createAccount']), 'changeTrust', 'endSponsoringFutureReserves',
    ]);
    assert.equal(server.sent[0].signatures.length, 2);
    assert.equal(await sponsor.isReady(worker.publicKey()), true);
    assert.equal(store.onboardingsToday(Date.now()), 1);
  }
});

test('onboarding: the separate sponsor account is the source, so settlements do not disturb it', async () => {
  const sponsorKey = newKey();
  const { sponsor, server, config, chain } = setup({ sponsor: sponsorKey });
  const sequences = { [sponsorKey.publicKey()]: 7n, [config.platform.publicKey()]: 100n };
  server.getAccount = async (a) => new Account(a, sequences[a].toString());
  server.sendTransaction = async (tx) => { server.sent.push(tx); sequences[tx.source] += 1n; return { status: 'PENDING' }; };
  const built = await sponsor.buildOnboarding(worker.publicKey());
  await chain.refund(payer.publicKey(), 1);
  await sponsor.submitOnboarding(signXdr(built, worker, config));
  assert.equal(server.sent[1].source, sponsorKey.publicKey());
});

test('onboarding: stale_sequence when the source account moved on or the transaction is too old', async () => {
  const { sponsor, server, config, chain, advance, store } = setup();
  const built = signXdr(await sponsor.buildOnboarding(worker.publicKey()), worker, config);
  await chain.refund(payer.publicKey(), 1);
  await assert.rejects(sponsor.submitOnboarding(built), { status: 409, code: 'stale_sequence' });

  const again = signXdr(await sponsor.buildOnboarding(worker.publicKey()), worker, config);
  server.sendStatus = 'ERROR';
  server.errorResult = { result: { type: 'txBadSeq' } };
  await assert.rejects(sponsor.submitOnboarding(again), { status: 409, code: 'stale_sequence' });
  advance(301_000);
  await assert.rejects(sponsor.submitOnboarding(again), { status: 409, code: 'stale_sequence' });
  assert.equal(store.onboardingsToday(Date.now()), 0); // refused ones do not use up the budget
});

test('onboarding: daily cap, and accounts that already have a trustline', async () => {
  const { sponsor, server, config } = setup({ onboardDailyCap: 1 });
  const [a, b, c] = [newKey(), newKey(), newKey()];
  const early = await sponsor.buildOnboarding(b.publicKey());
  await sponsor.submitOnboarding(signXdr(await sponsor.buildOnboarding(a.publicKey()), a, config));
  await assert.rejects(sponsor.buildOnboarding(c.publicKey()), { status: 429, code: 'onboarding_cap' });
  server.sequence = 100n;
  await assert.rejects(sponsor.submitOnboarding(signXdr(early, b, config)), { status: 429, code: 'onboarding_cap' });
  assert.equal(server.sent.length, 1);

  const other = setup();
  other.server.trustlines.set(a.publicKey(), {});
  await assert.rejects(other.sponsor.buildOnboarding(a.publicKey()), { code: 'already_onboarded' });
  await assert.rejects(other.sponsor.buildOnboarding('nonsense'), { status: 400 });
});

test('onboarding: the sponsor co-signs nothing but its own transaction', async () => {
  const { sponsor, server, config } = setup();
  const S = config.sponsor.publicKey();
  const W = worker.publicKey();
  const usdc = new Asset(config.usdcCode, config.usdcIssuer);
  const begin = Operation.beginSponsoringFutureReserves({ sponsoredId: W });
  const create = Operation.createAccount({ destination: W, startingBalance: '0' });
  const trust = Operation.changeTrust({ asset: usdc, source: W });
  const end = Operation.endSponsoringFutureReserves({ source: W });
  const pay = Operation.payment({ destination: W, asset: Asset.native(), amount: '100' });
  const soon = () => Math.floor(Date.now() / 1000) + 200;
  const make = (ops, { source = S, fee = '10000', maxTime = soon(), minTime = 0, memo, signers = [worker], tweak = () => {} } = {}) => {
    const b = new TransactionBuilder(new Account(source, '100'), { fee, networkPassphrase: config.networkPassphrase, timebounds: { minTime, maxTime }, ...(memo && { memo }) });
    ops.forEach((o) => b.addOperation(o));
    tweak(b);
    const tx = b.build();
    signers.forEach((k) => tx.sign(k));
    return tx;
  };
  const good = [begin, create, trust, end];
  const bad = {
    'extra payment': make([begin, create, trust, pay, end]),
    'payment instead of account': make([begin, pay, trust, end]),
    'payment after the end': make([...good, pay]),
    'account with a balance': make([begin, Operation.createAccount({ destination: W, startingBalance: '5' }), trust, end]),
    'account for somebody else': make([begin, Operation.createAccount({ destination: payer.publicKey(), startingBalance: '0' }), trust, end]),
    'two accounts': make([begin, create, create, end]),
    'wrong order': make([begin, trust, create, end]),
    'other asset': make([begin, create, Operation.changeTrust({ asset: new Asset('USDC', payer.publicKey()), source: W }), end]),
    'trustline of the sponsor': make([begin, create, Operation.changeTrust({ asset: usdc }), end]),
    'trustline removal': make([begin, create, Operation.changeTrust({ asset: usdc, limit: '0', source: W }), end]),
    'end by the sponsor': make([begin, create, trust, Operation.endSponsoringFutureReserves({})]),
    'begin by the worker': make([Operation.beginSponsoringFutureReserves({ sponsoredId: W, source: W }), create, trust, end]),
    'other source account': make(good, { source: W }),
    'high fee': make(good, { fee: '1000000' }),
    'no expiry': make(good, { maxTime: 0 }),
    'late expiry': make(good, { maxTime: soon() + 3600 }),
    'start time': make(good, { minTime: 5 }),
    memo: make(good, { memo: Memo.text('hi') }),
    'extra precondition': make(good, { tweak: (b) => b.setLedgerbounds(1, 0) }),
    unsigned: make(good, { signers: [] }),
    'wrong signer': make(good, { signers: [payer] }),
    'two signers': make(good, { signers: [worker, payer] }),
    'sponsoring the platform': make([Operation.beginSponsoringFutureReserves({ sponsoredId: S }), create, trust, end]),
    'fee bump': TransactionBuilder.buildFeeBumpTransaction(worker, '20000', make(good), config.networkPassphrase),
  };
  for (const [name, tx] of Object.entries(bad)) {
    await assert.rejects(sponsor.submitOnboarding(tx.toXDR()), { status: 400, code: 'invalid_transaction' }, name);
  }
  await assert.rejects(sponsor.submitOnboarding('garbage'), { status: 400 });
  assert.equal(server.sent.length, 0);
  await sponsor.submitOnboarding(make(good).toXDR()); // the untouched one passes
  assert.equal(server.sent.length, 1);
});

// --- Sponsored payment ---

function payment(config, id, { from = payer, amount = PRICE, contract = CONTRACT, method = 'submit', fee = BASE_FEE, timeout = 60, source = from, resources = [1000, 100, 100], resourceFee = 50_000n, signer = source } = {}) {
  const tx = new TransactionBuilder(new Account(source.publicKey(), '5'), { fee, networkPassphrase: config.networkPassphrase })
    .addOperation(new Contract(contract).call(method, addressArg(from.publicKey()), u64Arg(id), i128Arg(amount)))
    .setTimeout(timeout)
    .setSorobanData(new SorobanDataBuilder().setResources(...resources).setResourceFee(resourceFee).build())
    .build();
  if (signer) tx.sign(signer);
  return tx.toXDR();
}
const issue = (s) => s.oracle.issue({ question: 'q', options: null, payer: payer.publicKey() }).questionId;

test('sponsored payment: fee-bumps the payer\'s submit()', async () => {
  const s = setup();
  s.server.accounts.add(payer.publicKey());
  s.server.question = { payer: payer.publicKey(), amount: PRICE, status: 'Pending', createdAt: 1 };
  const id = issue(s);
  assert.match(await s.sponsor.payFee(payment(s.config, id), payer.publicKey(), id), /^[0-9a-f]{64}$/);
  assert.equal(s.server.sent[0].feeSource, s.config.platform.publicKey());
});

test('sponsored payment: anything else is refused before it is sent', async () => {
  const s = setup();
  s.server.accounts.add(payer.publicKey());
  s.server.question = { payer: payer.publicKey(), amount: PRICE, status: 'Pending', createdAt: 1 };
  const id = issue(s);
  const P = payer.publicKey();
  const refused = (xdr, code = 'invalid_transaction', address = P, question = id) => assert.rejects(s.sponsor.payFee(xdr, address, question), { status: 400, code });
  await refused(payment(s.config, 42), 'not_payable', P, '42'); // never issued
  await refused(payment(s.config, id, { from: worker }), 'not_payable', worker.publicKey()); // issued to somebody else
  await refused(payment(s.config, id, { amount: 1n }));
  await refused(payment(s.config, 42));
  await refused(payment(s.config, id, { method: 'reclaim' }));
  await refused(payment(s.config, id, { contract: 'CA2IFVQOVRHYKB3API5YYAA4OYOUY34WFZ4DZ72KTL7XQ2QIQIJR7PBW' }));
  await refused(payment(s.config, id, { source: worker }));
  await refused(payment(s.config, id, { fee: '2000001' }));
  await refused(payment(s.config, id, { resourceFee: 1_990_000n })); // with our own fee on top it is over 0.2 XLM
  await refused(payment(s.config, id, { resources: [500, 100, 100] }), 'payment_would_fail'); // sure to run out on-chain
  await refused(payment(s.config, id, { resourceFee: 10_000n }), 'payment_would_fail');
  await refused(payment(s.config, id, { resourceFee: 48_900n }), 'payment_would_fail'); // more than drift: it could fail at our expense
  await refused(payment(s.config, id, { resources: [970, 100, 100] }), 'payment_would_fail');
  await refused(payment(s.config, id, { resources: [1000, 100, 99] }), 'payment_would_fail');
  await refused(payment(s.config, id, { signer: null }));
  await refused(payment(s.config, id, { signer: worker }));
  await refused(payment(s.config, id, { timeout: 3600 }));
  await refused('garbage');
  s.server.simError = 'HostError: balance is not sufficient';
  await refused(payment(s.config, id), 'payment_would_fail');
  s.advance(s.config.pendingTtlMs + 1);
  await refused(payment(s.config, id), 'not_payable');
  assert.equal(s.server.sent.length, 0);
});

test('sponsored payment: the same question is not paid twice at the same time', async () => {
  const s = setup();
  s.server.accounts.add(payer.publicKey());
  s.server.question = { payer: payer.publicKey(), amount: PRICE, status: 'Pending', createdAt: 1 };
  const id = issue(s);
  const results = await Promise.allSettled([1, 2].map(() => s.sponsor.payFee(payment(s.config, id), payer.publicKey(), id)));
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.equal(results[1].reason.code, 'payment_in_progress');
  assert.equal(s.server.sent.length, 1);
});

test('sponsored payment: the total stays within 0.2 XLM, and tries are limited', async () => {
  const s = setup({ sponsoredFeesPerPayer: 4 });
  s.server.accounts.add(payer.publicKey());
  s.server.question = { payer: payer.publicKey(), amount: PRICE, status: 'Pending', createdAt: 1 };
  s.server.txStatus = 'FAILED';
  const pay = (id) => s.sponsor.payFee(payment(s.config, id), payer.publicKey(), id);
  const [a, b] = [issue(s), issue(s)];
  for (let i = 0; i < 3; i += 1) await assert.rejects(pay(a), { status: 502 });
  await assert.rejects(pay(a), { status: 429, code: 'fee_cap' }); // per question
  await assert.rejects(pay(b), { status: 502 });
  await assert.rejects(pay(b), { status: 429, code: 'fee_cap' }); // per payer
  assert.equal(s.server.sent.length, 4);
  assert.ok(s.server.sent.every((tx) => BigInt(tx.fee) <= 2_000_000n));

  const busy = setup();
  busy.server.accounts.add(payer.publicKey());
  busy.server.question = s.server.question;
  busy.server.sendStatus = 'TRY_AGAIN_LATER';
  const id = issue(busy);
  for (let i = 0; i < 5; i += 1) await assert.rejects(busy.sponsor.payFee(payment(busy.config, id), payer.publicKey(), id), { status: 502 }); // never sent, never counted
});

test('accountSigners: own key, other signers and medium threshold as the network has them', async () => {
  const { chain, server } = setup();
  const [a, b] = [newKey(), newKey()];
  assert.equal(await chain.accountSigners(a.publicKey()), null);
  const entry = (master, medium) => ({
    thresholds: new xdr.Thresholds(Uint8Array.from([master, 0, medium, 0])),
    signers: [new xdr.Signer({ key: xdr.SignerKey.signerKeyTypeEd25519(b.rawPublicKey()), weight: 3 })],
  });
  server.getLedgerEntries = async () => ({ entries: [{ val: { type: 'account', value: entry(0, 2) } }] });
  assert.deepEqual(await chain.accountSigners(a.publicKey()), { signers: [{ key: b.publicKey(), weight: 3 }], threshold: 2 });
  server.getLedgerEntries = async () => ({ entries: [{ val: { type: 'account', value: entry(1, 0) } }] });
  assert.equal((await chain.accountSigners(a.publicKey())).signers.length, 2);
});

test('sponsored payment: one client cannot use up the budget of everybody', async () => {
  const s = setup({ sponsoredFeesPerClient: 2 });
  s.server.question = { payer: payer.publicKey(), amount: PRICE, status: 'Pending', createdAt: 1 };
  const pay = (kp, client, timeout) => {
    s.server.accounts.add(kp.publicKey());
    const id = s.oracle.issue({ question: 'q', options: null, payer: kp.publicKey() }).questionId;
    return s.sponsor.payFee(payment(s.config, id, { from: kp, timeout }), kp.publicKey(), id, client);
  };
  await pay(newKey(), 'a');
  await pay(newKey(), 'a');
  await assert.rejects(pay(newKey(), 'a'), { status: 429, code: 'fee_cap' }); // a new address does not help
  await pay(newKey(), 'b');
  s.server.sendStatus = 'TRY_AGAIN_LATER';
  await assert.rejects(pay(newKey(), 'b'), { status: 502 }); // cost nothing, so it is not counted
  s.server.sendStatus = 'PENDING';
  await pay(newKey(), 'b');
  s.advance(86_400_001);
  await pay(newKey(), 'a', 86_400 + 60);
});

test('low balance: reserves do not count, both accounts are checked, and failures are not alarms', async () => {
  const s = setup({ lowBalanceXlm: 100, sponsor: newKey() });
  const seen = [];
  const log = { error: (event, d) => seen.push([event, d.address, d.spendableXlm]), warn: (event) => seen.push([event]) };
  const check = createBalanceCheck({ config: s.config, chain: s.chain, log });
  const [platform, sponsor] = [s.config.platform.publicKey(), s.config.sponsor.publicKey()];
  const entry = (xlm, sponsoring) => ({ val: { type: 'account', value: {
    balance: BigInt(xlm) * 10_000_000n, numSubEntries: 1,
    ext: { type: 'v1', value: { liabilities: { selling: 0n, buying: 0n }, ext: { type: 'v2', value: { numSponsoring: sponsoring, numSponsored: 0 } } } },
  } } });
  let replies = [entry(1000, 0), entry(200, 300)]; // 200 XLM, but 151.5 of them are reserves
  s.server.getLedgerEntries = async () => ({ entries: [replies.shift()] });
  await check();
  assert.deepEqual(seen.splice(0), [['low_balance', sponsor, 48.5]]);
  replies = [entry(50, 0), entry(1000, 0)];
  await check();
  assert.deepEqual(seen.splice(0), [['low_balance', platform, 48.5]]);
  s.server.getLedgerEntries = async () => { throw new Error('rpc down'); };
  await check();
  assert.deepEqual(seen, [['balance_check_failed'], ['balance_check_failed']]);
});

test('sponsored payment: the estimate may move a little while the payer signs', async () => {
  const s = setup();
  s.server.accounts.add(payer.publicKey());
  s.server.question = { payer: payer.publicKey(), amount: PRICE, status: 'Pending', createdAt: 1 };
  const id = issue(s);
  await s.sponsor.payFee(payment(s.config, id, { resources: [985, 100, 100], resourceFee: 49_100n }), payer.publicKey(), id);
  assert.equal(s.server.sent.length, 1);
});
