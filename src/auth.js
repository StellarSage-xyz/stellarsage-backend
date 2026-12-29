import crypto from 'node:crypto';
import { Keypair, StrKey, WebAuth } from '@stellar/stellar-sdk';
import { ApiError } from './errors.js';
import { newToken, hashToken } from './tokens.js';

const CHALLENGE_TTL_S = 300;

// SEP-10 login. An existing account must sign with enough weight for its medium threshold, so a key
// its owner has disabled is refused. An account that does not exist yet signs with its own key.
export function createAuth({ config, store, chain, log, now = Date.now }) {
  // A separate key, derived so it survives restarts: the platform key signs only its own transactions.
  const seed = crypto.createHmac('sha256', config.platform.secret()).update('stellarsage web auth v1').digest();
  const server = Keypair.fromRawEd25519Seed(seed);
  const domain = config.homeDomain;

  return {
    challenge(address) {
      if (!StrKey.isValidEd25519PublicKey(address)) throw new ApiError(400, 'invalid_request', 'address must be a Stellar address (G...)');
      const transaction = WebAuth.buildChallengeTx(server, address, domain, CHALLENGE_TTL_S, config.networkPassphrase, domain);
      return { transaction, networkPassphrase: config.networkPassphrase };
    },

    async login(signedXdr) {
      const denied = () => new ApiError(401, 'invalid_challenge', 'the login challenge is invalid, expired or already used');
      let tx;
      let address;
      try {
        ({ tx, clientAccountID: address } = WebAuth.readChallengeTx(signedXdr, server.publicKey(), config.networkPassphrase, domain, domain));
      } catch {
        throw denied();
      }
      const expires = Number(tx.timeBounds.maxTime) * 1000; // the SDK allows five extra minutes, we do not
      if (now() >= expires) throw denied();
      let account;
      try {
        account = await chain.accountSigners(address);
      } catch (e) {
        log.warn('login_check_failed', { address, error: e.message });
        throw new ApiError(503, 'network_unavailable', 'could not check the account on the network, try again shortly', { retryAfter: 5 });
      }
      const { signers, threshold } = account ?? { signers: [{ key: address, weight: 1 }], threshold: 1 };
      try {
        WebAuth.verifyChallengeTxThreshold(signedXdr, server.publicKey(), config.networkPassphrase, Math.max(1, threshold), signers, domain, domain);
      } catch {
        throw denied();
      }
      if (!store.useChallenge(Buffer.from(tx.hash()).toString('hex'), expires + 10 * 60_000)) throw denied();

      const token = newToken();
      const expiresAt = now() + config.sessionTtlMs;
      store.insertSession({ tokenHash: hashToken(token), address, expiresAt });
      log.info('login', { address });
      return { token, address, expiresAt: new Date(expiresAt).toISOString() };
    },

    // The address behind a session token, or null.
    session: (token) => (token ? store.getSession(hashToken(token), now())?.address ?? null : null),
    logout: (token) => { if (token) store.deleteSession(hashToken(token)); },
  };
}
