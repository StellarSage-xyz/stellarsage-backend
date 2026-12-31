import { Account, Address, Asset, BASE_FEE, Contract, Keypair, nativeToScVal, Operation, rpc, scValToNative, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { createQueue } from './queue.js';

export const u64Arg = (v) => nativeToScVal(BigInt(v), { type: 'u64' });
export const i128Arg = (v) => nativeToScVal(BigInt(v), { type: 'i128' });
export const addressArg = (a) => new Address(a).toScVal();
const vecOfAddresses = (addrs) => xdr.ScVal.scvVec(addrs.map(addressArg));

const SETTLEMENT_FEE = '10000'; // inclusion fee bid in stroops: 0.001 XLM, to get through a busy ledger
const SETTLEMENT_TIMEOUT_S = 60;
const SEND_TIMEOUT_MS = 15_000;
const READ_TIMEOUT_MS = 6_000;
const READ_ATTEMPTS = 3;
const TRUSTLINE_AUTHORIZED = 1;
const BASE_RESERVE = 5_000_000n; // 0.5 XLM
const QUESTION_NOT_FOUND = /Error\(Contract, #5\)/;

// `sent` is false only when the network certainly never accepted the transaction.
export class TxError extends Error {
  constructor(message, { sent, code = null }) {
    super(message);
    this.sent = sent;
    this.code = code; // Stellar result code, for example txBadSeq
  }
}

function withTimeout(promise, ms, what) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

export const sorobanDataOf = (tx) => {
  const ext = tx.toEnvelope().value.tx.ext;
  return ext.type === 'sorobanData' ? ext.value : null;
};

// The payer's client simulated a little earlier: the fee estimate rises by about a stroop per ledger,
// and the instructions move with the contract's state. 2% covers minutes of that. It cannot be used to
// make payments fail at our expense: on testnet they still went through with 5% less.
function enoughResources(declared, needed) {
  if (!declared) return false;
  const enough = (have, want) => BigInt(have) >= BigInt(want);
  const nearly = (have, want) => BigInt(have) * 100n >= BigInt(want) * 98n;
  const [d, n] = [declared.resources, needed.resources];
  const keys = (list) => list.map((k) => k.toXDR('base64'));
  const write = new Set(keys(d.footprint.readWrite));
  const read = new Set([...keys(d.footprint.readOnly), ...write]);
  return nearly(d.instructions, n.instructions) && enough(d.writeBytes, n.writeBytes)
    && enough(d.diskReadBytes, n.diskReadBytes) && nearly(declared.resourceFee, needed.resourceFee)
    && keys(n.footprint.readWrite).every((k) => write.has(k)) && keys(n.footprint.readOnly).every((k) => read.has(k));
}

// The only module that talks to the network. `server` is an rpc.Server, replaced by a fake in tests.
export function createChain(config, { server, pollMs = 1500, readTimeoutMs = READ_TIMEOUT_MS, retryDelayMs = 250, now = Date.now } = {}) {
  server ??= new rpc.Server(config.rpcUrl, { allowHttp: config.rpcUrl.startsWith('http://') });

  // For calls that change nothing. Retries timeouts and transport errors, not answers: JSON-RPC
  // errors arrive as plain objects, and a contract that refuses says HostError.
  async function read(method, ...args) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await withTimeout(server[method](...args), readTimeoutMs, method);
      } catch (e) {
        if (attempt >= READ_ATTEMPTS || !(e instanceof Error) || e.message.includes('HostError')) throw e;
        await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
      }
    }
  }
  const usdc = new Asset(config.usdcCode, config.usdcIssuer);

  const queues = new Map();
  const queueFor = (address) => {
    if (!queues.has(address)) queues.set(address, createQueue());
    return queues.get(address);
  };

  // SUCCESS | FAILED | EXPIRED (can never be applied) | UNKNOWN (could still be applied, or RPC is down).
  async function outcome(hash, maxTime, { waitMs = 0 } = {}) {
    const deadline = now() + waitMs;
    for (;;) {
      try {
        const r = await read('getTransaction', hash);
        if (r.status === 'SUCCESS' || r.status === 'FAILED') return r.status;
        // Judged by ledger time, not our clock: a later ledger cannot include it any more.
        if (Number(r.latestLedgerCloseTime) > maxTime) return 'EXPIRED';
      } catch { /* RPC hiccup: ask again until the deadline */ }
      if (now() >= deadline) return 'UNKNOWN';
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  // Sends a signed transaction and waits until its fate is known.
  async function sendAndConfirm(tx, maxTime) {
    const hash = Buffer.from(tx.hash()).toString('hex');
    let sent;
    try {
      // Once only: after a lost reply the transaction may already be on its way.
      sent = await withTimeout(server.sendTransaction(tx), SEND_TIMEOUT_MS, 'sendTransaction');
    } catch { /* may or may not have arrived: find out below */ }
    if (sent?.status === 'ERROR') {
      const code = sent.errorResult?.result?.type ?? null;
      throw new TxError(`network rejected transaction ${hash} (${code ?? 'no code'})`, { sent: false, code });
    }
    if (sent?.status === 'TRY_AGAIN_LATER') {
      throw new TxError(`network is busy, transaction ${hash} not accepted`, { sent: false, code: 'tryAgainLater' });
    }
    const waitMs = Math.max(0, maxTime * 1000 - now()) + 30_000;
    const status = await outcome(hash, maxTime, { waitMs });
    if (status === 'SUCCESS') return hash;
    throw new TxError(`transaction ${hash} ${status.toLowerCase()}`, { sent: status !== 'EXPIRED', code: status });
  }

  async function simulateRead(method, args) {
    // Reads need no real sequence number, so no account lookup.
    const tx = new TransactionBuilder(new Account(config.platform.publicKey(), '0'), { fee: BASE_FEE, networkPassphrase: config.networkPassphrase })
      .addOperation(new Contract(config.contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    return read('simulateTransaction', tx);
  }

  // Admin call on the escrow contract. `onSigned` runs before the transaction can reach the network.
  const invokeAsAdmin = (method, args, onSigned) => queueFor(config.platform.publicKey()).run(async () => {
    const account = await read('getAccount', config.platform.publicKey());
    const built = new TransactionBuilder(account, { fee: SETTLEMENT_FEE, networkPassphrase: config.networkPassphrase })
      .addOperation(new Contract(config.contractId).call(method, ...args))
      .setTimeout(SETTLEMENT_TIMEOUT_S)
      .build();
    const tx = await read('prepareTransaction', built);
    tx.sign(config.platform);
    const maxTime = Number(tx.timeBounds.maxTime);
    onSigned?.({ hash: Buffer.from(tx.hash()).toString('hex'), maxTime });
    return sendAndConfirm(tx, maxTime);
  });

  return {
    // null when there is no such question. Throws when the answer is not known.
    async getQuestion(payer, questionId) {
      const sim = await simulateRead('get_question', [addressArg(payer), u64Arg(questionId)]);
      if (rpc.Api.isSimulationError(sim)) {
        if (QUESTION_NOT_FOUND.test(sim.error)) return null;
        throw new Error('get_question simulation failed');
      }
      const q = scValToNative(sim.result.retval);
      return {
        payer: q.payer,
        amount: BigInt(q.amount),
        status: Array.isArray(q.status) ? q.status[0] : q.status,
        ageLedgers: Number(sim.latestLedger) - Number(q.created_at),
      };
    },

    resolve: (payer, questionId, workers, onSigned) =>
      invokeAsAdmin('resolve', [addressArg(payer), u64Arg(questionId), vecOfAddresses(workers)], onSigned),
    refund: (payer, questionId, onSigned) =>
      invokeAsAdmin('refund', [addressArg(payer), u64Arg(questionId)], onSigned),

    outcome,

    // {exists, trustline, payable}. Payable: authorized, with room to receive a full payout. Throws when RPC is down.
    async usdcStatus(address) {
      const accountId = Keypair.fromPublicKey(address).xdrAccountId();
      const { entries } = await read('getLedgerEntries',
        xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })),
        xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId, asset: usdc.toTrustLineXdrObject() })));
      const line = entries.find((e) => e.val.type === 'trustline')?.val.value;
      const buying = line?.ext?.type === 'v1' ? BigInt(line.ext.value.liabilities.buying) : 0n;
      return {
        exists: entries.some((e) => e.val.type === 'account'),
        trustline: Boolean(line),
        payable: Boolean(line) && (line.flags & TRUSTLINE_AUTHORIZED) !== 0
          && BigInt(line.limit) - BigInt(line.balance) - buying >= config.priceStroops,
      };
    },

    // Who can sign for an account: {signers: [{key, weight}], threshold} with the medium threshold, or null if it does not exist.
    async accountSigners(address) {
      const accountId = Keypair.fromPublicKey(address).xdrAccountId();
      const { entries } = await read('getLedgerEntries', xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })));
      const account = entries.find((e) => e.val.type === 'account')?.val.value;
      if (!account) return null;
      const [master, , medium] = account.thresholds.value;
      const signers = [{ key: address, weight: master }, ...account.signers
        .filter((s) => s.key.type === 'signerKeyTypeEd25519')
        .map((s) => ({ key: StrKey.encodeEd25519PublicKey(s.key.ed25519.value), weight: s.weight }))];
      return { signers: signers.filter((s) => s.weight > 0), threshold: medium };
    },

    // XLM the account can spend: its balance without the reserves it has to keep. 0 if it does not exist.
    async spendableXlm(address) {
      const accountId = Keypair.fromPublicKey(address).xdrAccountId();
      const { entries } = await read('getLedgerEntries', xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })));
      const account = entries.find((e) => e.val.type === 'account')?.val.value;
      if (!account) return 0;
      const v1 = account.ext?.type === 'v1' ? account.ext.value : null;
      const v2 = v1?.ext?.type === 'v2' ? v1.ext.value : null;
      const reserves = 2 + account.numSubEntries + (v2?.numSponsoring ?? 0) - (v2?.numSponsored ?? 0);
      const stroops = BigInt(account.balance) - BigInt(reserves) * BASE_RESERVE - BigInt(v1?.liabilities.selling ?? 0);
      return stroops > 0n ? Number(stroops) / 1e7 : 0;
    },

    accountFor: (address) => read('getAccount', address),
    // Would this signed Soroban transaction succeed right now, with the resources it declares?
    // Simulation alone ignores the declared ones, and too few make it fail on-chain, for a fee.
    async wouldSucceed(tx) {
      // The payer's client simulated the bare call. With signatures and auth the numbers come out a
      // little higher, so what it declares is compared with the same bare call.
      const bare = new TransactionBuilder(new Account(tx.source, '0'), { fee: BASE_FEE, networkPassphrase: config.networkPassphrase, timebounds: tx.timeBounds })
        .addOperation(Operation.invokeHostFunction({ func: tx.operations[0].func, auth: [] }))
        .build();
      const [signed, plain] = await Promise.all([read('simulateTransaction', tx), read('simulateTransaction', bare)]);
      if (rpc.Api.isSimulationError(signed) || rpc.Api.isSimulationError(plain)) return false;
      return enoughResources(sorobanDataOf(tx), plain.transactionData.build());
    },
    sendAndConfirm,
    runFor: (address, job) => queueFor(address).run(job),
    idle: () => Promise.all([...queues.values()].map((q) => q.idle())),
  };
}
