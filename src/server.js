import 'dotenv/config';
import { loadConfig } from './config.js';
import { consoleLog as log } from './log.js';
import { openStore } from './store.js';
import { createChain } from './chain.js';
import { createDispatcher } from './dispatch.js';
import { createReconciler } from './reconcile.js';
import { createOracle } from './oracle.js';
import { createAuth } from './auth.js';
import { createSponsor } from './sponsor.js';
import { createApp } from './app.js';
import { createBalanceCheck } from './balance.js';

let config;
try {
  config = loadConfig(process.env);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

const store = openStore(config.dataDir);
const chain = createChain(config);
const dispatcher = createDispatcher({ maxStreams: config.maxStreams, onAnswer: store.insertAnswer });
const reconcile = createReconciler(config, { log });
const oracle = createOracle({ config, store, chain, dispatcher, reconcile, log });
const auth = createAuth({ config, store, chain, log });
const sponsor = createSponsor({ config, store, chain, oracle, log });
const app = createApp({ config, store, oracle, auth, sponsor, dispatcher, log });

const server = app.listen(config.port, () => log.info('started', {
  port: server.address().port,
  network: config.networkPassphrase,
  contractId: config.contractId,
  platform: config.platform.publicKey(),
  separateSponsor: config.sponsor !== config.platform,
  claude: Boolean(config.anthropicApiKey),
}));
server.on('error', (e) => { log.error('listen_failed', { error: e.message }); process.exit(1); });

oracle.sweep();
const sweeper = setInterval(oracle.sweep, config.sweepIntervalMs);
const checkBalances = createBalanceCheck({ config, chain, log });
checkBalances();
setInterval(checkBalances, 3_600_000).unref();

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log.info('stopping', { signal });
  clearInterval(sweeper);
  server.close();
  let timer;
  const late = new Promise((r) => { timer = setTimeout(r, config.shutdownTimeoutMs, 'late'); });
  const result = await Promise.race([oracle.stop().then(() => chain.idle()), late]);
  clearTimeout(timer);
  // Settlements cut off here are finished from the database and the contract at the next start.
  if (result === 'late') log.warn('stopped_with_work_left');
  store.close();
  log.info('stopped');
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
