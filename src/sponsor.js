import { Asset, Contract, Keypair, Operation, StrKey, TransactionBuilder } from '@stellar/stellar-sdk';
import { ApiError } from './errors.js';
import { addressArg, i128Arg, sorobanDataOf, u64Arg } from './chain.js';

const ONBOARD_FEE = '10000'; // stroops per operation
const ONBOARD_TIMEOUT_S = 300;
const FEE_BUMP_MAX = 2_000_000n; // 0.2 XLM: the most one sponsored payment can cost us, resources included
const FEE_BUMP_BASE = 10_000n; // inclusion fee bid per operation, stroops
const FEE_TRIES_PER_QUESTION = 3;
const READY_CACHE_MS = 600_000;
const DAY = 86_400_000;

const invalid = (message) => new ApiError(400, 'invalid_transaction', message);
const unavailable = (e) => (e instanceof ApiError ? e : new ApiError(503, 'network_unavailable', 'could not read from the network, try again shortly', { retryAfter: 5 }));
const stale = () => new ApiError(409, 'stale_sequence', 'this transaction is out of date: build and sign a new one');

export function createSponsor({ config, store, chain, oracle, log, now = Date.now }) {
  const { sponsor, networkPassphrase } = config;
  const usdc = new Asset(config.usdcCode, config.usdcIssuer);
  const ready = new Map(); // address -> cached until; only positive answers
  const paying = new Set();

  const requireAddress = (address) => {
    if (!StrKey.isValidEd25519PublicKey(address)) throw new ApiError(400, 'invalid_request', 'address must be a Stellar address (G...)');
  };
  const parse = (signedXdr) => {
    try {
      return TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
    } catch {
      throw invalid('not a valid transaction');
    }
  };
  const unusable = () => new ApiError(403, 'trustline_unusable', 'this account\'s USDC trustline is frozen or full: it cannot receive a payout');
  const capReached = () => new ApiError(429, 'onboarding_cap', 'the daily limit of sponsored accounts is reached, try again tomorrow', { retryAfter: 3600 });

  const feeCap = () => new ApiError(429, 'fee_cap', 'the limit of sponsored payments is reached: pay the network fee yourself or try again tomorrow', { retryAfter: 3600 });

  // Sponsored fees per client in the last 24 hours, in memory only: client addresses are never stored.
  const feesBy = new Map(); // client -> [{slot, at}]
  const feesOf = (client) => (feesBy.get(client) ?? []).filter((f) => f.at > now() - DAY);
  function bookFee(client, slot) {
    for (const key of [...feesBy.keys()]) if (!feesOf(key).length) feesBy.delete(key);
    feesBy.set(client, [...feesOf(client), { slot, at: now() }]);
  }

  // Simulation does not look at signatures, so without this anyone could use up a payer's tries.
  async function signedBy(tx, address) {
    if (!tx.signatures.length) return false;
    const account = await chain.accountSigners(address);
    if (!account) return false;
    const signed = (key) => tx.signatures.some((s) => Keypair.fromPublicKey(key).verify(tx.hash(), s.signature.toBytes()));
    const weight = account.signers.filter((s) => signed(s.key)).reduce((sum, s) => sum + s.weight, 0);
    return weight >= Math.max(1, account.threshold);
  }

  // The one transaction shape the sponsor signs. Used both to build it and to check it.
  function onboardingTx(address, { createAccount, sequence, maxTime }) {
    const source = { accountId: () => sponsor.publicKey(), sequenceNumber: () => (BigInt(sequence) - 1n).toString(), incrementSequenceNumber() {} };
    const b = new TransactionBuilder(source, { fee: ONBOARD_FEE, networkPassphrase, timebounds: { minTime: 0, maxTime } })
      .addOperation(Operation.beginSponsoringFutureReserves({ sponsoredId: address }));
    if (createAccount) b.addOperation(Operation.createAccount({ destination: address, startingBalance: '0' }));
    return b
      .addOperation(Operation.changeTrust({ asset: usdc, source: address }))
      .addOperation(Operation.endSponsoringFutureReserves({ source: address }))
      .build();
  }

  return {
    // Can this address be paid in USDC? False without a trustline. Throws when it has one that
    // cannot take a payout, or when the network cannot be read.
    async isReady(address) {
      if (ready.get(address) > now()) return true;
      ready.delete(address);
      const status = await chain.usdcStatus(address);
      if (!status.trustline) return false;
      if (!status.payable) throw unusable();
      if (ready.size >= 10_000) ready.clear();
      ready.set(address, now() + READY_CACHE_MS);
      return true;
    },

    async buildOnboarding(address) {
      requireAddress(address);
      if (store.onboardingsToday(now()) >= config.onboardDailyCap) throw capReached();
      const [status, account] = await Promise.all([chain.usdcStatus(address), chain.accountFor(sponsor.publicKey())])
        .catch((e) => {
          log.warn('onboarding_build_failed', { address, error: e.message });
          throw unavailable(e);
        });
      if (status.trustline && !status.payable) throw unusable();
      if (status.trustline) throw new ApiError(409, 'already_onboarded', 'this account already has a USDC trustline');
      return onboardingTx(address, {
        createAccount: !status.exists,
        sequence: BigInt(account.sequenceNumber()) + 1n,
        maxTime: Math.floor(now() / 1000) + ONBOARD_TIMEOUT_S,
      }).toXDR();
    },

    async submitOnboarding(signedXdr) {
      const tx = parse(signedXdr);
      if (tx.innerTransaction) throw invalid('fee-bump transactions are not accepted');
      const address = tx.operations[0]?.sponsoredId;
      const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
      const shape = invalid('transaction is not a StellarSage onboarding transaction');
      if (!StrKey.isValidEd25519PublicKey(address) || address === sponsor.publicKey() || address === config.platform.publicKey()) throw shape;
      const nowS = Math.floor(now() / 1000);
      if (!Number.isSafeInteger(maxTime) || maxTime <= 0 || maxTime > nowS + ONBOARD_TIMEOUT_S + 5) throw shape;
      // Rebuild it and compare hashes: any difference in operations, sources, order, fee,
      // memo or preconditions gives another hash, so nothing else can be co-signed.
      const expected = onboardingTx(address, { createAccount: tx.operations.length === 4, sequence: tx.sequence, maxTime });
      if (!Buffer.from(expected.hash()).equals(Buffer.from(tx.hash()))) throw shape;
      if (tx.signatures.length !== 1 || !Keypair.fromPublicKey(address).verify(tx.hash(), tx.signatures[0].signature.toBytes())) {
        throw invalid('transaction must be signed by the account being onboarded, and nobody else');
      }

      return chain.runFor(sponsor.publicKey(), async () => {
        if (maxTime <= Math.floor(now() / 1000)) throw stale();
        const account = await chain.accountFor(sponsor.publicKey()).catch((e) => { throw unavailable(e); });
        if (BigInt(tx.sequence) !== BigInt(account.sequenceNumber()) + 1n) throw stale();
        const slot = store.reserveOnboarding(address, config.onboardDailyCap, now());
        if (slot === null) throw capReached();
        tx.sign(sponsor);
        try {
          const hash = await chain.sendAndConfirm(tx, maxTime);
          ready.set(address, now() + READY_CACHE_MS);
          log.info('onboarded', { address, tx: hash });
          return hash;
        } catch (e) {
          log.warn('onboarding_failed', { address, error: e.message });
          // FAILED and UNKNOWN keep the slot: the first cost a fee, the second may still land.
          if (e.sent === false) store.releaseOnboarding(slot);
          if (['txBadSeq', 'txTooLate', 'EXPIRED'].includes(e.code)) throw stale();
          throw new ApiError(502, 'network_error', 'the network did not accept the transaction, try again');
        }
      });
    },

    // Pays the network fee for a signed submit() of a question this service issued to this payer.
    // The fee source of a fee-bump does not use up a sequence number, so this needs no queue.
    async payFee(signedXdr, payer, questionId, client = null) {
      requireAddress(payer);
      if (!oracle.isPayable(questionId, payer)) throw new ApiError(400, 'not_payable', 'unknown, expired or already paid question for this payer');
      const inner = parse(signedXdr);
      if (inner.innerTransaction) throw invalid('already a fee-bump transaction');
      const [op] = inner.operations;
      if (inner.operations.length !== 1 || op.type !== 'invokeHostFunction') throw invalid('must contain exactly one contract call');
      if (inner.source !== payer || (op.source && op.source !== payer)) throw invalid('the payer must be the source of the transaction');
      // Compare the call itself (contract, method, arguments); footprint and auth come from simulation.
      const expected = Operation.fromXDRObject(new Contract(config.contractId)
        .call('submit', addressArg(payer), u64Arg(questionId), i128Arg(config.priceStroops)));
      if (op.func.toXDR('base64') !== expected.func.toXDR('base64')) throw invalid('transaction is not the expected submit() call');
      const resourceFee = BigInt(sorobanDataOf(inner)?.resourceFee ?? 0);
      const inclusion = BigInt(inner.fee) - resourceFee;
      const base = inclusion > FEE_BUMP_BASE ? inclusion : FEE_BUMP_BASE;
      // What the network can charge for the fee bump: two operations' worth of base fee, plus the resources.
      if (inclusion < 0n || base * 2n + resourceFee > FEE_BUMP_MAX) throw invalid('network fee too high to sponsor');
      const maxTime = Number(inner.timeBounds?.maxTime ?? 0);
      const nowS = Math.floor(now() / 1000);
      if (maxTime <= nowS || maxTime > nowS + 900) throw invalid('transaction must expire within 15 minutes');

      if (paying.has(questionId)) throw new ApiError(409, 'payment_in_progress', 'a payment for this question is already being sent');
      paying.add(questionId);
      let slot = null;
      try {
        if (!(await signedBy(inner, payer))) throw invalid('the transaction must be signed by the payer');
        // A transaction that fails on-chain still costs us the fee.
        if (!(await chain.wouldSucceed(inner))) throw new ApiError(400, 'payment_would_fail', 'the payment would fail: check the USDC balance');
        const bump = TransactionBuilder.buildFeeBumpTransaction(config.platform, base.toString(), inner, networkPassphrase);
        if (BigInt(bump.fee) > FEE_BUMP_MAX) throw invalid('network fee too high to sponsor');
        if (client !== null && feesOf(client).length >= config.sponsoredFeesPerClient) throw feeCap();
        slot = store.reserveFee({
          questionId, payer, now: now(), perQuestion: FEE_TRIES_PER_QUESTION, perPayer: config.sponsoredFeesPerPayer, total: config.sponsoredFeesDailyCap,
        });
        if (slot === null) throw feeCap();
        if (client !== null) bookFee(client, slot);
        const used = store.feesToday(now());
        if (used >= config.sponsoredFeesDailyCap * 0.8) log.warn('sponsored_fees_nearly_used_up', { used, cap: config.sponsoredFeesDailyCap });
        bump.sign(config.platform);
        const hash = await chain.sendAndConfirm(bump, maxTime);
        log.info('payment_sponsored', { questionId, payer, tx: hash });
        return hash;
      } catch (e) {
        if (e instanceof ApiError) throw e;
        if (slot !== null && e.sent === false) { // never reached the network, cost nothing
          store.releaseFee(slot);
          if (client !== null) feesBy.set(client, feesOf(client).filter((f) => f.slot !== slot));
        }
        log.warn('payment_failed', { questionId, error: e.message });
        throw new ApiError(502, 'network_error', 'the payment was not confirmed: check the question before you pay again');
      } finally {
        paying.delete(questionId);
      }
    },
  };
}
