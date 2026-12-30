import { Account, Asset, SorobanDataBuilder, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';

const buying = (n) => xdr.TrustLineEntryExt.v1(new xdr.TrustLineEntryV1({
  liabilities: new xdr.Liabilities({ buying: n, selling: 0n }), ext: xdr.TrustLineEntryV1Ext.v0(),
}));

// Stands in for rpc.Server with real XDR in and out. Assign methods to change its behaviour.
export function fakeRpc(config) {
  const usdc = new Asset(config.usdcCode, config.usdcIssuer);
  const s = {
    sent: [], sequence: 100n, accounts: new Set(), trustlines: new Map(), question: null, simError: null,
    sendStatus: 'PENDING', txStatus: 'SUCCESS', closeTime: () => Math.floor(Date.now() / 1000),
    async getAccount(address) { return new Account(address, s.sequence.toString()); },
    async getLedgerEntries(...keys) {
      const entries = [];
      for (const key of keys) {
        const address = StrKey.encodeEd25519PublicKey(key.value.accountId.ed25519.value);
        if (key.type === 'account' && s.accounts.has(address)) entries.push({ val: { type: 'account', value: { thresholds: { value: [1, 0, 0, 0] }, signers: [] } } });
        const line = s.trustlines.get(address);
        if (key.type === 'trustline' && line) {
          const value = new xdr.TrustLineEntry({
            accountId: key.value.accountId, asset: usdc.toTrustLineXdrObject(), balance: line.balance ?? 0n, limit: line.limit ?? 9_223_372_036_854_775_807n,
            flags: line.flags ?? 1, ext: line.buying ? buying(line.buying) : xdr.TrustLineEntryExt.v0(),
          });
          entries.push({ val: { type: 'trustline', value } });
        }
      }
      return { entries };
    },
    async simulateTransaction(tx) {
      if (s.simError) return { error: s.simError, latestLedger: 1000 };
      const q = s.question;
      const more = tx.signatures.length ? 1 : 0; // as measured on testnet: a signed transaction needs slightly more
      return {
        latestLedger: 1000,
        transactionData: new SorobanDataBuilder().setResources(1000 + 4 * more, 100, 100).setResourceFee(50_000n + BigInt(more)),
        result: {
          retval: xdr.ScVal.scvMap([
            ['amount', nativeToScVal(q.amount, { type: 'i128' })],
            ['created_at', nativeToScVal(q.createdAt, { type: 'u32' })],
            ['payer', nativeToScVal(q.payer, { type: 'address' })],
            ['status', xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(q.status)])],
          ].map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val }))),
          auth: [],
        },
      };
    },
    async prepareTransaction(tx) { return tx; },
    async sendTransaction(tx) {
      s.sent.push(tx);
      if (s.sendStatus === 'PENDING') s.sequence += 1n;
      return { status: s.sendStatus, hash: 'x', errorResult: s.errorResult };
    },
    async getTransaction() { return { status: s.txStatus, latestLedgerCloseTime: s.closeTime() }; },
  };
  return s;
}

