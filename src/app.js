import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { Networks, StrKey } from '@stellar/stellar-sdk';
import { ApiError } from './errors.js';
import { hashToken, sameHash } from './tokens.js';
import { publicView } from './oracle.js';
import { normalize } from './reconcile.js';
import { clientIp, createRateLimiter, ipKey } from './rateLimit.js';
import { securityHeaders } from './headers.js';

const MINUTE = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const badRequest = (message, code = 'invalid_request') => new ApiError(400, code, message);
const bearer = (req) => /^Bearer ([\w-]{20,200})$/i.exec(req.get('authorization') ?? '')?.[1] ?? null;

function parseOptions(options) {
  if (options === undefined || options === null) return null;
  const bad = badRequest('options must be 2 to 6 different, non-empty strings (max 200 characters each)');
  if (!Array.isArray(options) || options.length < 2 || options.length > 6) throw bad;
  if (options.some((o) => typeof o !== 'string' || !o.trim() || o.length > 200)) throw bad;
  const clean = options.map((o) => o.trim());
  if (new Set(clean.map(normalize)).size !== clean.length) throw bad; // "Yes" and "yes!" would be counted as one
  return clean;
}

export function createApp({ config, store, oracle, auth, sponsor, dispatcher, log, now = Date.now, keepAliveMs = 15_000 }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', typeof config.trustProxy === 'number' ? config.trustProxy : false);
  const limit = createRateLimiter({ trustProxy: config.trustProxy, now });

  app.use(securityHeaders(config));
  app.use(cors({
    origin: config.corsOrigins.includes('*') ? '*' : config.corsOrigins,
    methods: ['GET', 'POST'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Prefer', 'X-Question-Id', 'X-Payment-Tx'],
    exposedHeaders: ['Retry-After'],
    maxAge: 600,
  }));
  app.use(express.json({ limit: '32kb' }));

  const route = (fn) => async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try { await fn(req, res); } catch (e) { next(e); }
  };
  const session = (req) => {
    const address = auth.session(bearer(req));
    if (!address) throw new ApiError(401, 'unauthorized', 'log in first');
    return address;
  };
  // Checked again on every use because a trustline can disappear.
  const requireOnboarded = async (address) => {
    let ready;
    try {
      ready = await sponsor.isReady(address);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      log.warn('trustline_check_failed', { address, error: e.message });
      throw new ApiError(503, 'network_unavailable', 'could not check the account on the network, try again shortly', { retryAfter: 5 });
    }
    if (!ready) throw new ApiError(403, 'not_onboarded', 'this account needs an authorized USDC trustline first');
  };
  // One answer for "does not exist" and "not yours", so ids cannot be probed.
  const ownQuestion = (id, req, { allowSession }) => {
    const token = bearer(req);
    if (!token) throw new ApiError(401, 'unauthorized', 'send Authorization: Bearer <accessToken>');
    const q = oracle.get(String(id));
    const allowed = q && (sameHash(hashToken(token), q.token_hash) || (allowSession && auth.session(token) === q.payer));
    if (!allowed) throw new ApiError(404, 'not_found', 'no such question for this token');
    return q;
  };

  app.get('/health', route((_req, res) => {
    res.json({ ok: true, onlineWorkers: dispatcher.onlineCount(), contractId: config.contractId });
  }));

  app.get('/config', route((_req, res) => {
    res.json({
      network: { [Networks.PUBLIC]: 'public', [Networks.TESTNET]: 'testnet' }[config.networkPassphrase] ?? 'custom',
      networkPassphrase: config.networkPassphrase,
      horizonUrl: config.horizonUrl,
      rpcUrl: config.rpcUrl,
      contractId: config.contractId,
      asset: { code: config.usdcCode, issuer: config.usdcIssuer, sacId: config.usdcSacId },
      price: config.priceDisplay,
      priceStroops: config.priceStroops.toString(),
      quorumSize: config.quorumSize,
      minAnswers: config.minAnswers,
      quorumTimeoutMs: config.quorumTimeoutMs,
      onlineWorkers: dispatcher.onlineCount(),
    });
  }));

  // --- Asking ---
  const askLimit = limit('ask', 30, MINUTE);
  const fulfilLimit = limit('fulfil', 60, MINUTE);
  app.post('/oracle', (req, res, next) => (req.get('X-Question-Id') ? fulfilLimit : askLimit)(req, res, next), route(async (req, res) => {
    const id = req.get('X-Question-Id');
    if (!id) {
      const { question, payer, options } = req.body ?? {};
      if (typeof question !== 'string' || !question.trim() || question.length > 2000) throw badRequest('question must be a non-empty string (max 2000 characters)');
      if (!StrKey.isValidEd25519PublicKey(payer)) throw badRequest('payer must be the Stellar address (G...) that will pay');
      return res.status(402).json(oracle.issue({ question: question.trim(), payer, options: parseOptions(options), client: ipKey(clientIp(req, config.trustProxy)) }));
    }
    ownQuestion(id, req, { allowSession: false });
    const { done } = await oracle.start(id);
    const respondAsync = /(^|,)\s*respond-async\s*(;|,|$)/i.test(req.get('Prefer') ?? '');
    if (done && !respondAsync) await done;
    const q = oracle.get(id);
    if (!q) throw new ApiError(404, 'not_found', 'no such question for this token');
    if (q.status === 'awaiting_payment') throw new ApiError(402, 'payment_required', 'payment not found on-chain');
    if (q.status === 'in_progress') return res.status(202).json({ questionId: id, status: q.status });
    res.json(publicView(q));
  }));

  app.get('/oracle/:id', limit('status', 240, MINUTE), route((req, res) => {
    res.json(publicView(ownQuestion(req.params.id, req, { allowSession: true })));
  }));

  // --- Login ---
  const authLimit = limit('auth', 30, MINUTE);
  app.get('/auth/challenge', authLimit, route((req, res) => { res.json(auth.challenge(String(req.query.address ?? ''))); }));
  app.post('/auth/token', authLimit, route(async (req, res) => {
    if (typeof req.body?.transaction !== 'string') throw badRequest('transaction must be the signed challenge (base64 XDR)');
    res.json(await auth.login(req.body.transaction));
  }));
  app.post('/auth/logout', authLimit, route((req, res) => {
    auth.logout(bearer(req));
    res.json({ ok: true });
  }));

  // --- Working ---
  app.get('/app/events', limit('events', 30, MINUTE), route(async (req, res) => {
    const token = bearer(req);
    const worker = session(req);
    const full = () => new ApiError(503, 'busy', 'too many workers online, try again later', { retryAfter: 60 });
    if (dispatcher.isFull(worker)) throw full();
    await requireOnboarded(worker);
    if (dispatcher.isFull(worker)) throw full(); // others may have connected meanwhile
    if (res.destroyed || req.destroyed) return;
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.on('error', (e) => log.warn('stream_error', { error: e.message }));
    const keepAlive = setInterval(() => {
      if (res.writableEnded || res.destroyed) return clearInterval(keepAlive);
      if (auth.session(token) !== worker) return dispatcher.drop(worker, res); // logged out or expired
      res.write(': keep-alive\n\n');
    }, keepAliveMs);
    res.on('close', () => { clearInterval(keepAlive); dispatcher.disconnect(worker, res); });
    dispatcher.connect(worker, res);
  }));

  app.post('/app/answer', limit('answer', 60, MINUTE), route(async (req, res) => {
    const worker = session(req);
    const { questionId, answer } = req.body ?? {};
    if (typeof answer !== 'string' || !answer.trim() || answer.length > 1000) throw badRequest('answer must be a non-empty string (max 1000 characters)');
    await requireOnboarded(worker);
    dispatcher.submit(questionId, worker, answer.trim());
    res.json({ ok: true });
  }));

  const readLimit = limit('read', 120, MINUTE);
  app.get('/app/me', readLimit, route((req, res) => {
    const address = session(req);
    const totals = store.workerTotals(address);
    res.json({
      address,
      answered: totals.answered,
      matched: totals.matched,
      earnedStroops: String(totals.earned),
      recent: store.workerRecent(address, 50).map((r) => ({
        questionId: r.question_id, question: r.question, answer: r.answer, outcome: r.status, matched: Boolean(r.matched),
        earnedStroops: String(r.earned), tx: r.result?.payoutTx ?? r.result?.refundTx ?? null, at: iso(r.created_at),
      })),
    });
  }));
  app.get('/me/questions', readLimit, route((req, res) => {
    res.json({ questions: store.questionsByPayer(session(req), 50).map((q) => ({ ...publicView(q), createdAt: iso(q.created_at) })) });
  }));

  // --- Sponsored transactions ---
  const xdrField = (req) => {
    if (typeof req.body?.xdr !== 'string') throw badRequest('xdr must be a base64 transaction');
    return req.body.xdr;
  };
  app.post('/sponsor/onboard/build', limit('onboard-build', 20, 60 * MINUTE), route(async (req, res) => {
    res.json({ xdr: await sponsor.buildOnboarding(req.body?.address) });
  }));
  app.post('/sponsor/onboard/submit', limit('onboard-submit', 10, 60 * MINUTE), route(async (req, res) => {
    res.json({ hash: await sponsor.submitOnboarding(xdrField(req)) });
  }));
  app.post('/sponsor/pay', limit('pay', 30, MINUTE), route(async (req, res) => {
    res.json({ hash: await sponsor.payFee(xdrField(req), req.body.payerAddress, String(req.body.questionId ?? ''), ipKey(clientIp(req, config.trustProxy))) });
  }));

  // --- Web app ---
  app.use(express.static(config.appDist, {
    extensions: ['html'], // /ask serves ask.html
    setHeaders: (res, file) => {
      const hashed = path.relative(config.appDist, file).startsWith(`assets${path.sep}`);
      res.setHeader('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  }));

  app.use((_req, _res, next) => next(new ApiError(404, 'not_found', 'not found')));
  app.use((err, req, res, _next) => {
    let e = err;
    if (!(e instanceof ApiError)) {
      if (e.type === 'entity.too.large') e = new ApiError(413, 'too_large', 'request body is too large');
      else if (e.status >= 400 && e.status < 500) e = badRequest('malformed request');
      else {
        log.error('request_error', { method: req.method, path: req.path, error: err.message });
        e = new ApiError(500, 'internal', 'internal error');
      }
    }
    if (res.headersSent) return res.end();
    if (e.retryAfter) res.set('Retry-After', String(e.retryAfter));
    res.status(e.status).json({ error: e.message, code: e.code });
  });
  return app;
}
