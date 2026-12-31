import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_WORKERS = 20; // the contract rejects resolve() with more

// Reads every setting from `env` and throws one error listing everything that is wrong.
// Messages name variables, never values, so a mistyped secret is not printed.
export function loadConfig(env) {
  const problems = [];
  const str = (key, fallback = '') => (env[key]?.trim() || fallback);
  const num = (key, fallback, { min, max = Number.MAX_SAFE_INTEGER, integer = true }) => {
    const raw = str(key);
    const value = raw === '' ? fallback : Number(raw);
    if (!Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
      problems.push(`${key} must be ${integer ? 'a whole number' : 'a number'} from ${min} to ${max}`);
    }
    return value;
  };
  const url = (key, fallback) => {
    const value = str(key, fallback);
    const parsed = URL.canParse(value) ? new URL(value) : null;
    const local = parsed && ['localhost', '127.0.0.1'].includes(parsed.hostname);
    if (!parsed || !(parsed.protocol === 'https:' || (local && parsed.protocol === 'http:'))) {
      problems.push(`${key} must be an https URL`);
    }
    return value;
  };
  const secret = (key, required) => {
    const value = str(key);
    if (!value && required) problems.push(`${key} is required`);
    if (value && !StrKey.isValidEd25519SecretSeed(value)) problems.push(`${key} is not a valid Stellar secret key`);
    return value && StrKey.isValidEd25519SecretSeed(value) ? Keypair.fromSecret(value) : null;
  };

  const networkPassphrase = str('NETWORK_PASSPHRASE', Networks.TESTNET);
  if (networkPassphrase === Networks.PUBLIC && str('ALLOW_MAINNET') !== 'true') {
    problems.push('NETWORK_PASSPHRASE is the public network; set ALLOW_MAINNET=true to allow that');
  }

  const platform = secret('PLATFORM_SECRET', true);
  const platformAddress = str('PLATFORM_ADDRESS');
  if (platform && platformAddress && platformAddress !== platform.publicKey()) {
    problems.push('PLATFORM_ADDRESS does not match PLATFORM_SECRET');
  }

  const contractId = str('ORACLE_CONTRACT_ID');
  if (!StrKey.isValidContract(contractId)) problems.push('ORACLE_CONTRACT_ID must be a contract address (C...)');
  const usdcSacId = str('USDC_SAC_ID', 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA');
  if (!StrKey.isValidContract(usdcSacId)) problems.push('USDC_SAC_ID must be a contract address (C...)');
  const usdcIssuer = str('USDC_ASSET_ISSUER', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
  if (!StrKey.isValidEd25519PublicKey(usdcIssuer)) problems.push('USDC_ASSET_ISSUER must be a Stellar address (G...)');
  const usdcCode = str('USDC_ASSET_CODE', 'USDC');
  if (!/^[a-zA-Z0-9]{1,12}$/.test(usdcCode)) problems.push('USDC_ASSET_CODE must be 1 to 12 letters or digits');

  const quorumSize = num('QUORUM_SIZE', 3, { min: 2, max: MAX_WORKERS });
  const minAnswers = num('MIN_ANSWERS', 2, { min: 2, max: MAX_WORKERS });
  if (minAnswers > quorumSize) problems.push('MIN_ANSWERS must not be larger than QUORUM_SIZE');
  // Above one half, so a tie can never pay out.
  const minConfidence = num('MIN_CONFIDENCE', 0.6, { min: 0, max: 1, integer: false });
  if (minConfidence <= 0.5) problems.push('MIN_CONFIDENCE must be above 0.5');

  const homeDomain = str('HOME_DOMAIN', 'localhost');
  if (!/^[a-zA-Z0-9.:-]{1,59}$/.test(homeDomain)) problems.push('HOME_DOMAIN must be a host name');

  const trustProxyRaw = str('TRUST_PROXY', '0').toLowerCase();
  if (trustProxyRaw !== 'x-real-ip' && !/^[0-5]$/.test(trustProxyRaw)) {
    problems.push('TRUST_PROXY must be the number of proxies in front (0 to 5) or x-real-ip');
  }

  const corsOrigins = str('CORS_ORIGINS').split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean);
  for (const o of corsOrigins) {
    if (o !== '*' && !(URL.canParse(o) && new URL(o).origin === o)) problems.push('CORS_ORIGINS must be a comma-separated list of origins, or *');
  }

  const config = {
    port: num('PORT', 4000, { min: 0, max: 65535 }),
    horizonUrl: url('HORIZON_URL', 'https://horizon-testnet.stellar.org'),
    rpcUrl: url('SOROBAN_RPC_URL', 'https://soroban-testnet.stellar.org'),
    networkPassphrase,
    usdcSacId,
    usdcCode,
    usdcIssuer,
    contractId,
    platform,
    sponsor: secret('SPONSOR_SECRET', false) ?? platform,
    quorumSize,
    minAnswers,
    quorumTimeoutMs: num('QUORUM_TIMEOUT_MS', 45_000, { min: 1_000, max: 600_000 }),
    minConfidence,
    anthropicApiKey: str('ANTHROPIC_API_KEY'),
    anthropicModel: str('ANTHROPIC_MODEL', 'claude-sonnet-5-5'),
    pendingTtlMs: num('PENDING_QUESTION_TTL_MS', 600_000, { min: 60_000, max: 3_000_000 }),
    latePaymentGraceMs: num('LATE_PAYMENT_GRACE_MS', 86_400_000, { min: 0 }),
    sweepIntervalMs: num('SWEEP_INTERVAL_MS', 60_000, { min: 1_000, max: 3_600_000 }),
    sessionTtlMs: num('SESSION_TTL_MS', 86_400_000, { min: 60_000 }),
    homeDomain,
    dataDir: path.resolve(ROOT, str('DATA_DIR', './data')),
    appDist: path.resolve(ROOT, str('APP_DIST', './public')),
    trustProxy: trustProxyRaw === 'x-real-ip' ? trustProxyRaw : Number(trustProxyRaw),
    corsOrigins,
    cspConnectExtra: str('CSP_CONNECT_EXTRA').split(/[\s,]+/).filter(Boolean),
    onboardDailyCap: num('ONBOARD_DAILY_CAP', 50, { min: 0 }),
    maxPendingQuestions: num('MAX_PENDING_QUESTIONS', 5_000, { min: 1 }), // unpaid ones only
    maxActiveQuestions: num('MAX_ACTIVE_QUESTIONS', 200, { min: 1 }), // about 20 minutes of settlements
    maxUnpaidPerClient: num('MAX_UNPAID_PER_CLIENT', 20, { min: 1 }),
    maxExpiredQuestions: num('MAX_EXPIRED_QUESTIONS', 10_000, { min: 0 }),
    sponsoredFeesDailyCap: num('SPONSORED_FEES_DAILY_CAP', 1_000, { min: 0 }),
    sponsoredFeesPerPayer: num('SPONSORED_FEES_PER_PAYER', 50, { min: 0 }),
    sponsoredFeesPerClient: num('SPONSORED_FEES_PER_CLIENT', 100, { min: 0 }),
    lowBalanceXlm: num('LOW_BALANCE_XLM', 100, { min: 0 }),
    settlementRetryMs: num('SETTLEMENT_RETRY_MS', 3_000, { min: 0, max: 60_000 }),
    maxStreams: num('MAX_STREAMS', 500, { min: 1 }),
    shutdownTimeoutMs: num('SHUTDOWN_TIMEOUT_MS', 25_000, { min: 0, max: 300_000 }),
    priceStroops: 2_500_000n, // 0.25 USDC at 7 decimals
    priceDisplay: '0.25',
  };
  if (config.cspConnectExtra.some((s) => !/^(https|wss):\/\/[a-zA-Z0-9.*:-]+$/.test(s))) {
    problems.push('CSP_CONNECT_EXTRA must be a list of https:// or wss:// origins');
  }

  if (problems.length) throw new Error(`invalid configuration:\n- ${problems.join('\n- ')}`);
  return Object.freeze(config);
}
