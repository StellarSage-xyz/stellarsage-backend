import { Account, Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { loadConfig } from '../../src/config.js';
import { openStore } from '../../src/store.js';
import { createDispatcher } from '../../src/dispatch.js';
import { createReconciler } from '../../src/reconcile.js';
import { createOracle } from '../../src/oracle.js';
import { createAuth } from '../../src/auth.js';
import { createSponsor } from '../../src/sponsor.js';
import { createApp } from '../../src/app.js';
import { silentLog } from '../../src/log.js';

export const CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
export const PRICE = 2_500_000n;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const newKey = () => Keypair.random();

export async function until(check, what = 'condition', ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

export function testConfig(over = {}, env = {}) {
  const config = loadConfig({ ORACLE_CONTRACT_ID: CONTRACT, PLATFORM_SECRET: Keypair.random().secret(), ...env });
  return { ...config, quorumTimeoutMs: 80, settlementRetryMs: 5, dataDir: ':memory:', ...over };
}

// The escrow contract and the network, in memory. `script` queues what the next settlement
// calls do: 'ok' (default), 'reject' (never sent), 'fail' (failed on-chain), 'lost' (applied,
// but the reply was lost).
export function fakeChain() {
  const escrow = new Map();
  const key = (payer, id) => `${payer}/${id}`;
  const c = {
    calls: [], script: [], txs: new Map(), unpayable: new Set(), noTrustline: new Set(), readsFail: 0,
    pay(payer, id, { amount = PRICE, status = 'Pending', ageLedgers = 1 } = {}) { escrow.set(key(payer, id), { payer, amount, status, ageLedgers }); },
    async getQuestion(payer, id) {
      if (c.readsFail > 0) { c.readsFail -= 1; throw new Error('rpc down'); }
      const q = escrow.get(key(payer, id));
      return q ? { ...q } : null;
    },
    async settle(method, payer, id, workers, onSigned) {
      const hash = `${method}-${c.calls.length + 1}`;
      c.calls.push({ method, payer, id, workers });
      await sleep(1);
      const step = c.script.shift() ?? 'ok';
      if (step === 'reject') throw new Error('simulation failed');
      onSigned({ hash, maxTime: Math.floor(Date.now() / 1000) + 60 });
      if (step === 'fail') { c.txs.set(hash, 'FAILED'); throw new Error('tx failed'); }
      const q = escrow.get(key(payer, id));
      if (q?.status !== 'Pending') { c.txs.set(hash, 'FAILED'); throw new Error('HostError: Error(Contract, #6)'); }
      q.status = method === 'resolve' ? 'Resolved' : 'Refunded';
      c.txs.set(hash, 'SUCCESS');
      if (step === 'lost') throw new Error('poll timed out');
      return hash;
    },
    resolve: (payer, id, workers, onSigned) => c.settle('resolve', payer, id, workers, onSigned),
    refund: (payer, id, onSigned) => c.settle('refund', payer, id, null, onSigned),
    outcome: async (hash) => c.txs.get(hash) ?? 'EXPIRED',
    usdcStatus: async (a) => ({ exists: !c.noTrustline.has(a), trustline: !c.noTrustline.has(a), payable: !c.unpayable.has(a) && !c.noTrustline.has(a) }),
    accountFor: async (a) => new Account(a, '100'),
    signers: new Map(), // address -> {signers, threshold}; others do not exist on the network
    accountSigners: async (a) => c.signers.get(a) ?? null,
    settlements: () => c.calls.map((x) => x.method),
  };
  return c;
}

export function makeService({ config = testConfig(), chain = fakeChain(), store = openStore(config.dataDir), now = Date.now, log = silentLog, reconcile } = {}) {
  const dispatcher = createDispatcher({ maxStreams: config.maxStreams, onAnswer: store.insertAnswer, now });
  const oracle = createOracle({ config, store, chain, dispatcher, reconcile: reconcile ?? createReconciler(config), log, now });
  const auth = createAuth({ config, store, chain, log, now });
  const sponsor = createSponsor({ config, store, chain, oracle, log, now });
  return { config, chain, store, dispatcher, oracle, auth, sponsor, log, now };
}

export function signXdr(xdr, kp, config) {
  const tx = TransactionBuilder.fromXDR(xdr, config.networkPassphrase);
  tx.sign(kp);
  return tx.toXDR();
}

export async function serve(t, options = {}) {
  const s = makeService(options);
  const app = createApp({ ...s, keepAliveMs: options.keepAliveMs });
  const server = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });

  const request = async (method, path, { body, token, headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, text, body: json };
  };
  const get = (path, o) => request('GET', path, o);
  const post = (path, o) => request('POST', path, o);

  return {
    ...s, base, get, post,
    async login(kp) {
      const { body } = await get(`/auth/challenge?address=${kp.publicKey()}`);
      return (await post('/auth/token', { body: { transaction: signXdr(body.transaction, kp, s.config) } })).body.token;
    },
    ask: async (kp, extra = {}) => (await post('/oracle', { body: { question: 'Capital of France?', payer: kp.publicKey(), ...extra } })).body,
    claim: (q, headers = {}) => post('/oracle', { token: q.accessToken, headers: { 'X-Question-Id': q.questionId, ...headers } }),
    // Reads the event stream with fetch, like the web app does.
    async stream(token) {
      const abort = new AbortController();
      t.after(() => abort.abort());
      const res = await fetch(`${base}/app/events`, { headers: { Authorization: `Bearer ${token}` }, signal: abort.signal });
      if (res.status !== 200) return { status: res.status, body: await res.json() };
      const out = { status: 200, headers: res.headers, events: [], raw: '', ended: false, close: () => abort.abort() };
      (async () => {
        let rest = '';
        const decoder = new TextDecoder();
        for await (const chunk of res.body) {
          const text = decoder.decode(chunk, { stream: true });
          out.raw += text;
          rest += text;
          const parts = rest.split('\n\n');
          rest = parts.pop();
          for (const p of parts) {
            const m = /^event: (.*)\ndata: (.*)$/.exec(p);
            if (m) out.events.push({ event: m[1], data: JSON.parse(m[2]) });
          }
        }
        out.ended = true;
      })().catch(() => { out.ended = true; });
      out.wait = (event) => until(() => out.events.find((e) => e.event === event)?.data, `event ${event}`);
      return out;
    },
  };
}
