# stellarsage-backend

[![CI](https://github.com/StellarSage-xyz/stellarsage-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/StellarSage-xyz/stellarsage-backend/actions/workflows/ci.yml) [![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE) ![Network: Stellar testnet](https://img.shields.io/badge/network-Stellar%20testnet-7d00ff) ![Status: v0.2 testnet](https://img.shields.io/badge/status-v0.2%20testnet-orange) [![Issues](https://img.shields.io/github/issues/StellarSage-xyz/stellarsage-backend)](https://github.com/StellarSage-xyz/stellarsage-backend/issues)

> The StellarSage oracle service: it takes payment over HTTP 402, sends each paid question to live human workers, reconciles their answers, and settles on-chain: pay the matching workers or refund the payer.

Part of **StellarSage**: study answers, checked by people, settled on Stellar. See [Architecture and repositories](#architecture-and-repositories) for how the three repos fit together.

## Contents

- [What is StellarSage?](#what-is-stellarsage)
- [Built on Stellar](#built-on-stellar)
- [How it works](#how-it-works)
- [Architecture and repositories](#architecture-and-repositories)
- [This repository](#this-repository)
- [Getting started](#getting-started)
- [Reference](#reference)
- [Testing](#testing)
- [Roadmap](#roadmap)
- [Security model and known limitations](#security-model-and-known-limitations)
- [Contributing](#contributing)

## What is StellarSage?

StellarSage gives students a **second opinion on a study answer**. You type the question and the answer you came up with, and people who are online say if it's correct. You pay 0.25 USDC, and only if enough of them agree. Otherwise you get all of it back.

**Who it's for:** adult learners, 18 or over, who study on their own or at a university and have nobody to ask right now. Study tools and AI tutors can use the same thing through one HTTP endpoint.

**What it isn't:** the people who answer are not verified teachers, so an answer is a second opinion, not a grade. It is not for children, exams or graded work. Nothing checks age or qualifications yet, which has to be solved before any use in schools.

In the code and the API, the people who answer are called *workers* and the service is called the *oracle*.

**The promise:** every paid question ends in exactly one of two ways:

| Outcome | When | What happens to the 0.25 USDC |
|---|---|---|
| **Resolved** | Enough workers answered and a confident majority agreed | 80% is split evenly across the workers who matched the consensus, and 20% goes to the platform |
| **Refunded** | Too few answers, no clear majority, or the payout failed for any reason | 100% goes back to the payer |

The escrow contract enforces this: each question can be settled only once, and only into one of those two states. The system fails closed: when in doubt, it refunds. Until it's settled, the payment waits in escrow. If the backend disappears, anyone can return the payment to the payer with the contract's `reclaim` after about an hour.

> **Status: v0.2, Stellar testnet only.** The full loop ran end to end on testnet with v0.1 ([payout](https://stellar.expert/explorer/testnet/tx/b60eb3fd19393e16a09e58c9455b2ec141e0d949ab4426c3dfdcaf0d4c803a37), [refund](https://stellar.expert/explorer/testnet/tx/310377138f45a970c3334014778e4dbd84d7ff408e89532af8756a5ab34420ad), [zero-XLM payment](https://stellar.expert/explorer/testnet/tx/4bd23f7c6b7dc14b92b0b76eb0e7057113b01456876a87673cfa7e0028fa14d4)). The contract has **not been audited**, only the landing page is hosted, and several safety items on the [roadmap](#roadmap) must land before mainnet. Don't use it with real funds.

### Verify it in 2 minutes

- **Landing page:** [https://stellarsage-xyz.github.io/stellarsage-app/](https://stellarsage-xyz.github.io/stellarsage-app/)
- **Escrow contract on testnet (v0.2):** [`CAVC…23IW` on stellar.expert](https://stellar.expert/explorer/testnet/contract/CAVCIOGZD4CXIGLPFDFX33IRYYEMM73OZY4AGV2EB3THJGQCI6X623IW)
- **A resolved question** (v0.1; 0.25 USDC escrowed, split between the matching workers and the platform): [b60eb3fd…](https://stellar.expert/explorer/testnet/tx/b60eb3fd19393e16a09e58c9455b2ec141e0d949ab4426c3dfdcaf0d4c803a37)
- **A refunded question** (v0.1; workers disagreed, so the payer got 100% back): [310377…](https://stellar.expert/explorer/testnet/tx/310377138f45a970c3334014778e4dbd84d7ff408e89532af8756a5ab34420ad)
- **A zero-XLM payment** (v0.1; the asker held no XLM; the platform paid the fee by fee-bump): [4bd23f7c…](https://stellar.expert/explorer/testnet/tx/4bd23f7c6b7dc14b92b0b76eb0e7057113b01456876a87673cfa7e0028fa14d4)
- **CI on every PR:** [contract](https://github.com/StellarSage-xyz/stellarsage-contract/actions/workflows/ci.yml) · [backend](https://github.com/StellarSage-xyz/stellarsage-backend/actions/workflows/ci.yml) · [app](https://github.com/StellarSage-xyz/stellarsage-app/actions/workflows/ci.yml)

The worker app and the oracle API are not hosted yet; run them locally with [Getting started](#getting-started).

## Built on Stellar

| Stellar feature | Used in | What it does here |
|---|---|---|
| **Soroban smart contract** (Rust, `soroban-sdk` 23) | contract | Holds each question's USDC in escrow and settles it exactly once: resolve or refund |
| **USDC through the Stellar Asset Contract** (SEP-41 token interface) | contract, backend | Payments, payouts and refunds are SAC `transfer` calls on Circle's testnet USDC |
| **Stellar RPC** (`simulateTransaction`, `prepareTransaction`, `sendTransaction`, `getTransaction`, `getLedgerEntries`) | backend, demo-agent | Builds, simulates and submits every transaction; reads accounts and trustlines |
| **SEP-10 web authentication** | backend, app | Login by signing a challenge transaction, with the account's on-chain signers and medium threshold; accounts that don't exist yet sign with their own key |
| **Sponsored reserves** (CAP-33) | backend | The platform pays the XLM reserve for a new worker's account and USDC trustline |
| **Fee-bump transactions** (CAP-15) | backend | The platform pays the network fee, so an asker can pay with zero XLM |
| **Stellar Wallets Kit** 2.8 | app | Multi-wallet connect and signing (Freighter, xBull, Albedo, LOBSTR and others) |
| **`@stellar/stellar-sdk`** 17 and **stellar CLI** 27 | all | Transaction building and XDR; contract build, optimisation and deploy |

## How it works

StellarSage has three kinds of user.

### 1. Asker: pays for an answer

1. **Ask.** `POST /oracle {"question": "...", "payer": "G..."}`, optionally with 2 to 6 `options`. The backend replies **`402 Payment Required`** with a `questionId`, an `accessToken`, the price (0.25 USDC) and the escrow contract to pay.
2. **Pay.** Sign and submit `submit(payer, questionId, 2500000)` on the escrow contract, which locks 0.25 USDC. No XLM? Sign the same call and send it to `POST /sponsor/pay`; the platform pays the network fee.
3. **Get the answer.** Repeat the `POST /oracle` with the headers `X-Question-Id` and `Authorization: Bearer <accessToken>`. The request stays open while workers answer (up to 45 seconds), then returns the answer and payout transaction, or the reason and refund transaction. With `Prefer: respond-async` it returns at once and you poll `GET /oracle/:id`.

### 2. Worker: answers and gets paid

1. **Log in** with a Stellar wallet by signing a challenge transaction. It can never be submitted to the network.
2. **Onboard for free.** The platform sponsors the account and the USDC trustline, so the worker needs **0 XLM**.
3. **Go online.** Questions arrive in real time over a server-sent event stream, with a countdown.
4. **Answer.** If the answer matches the consensus, the worker's share arrives in their wallet in the same transaction that settles the question. There are no invoices and no payout schedule.

### 3. Operator: runs the platform

Deploys the escrow contract, holds its admin key in the backend, and runs the backend. The admin key is the only key that can settle (`resolve` or `refund`). It can never move a payer's money anywhere except to workers and the platform fee (`resolve`) or back to the payer (`refund`).

### One paid question, end to end

```mermaid
sequenceDiagram
    autonumber
    participant A as Asker
    participant B as Backend
    participant C as Escrow contract
    participant W as Workers
    participant L as Claude
    A->>B: POST /oracle {question, payer}
    B-->>A: 402 {questionId, accessToken, price, contractId}
    A->>C: submit(payer, questionId, 0.25 USDC)
    Note over C: USDC locked, status Pending
    A->>B: POST /oracle + X-Question-Id, Bearer accessToken
    B->>C: get_question(payer, questionId) (read-only check)
    B->>W: "question" event to every online worker
    W->>B: POST /app/answer (until quorum or timeout)
    B->>L: group answers that mean the same (free-text only, exact match if unavailable)
    alt consensus
        B->>C: resolve(payer, questionId, matching workers)
        C-->>W: share each, fee + dust to platform
    else anything else
        B->>C: refund(payer, questionId)
        C-->>A: full 0.25 USDC back
    end
    B-->>A: 200 {status, answer or reason, tx hash}
```

## Architecture and repositories

StellarSage is split into three repositories, one per component. They're deployed and versioned separately, and they talk to each other only through the interfaces shown below.

| Repository | Role |
|---|---|
| [`stellarsage-contract`](https://github.com/StellarSage-xyz/stellarsage-contract) | Soroban escrow contract |
| [`stellarsage-backend`](https://github.com/StellarSage-xyz/stellarsage-backend) | Oracle service and API **← you are here** |
| [`stellarsage-app`](https://github.com/StellarSage-xyz/stellarsage-app) | Worker app, demo agents, e2e check, landing page |

```mermaid
flowchart LR
    subgraph app["stellarsage-app"]
        UI["Worker web app"]
        DEMO["Demo agents<br/>ask · worker-sim · sponsored-demo"]
        LAND["Landing page"]
    end
    subgraph backend["stellarsage-backend"]
        API["Express API<br/>402 · SSE · sponsorship"]
        REC["Reconciliation<br/>Claude + exact-match fallback"]
    end
    subgraph contract["stellarsage-contract"]
        ESC["oracle-escrow<br/>(Soroban)"]
    end
    USDC[("USDC<br/>Stellar Asset Contract")]
    UI -- "HTTP + SSE" --> API
    DEMO -- "HTTP" --> API
    DEMO -- "signs submit()" --> ESC
    API --> REC
    API -- "admin-signed resolve / refund<br/>read-only get_question" --> ESC
    ESC -- "transfer" --> USDC
```

**How they connect:**

- **app → backend:** the worker app and the demo agents use the backend's HTTP API (see the [HTTP API](#http-api)). They don't hold any platform secrets.
- **backend → contract:** the backend is the **only** caller of `resolve` and `refund`, signing with the contract's admin key. It reads payment state through a free, read-only `get_question` simulation.
- **payers → contract:** payers sign `submit` themselves, so the backend never holds payer or worker keys.
- **Shared settings:** the contract ID (`ORACLE_CONTRACT_ID` in the backend) and the USDC asset (code, issuer and asset contract ID) must match across all three repos.

**On testnet (v0.2):** contract [`CAVCIOGZD4CXIGLPFDFX33IRYYEMM73OZY4AGV2EB3THJGQCI6X623IW`](https://stellar.expert/explorer/testnet/contract/CAVCIOGZD4CXIGLPFDFX33IRYYEMM73OZY4AGV2EB3THJGQCI6X623IW) · USDC asset contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` (Circle testnet issuer `GBBD47…FLA5`).

### Economics

| | Stroops (7 decimals) | USDC |
|---|---|---|
| Price per question | 2,500,000 | 0.25 |
| Platform fee (20%) | 500,000 | 0.05 |
| Worker pool (80%) | 2,000,000 | 0.20 |
| Each of 3 matching workers | 666,666 | 0.0666666 |
| Rounding dust (to platform) | 2 | 0.0000002 |

All the maths is done in integers inside the contract. Rounding dust always goes to the platform and is never lost.

## This repository

A small Node.js (Express) service and the only holder of the platform's admin key. It never touches a payer's or a worker's key.

```
stellarsage-backend/
├── src/
│   ├── server.js      # starts everything, graceful shutdown
│   ├── app.js         # HTTP routes, event stream, static web app
│   ├── oracle.js      # life of a question: issue, claim, settle, recover, sweep
│   ├── chain.js       # the only module that talks to the network; one queue per account
│   ├── store.js       # SQLite: questions, settlement transactions, answers, sessions
│   ├── dispatch.js    # online workers and the questions they can answer now
│   ├── reconcile.js   # exact-match vote, Claude for free text
│   ├── auth.js        # SEP-10 login
│   ├── sponsor.js     # sponsored onboarding and fee-bumped payments
│   ├── config.js      # reads and validates every setting
│   └── headers.js, rateLimit.js, queue.js, tokens.js, errors.js, log.js
├── test/              # no network needed
├── scripts/bundle.sh  # web app + backend in one deployable folder
├── .railway/railway.ts
└── .env.example
```

## Getting started

**Prerequisites:** Node.js 22.13 or later (for the built-in SQLite), a deployed [escrow contract](https://github.com/StellarSage-xyz/stellarsage-contract) **v0.2 or later**, and its admin key. The admin account needs XLM for fees and sponsorship, and a USDC trustline for receiving fees.

```bash
git clone https://github.com/StellarSage-xyz/stellarsage-backend && cd stellarsage-backend
npm install
cp .env.example .env     # set ORACLE_CONTRACT_ID and PLATFORM_SECRET
npm test
npm start                # http://localhost:4000/health
```

**With the web app:** `scripts/bundle.sh ../stellarsage-app/app` builds the app and writes `dist-bundle/`, a folder with the backend and the app in `public/`. Running it again updates the code and leaves `data/` and `.env` alone. Run it with `npm ci --omit=dev && npm start`, or deploy it as it is. For development, run the app separately and add its origin to `CORS_ORIGINS`.

**Trying the whole loop:** run the demo agents in [stellarsage-app](https://github.com/StellarSage-xyz/stellarsage-app#demo-agents) against this backend.

### Deploying

The service must run as **exactly one process with a persistent disk**. The database, the transaction queue and the open worker streams belong to that process; two of them would send transactions with the same sequence number.

- Mount a volume and point `DATA_DIR` at it. Back it up: it records which payments still need a refund.
- Health check: `GET /health`.
- On `SIGTERM` the server stops taking work and waits up to `SHUTDOWN_TIMEOUT_MS` for settlements under way. Allow a little more than that before a hard kill. Questions still being answered are refunded at the next start.
- Behind a proxy, set `TRUST_PROXY`, or every visitor shares one rate limit. Never set it without a proxy that overwrites the header.

`.railway/railway.ts` describes this for Railway (one replica, volume on `/data`, health check, 30 seconds to drain). It uses Railway's Infrastructure as Code because `railway.json` is not accepted for new services and [stops working on 2027-01-01](https://docs.railway.com/infrastructure-as-code). The file has been evaluated with the `railway` package but not applied to a project yet.

## Reference

### HTTP API

Errors are `{ error, code }`. Times are ISO 8601. Tokens go in `Authorization: Bearer`, never in a URL.

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | | `{ ok, onlineWorkers, contractId }` |
| `GET /config` | | Network, contract, asset, price and quorum settings |
| `POST /oracle` `{ question, payer, options? }` | | **402** with `questionId`, `accessToken`, price, contract and `expiresAt` |
| `POST /oracle` + `X-Question-Id` | access token | Starts a paid question. Waits for the result (**200**), or returns **202** with `Prefer: respond-async`. **402** if the payment isn't on-chain yet. Repeating it returns the current state and never dispatches twice |
| `GET /oracle/:id` | access token, or the payer's session | `{ questionId, status, question, options, … }`; status is `awaiting_payment`, `in_progress`, `resolved`, `refunded`, `expired` or `settlement_failed` |
| `GET /auth/challenge?address=G…` | | `{ transaction, networkPassphrase }`: a SEP-10 challenge, valid once within 5 minutes |
| `POST /auth/token` `{ transaction }` | | `{ token, address, expiresAt }` |
| `POST /auth/logout` | session | Ends the session and its event stream |
| `GET /app/events` | session | Event stream: `connected`, `question`, `closed`, `result`, `replaced`. **403** `not_onboarded` without a USDC trustline, `trustline_unusable` if it is frozen or full |
| `POST /app/answer` `{ questionId, answer }` | session | **409** if closed or already answered, **403** for your own question |
| `GET /app/me` | session | Totals and the 50 latest answers |
| `GET /me/questions` | session | The 50 latest questions whose payment was seen on-chain. Unpaid ones are left out, because anyone can create them for any address |
| `POST /sponsor/onboard/build` `{ address }` | | `{ xdr }`: sponsored account and USDC trustline, to be signed |
| `POST /sponsor/onboard/submit` `{ xdr }` | | `{ hash }`. **409** `stale_sequence`: build and sign again |
| `POST /sponsor/pay` `{ xdr, payerAddress, questionId }` | | `{ hash }`: pays the network fee of the payer's `submit()` for an open question |

### Limits

Per client IP (IPv6: per /64). Above a limit the reply is **429** with `Retry-After`.

| Requests | Limit |
|---|---|
| New questions | 30 / minute |
| Claiming a question | 60 / minute |
| `GET /oracle/:id` | 240 / minute |
| `/auth/*` | 30 / minute |
| `/app/events` | 30 / minute |
| `/app/answer` | 60 / minute |
| `/app/me`, `/me/questions` | 120 / minute |
| `/sponsor/pay` | 30 / minute |
| `/sponsor/onboard/build`, `/submit` | 20 / hour, 10 / hour |

Each onboarding locks up to 1.5 XLM of the sponsor's balance as reserves (1 for a new account, 0.5 for the trustline), so there is also a cap for everybody together: `ONBOARD_DAILY_CAP` in any 24 hours, 50 by default, which is at most 75 XLM a day. `MAX_PENDING_QUESTIONS`, `MAX_ACTIVE_QUESTIONS` and `MAX_STREAMS` answer **503** when full.

A sponsored payment costs at most 0.2 XLM, resources included, and is only sent if it would succeed with the resources it declares. It must carry the payer's signature. A question gets 3 tries, on top of the `SPONSORED_FEES` caps, and the log warns (`sponsored_fees_nearly_used_up`) from 80% of the daily one; beyond them the reply is **429** `fee_cap`, and the payer can still send the transaction at their own cost.

### Configuration

The server checks all of these at startup and lists everything that is wrong.

| Variable | Default | Meaning |
|---|---|---|
| `ORACLE_CONTRACT_ID` | (required) | The escrow contract, v0.2 or later |
| `PLATFORM_SECRET` | (required) | The contract's admin key. Signs settlement and pays fees |
| `PLATFORM_ADDRESS` | derived | If set, must match `PLATFORM_SECRET` |
| `SPONSOR_SECRET` | `PLATFORM_SECRET` | Separate funded account for onboarding. Recommended: with one shared account, every settlement invalidates onboarding transactions that people are still signing |
| `HOME_DOMAIN` | `localhost` | Domain shown in the login transaction. Set it to the public host |
| `DATA_DIR` | `./data` | Folder of the SQLite database |
| `APP_DIST` | `./public` | Built web app to serve |
| `PORT` | `4000` | HTTP port |
| `CORS_ORIGINS` | none | Comma-separated origins that may call the API from a browser, or `*` |
| `TRUST_PROXY` | `0` | Where the client IP comes from: `0` (the connection), a number of proxies (`X-Forwarded-For`), or `x-real-ip` (Railway) |
| `CSP_CONNECT_EXTRA` | none | Extra `https://` or `wss://` origins for the web app's `connect-src` |
| `QUORUM_SIZE` | `3` | Number of answers that ends collection early (2 to 20) |
| `MIN_ANSWERS` | `2` | Fewer answers than this always refund (at least 2) |
| `QUORUM_TIMEOUT_MS` | `45000` | Longest wait for answers |
| `MIN_CONFIDENCE` | `0.6` | Minimum confidence to pay out. Must be above 0.5, so a tie never pays |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | unset, `claude-sonnet-5-5` | Turns on Claude for free-text answers |
| `PENDING_QUESTION_TTL_MS` | `600000` | How long an issued question waits for payment and claim |
| `LATE_PAYMENT_GRACE_MS` | `86400000` | How long expired questions are still checked for a late payment |
| `SWEEP_INTERVAL_MS` | `60000` | How often the sweeper runs |
| `SESSION_TTL_MS` | `86400000` | Login lifetime |
| `SHUTDOWN_TIMEOUT_MS` | `25000` | Longest wait for settlements after `SIGTERM` |
| `ONBOARD_DAILY_CAP` | `50` | Sponsored onboardings in any 24 hours |
| `MAX_PENDING_QUESTIONS` | `5000` | Unpaid questions at one time, for everybody together |
| `MAX_ACTIVE_QUESTIONS` | `200` | Paid questions being answered or settled at one time. Settlements go out one by one, so keep this well below what fits in the hour before `reclaim` opens |
| `MAX_UNPAID_PER_CLIENT` | `20` | Unpaid questions at one time per client IP. Kept in memory; addresses are not stored |
| `MAX_EXPIRED_QUESTIONS` | `10000` | Never-paid questions kept until `LATE_PAYMENT_GRACE_MS` ends and one last payment check; above this number the oldest go first |
| `SPONSORED_FEES_PER_PAYER` | `50` | Sponsored payments per payer in any 24 hours |
| `SPONSORED_FEES_PER_CLIENT` | `100` | Sponsored payments per client IP in any 24 hours. Kept in memory, so a restart resets it |
| `SPONSORED_FEES_DAILY_CAP` | `1000` | Sponsored payments for everybody in any 24 hours |
| `LOW_BALANCE_XLM` | `100` | Logs `low_balance` when the platform or sponsor account has less than this to spend, without its reserves. Checked at startup and every hour; `0` turns it off |
| `SETTLEMENT_RETRY_MS` | `3000` | Pause before a failed refund is sent again |
| `MAX_STREAMS` | `500` | Workers online at one time |
| `HORIZON_URL`, `SOROBAN_RPC_URL`, `NETWORK_PASSPHRASE` | testnet | Network. The server itself only uses RPC; Horizon is passed on to the web app |
| `USDC_SAC_ID`, `USDC_ASSET_CODE`, `USDC_ASSET_ISSUER` | Circle testnet USDC | The payment asset |
| `ALLOW_MAINNET` | unset | Must be `true` to start on the public network |

### Settlement rules

`resolve` is called only when at least `MIN_ANSWERS` answers arrived, at least two of them match, confidence is at least `MIN_CONFIDENCE`, and at least one matching worker can receive USDC. Everything else is refunded.

- **Confidence** is at most matching answers divided by all answers, whatever Claude reports. Questions with `options` are always compared literally. The answer returned is always one a worker wrote.
- **Matching workers without a usable trustline** are left out just before the payout, so one account can't block the others. If the payout still fails, the question is refunded.
- **Before work starts**, the escrow must hold exactly the price and be at most 360 ledgers old. The contract lets anyone return the money to the payer after 720 ledgers. Anything else is refunded without asking workers.
- **Every settlement transaction is stored before it is sent.** After any failure the server reads the contract first and records what really happened, including a refund the payer triggered with `reclaim`.
- **Network reads** are tried up to three times, 6 seconds each. Sending a transaction is never repeated blindly.
- **If a refund fails twice**, the status is `settlement_failed` and the sweeper keeps trying.
- **The sweeper** runs at startup and every minute. It refunds questions that were in progress when the process stopped, paid questions nobody claimed in time, and payments that arrive after expiry (within `LATE_PAYMENT_GRACE_MS`; later ones, and those whose question was dropped because of `MAX_EXPIRED_QUESTIONS`, can be taken back with `reclaim`).

### Logs

One JSON object per line. Alert on `low_balance` (top up that account), `settlement_failed`, `sweep_error` and `request_error`; watch `reconcile_fallback` (Claude unavailable) and `onboarded` (XLM being locked). Tokens, keys, questions and answers are never logged.

## Testing

```bash
npm test          # node:test, no network: settlement branches, restart recovery, login, HTTP API, sponsorship checks
```

The tests replace Stellar RPC and Claude with fakes. The full on-chain loop is checked separately with the demo agents in stellarsage-app against a running backend on testnet.

`npm audit`: `@stellar/stellar-sdk` pins an axios release with known advisories. Its default build doesn't load axios, and `package.json` overrides it with a fixed release.

## Roadmap

Each item links to its tracking issue. Work moves top to bottom: nothing goes to mainnet before Milestone 1 is done.

### ✅ Milestone 0: Testnet v0.1 (done)
- [x] Escrow contract: `submit / resolve / refund / get_question`, 12 unit tests, deployed to testnet
- [x] Backend: 402 flow, live worker dispatch, Claude reconciliation with a deterministic fallback, fail-closed settlement
- [x] Sponsored onboarding and fee-bumped payments (payers and workers need 0 XLM), with protections against abuse
- [x] Worker app with multi-wallet connect, demo agents, and a headless wallet-connect check
- [x] End-to-end proof on testnet: resolved, refunded, and zero-XLM paths
- [x] Split into three repositories; landing page

### 🔒 Milestone 1: Safety hardening (next, blocks everything else)
- [ ] Extend the contract's instance TTL so it can't expire: [contract#1](https://github.com/StellarSage-xyz/stellarsage-contract/issues/1)
- [ ] Stop question-ID squatting: minimum price on-chain [contract#2](https://github.com/StellarSage-xyz/stellarsage-contract/issues/2) and unguessable IDs [backend#1](https://github.com/StellarSage-xyz/stellarsage-backend/issues/1)
- [ ] Let payers reclaim their payment after a timeout if the backend disappears: [contract#3](https://github.com/StellarSage-xyz/stellarsage-contract/issues/3)
- [x] Persist pending questions and refund orphaned payments after a restart: [backend#2](https://github.com/StellarSage-xyz/stellarsage-backend/issues/2)
- [ ] Authenticate workers with a signed challenge (backend part done): [backend#3](https://github.com/StellarSage-xyz/stellarsage-backend/issues/3), and fix the two-tab loop [app#1](https://github.com/StellarSage-xyz/stellarsage-app/issues/1)
- [x] Rate-limit `/oracle` and the sponsor routes: [backend#4](https://github.com/StellarSage-xyz/stellarsage-backend/issues/4)
- [x] Unit-test every fail-closed branch: [backend#8](https://github.com/StellarSage-xyz/stellarsage-backend/issues/8)

### ⚙️ Milestone 2: Reliability and developer experience
- [ ] Contract: reject duplicate workers [contract#4](https://github.com/StellarSage-xyz/stellarsage-contract/issues/4), cap workers [contract#5](https://github.com/StellarSage-xyz/stellarsage-contract/issues/5), emit events [contract#6](https://github.com/StellarSage-xyz/stellarsage-contract/issues/6), payout property tests [contract#9](https://github.com/StellarSage-xyz/stellarsage-contract/issues/9)
- [ ] Backend (all done except the golden-set evaluation): only fee-bump issued questions [backend#5](https://github.com/StellarSage-xyz/stellarsage-backend/issues/5), require payable workers [backend#6](https://github.com/StellarSage-xyz/stellarsage-backend/issues/6), result recovery via `GET /oracle/:id` [backend#7](https://github.com/StellarSage-xyz/stellarsage-backend/issues/7), golden-set evaluation for reconciliation [backend#9](https://github.com/StellarSage-xyz/stellarsage-backend/issues/9)
- [ ] App: default the backend URL to the page's own origin [app#5](https://github.com/StellarSage-xyz/stellarsage-app/issues/5), browser test of the full worker flow [app#6](https://github.com/StellarSage-xyz/stellarsage-app/issues/6), worker-sim reconnects [app#8](https://github.com/StellarSage-xyz/stellarsage-app/issues/8)
- [ ] CI in every repo: [contract#10](https://github.com/StellarSage-xyz/stellarsage-contract/issues/10) · [backend#10](https://github.com/StellarSage-xyz/stellarsage-backend/issues/10) · [app#10](https://github.com/StellarSage-xyz/stellarsage-app/issues/10)

### 💸 Milestone 3: Worker experience
- [ ] Earnings and payout history in the app: [app#2](https://github.com/StellarSage-xyz/stellarsage-app/issues/2)
- [ ] Load the wallet kit only when Connect is clicked (smaller bundle): [app#3](https://github.com/StellarSage-xyz/stellarsage-app/issues/3)
- [ ] Mobile and in-wallet-browser support: [app#4](https://github.com/StellarSage-xyz/stellarsage-app/issues/4)
- [ ] Accessibility pass: [app#7](https://github.com/StellarSage-xyz/stellarsage-app/issues/7)
- [ ] Remember the connected wallet: [app#9](https://github.com/StellarSage-xyz/stellarsage-app/issues/9)
- [ ] Host the worker app, backend and landing page (no issue yet)

### 🌐 Milestone 4: Mainnet
- [ ] Two-step admin key rotation: [contract#7](https://github.com/StellarSage-xyz/stellarsage-contract/issues/7)
- [ ] Decide on upgradability: [contract#8](https://github.com/StellarSage-xyz/stellarsage-contract/issues/8)
- [ ] Keep the admin key in a KMS or HSM, not in an env file (no issue yet)
- [ ] Independent security audit of the contract and the settlement path (no issue yet)
- [ ] Switch to mainnet: network passphrase, RPC and Horizon URLs, real USDC asset contract (no issue yet)

## Security model and known limitations

| Who | Holds | Can do |
|---|---|---|
| Payer | Their own Stellar key | Sign `submit`. Gets a full refund unless a confident consensus is reached |
| Worker | Their own Stellar key | Answer questions. Is paid by the contract and never signs a payout |
| Backend / platform | The contract's admin key | Call `resolve` and `refund`. Pays sponsored fees and reserves |
| Contract | The escrowed USDC | The only place funds sit between payment and settlement |

**Known limitations in v0.2.**
- One admin key settles everything. It lives in an environment variable.
- One person can still control several worker accounts. Each needs its own login and trustline, but colluding accounts that answer first can decide a question.
- A worker who removes their trustline in the seconds between the check and the payout can turn a payout into a refund.
- The service is a single process. A restart interrupts open questions (they are refunded).
- Claude reconciliation has not been measured against a reference set yet: [backend#9](https://github.com/StellarSage-xyz/stellarsage-backend/issues/9).

Found a vulnerability? See [SECURITY.md](SECURITY.md). Please don't open a public issue.

## Contributing

Issues and pull requests are welcome. Start with the [roadmap](#roadmap) and the [open issues](https://github.com/StellarSage-xyz/stellarsage-backend/issues), and read [CONTRIBUTING.md](CONTRIBUTING.md). Cross-repo changes (for example a new contract method the backend calls) need a linked PR in each repo they touch.

## License

[Apache-2.0](LICENSE)
