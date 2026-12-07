# stellarsage-backend

[![CI](https://github.com/StellarSage-xyz/stellarsage-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/StellarSage-xyz/stellarsage-backend/actions/workflows/ci.yml) [![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE) ![Network: Stellar testnet](https://img.shields.io/badge/network-Stellar%20testnet-7d00ff) ![Status: v0.1 testnet](https://img.shields.io/badge/status-v0.1%20testnet-orange) [![Issues](https://img.shields.io/github/issues/StellarSage-xyz/stellarsage-backend)](https://github.com/StellarSage-xyz/stellarsage-backend/issues)

> The StellarSage oracle service: it takes payment over HTTP 402, sends each paid question to live human workers, reconciles their answers, and settles on-chain: pay the matching workers or refund the payer.

Part of **StellarSage**, a pay-per-question human oracle settled on Stellar. See [Architecture and repositories](#architecture-and-repositories) for how the three repos fit together.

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

StellarSage is a **pay-per-question human-intelligence oracle**. Any program can send a question to one HTTP endpoint and get back an answer that real people agreed on, with the payment settled on the Stellar network in the same request.

It's built for questions that software can't answer well alone: judgement calls, checking facts against the real world, labelling, and disputes. An AI agent, a backend job or a person can call it like any other API.

**The promise:** every paid question ends in exactly one of two ways:

| Outcome | When | What happens to the 0.25 USDC |
|---|---|---|
| **Resolved** | Enough workers answered and a confident majority agreed | 80% is split evenly across the workers who matched the consensus, and 20% goes to the platform |
| **Refunded** | Too few answers, no clear majority, or the payout failed for any reason | 100% goes back to the payer |

The escrow contract enforces this: each question can be settled only once, and only into one of those two states. The system fails closed: when in doubt, it refunds. Until it's settled, the payment waits in escrow. In v0.1 that wait depends on the backend staying up (see [known limitations](#security-model-and-known-limitations)).

> **Status: v0.1, Stellar testnet only.** The full loop has run end to end on testnet ([payout](https://stellar.expert/explorer/testnet/tx/b60eb3fd19393e16a09e58c9455b2ec141e0d949ab4426c3dfdcaf0d4c803a37), [refund](https://stellar.expert/explorer/testnet/tx/310377138f45a970c3334014778e4dbd84d7ff408e89532af8756a5ab34420ad), [zero-XLM payment](https://stellar.expert/explorer/testnet/tx/4bd23f7c6b7dc14b92b0b76eb0e7057113b01456876a87673cfa7e0028fa14d4)). The contract has **not been audited**, only the landing page is hosted, and several safety items on the [roadmap](#roadmap) must land before mainnet. Don't use it with real funds.

### Verify it in 2 minutes

- **Landing page:** [https://stellarsage-xyz.github.io/stellarsage-app/](https://stellarsage-xyz.github.io/stellarsage-app/)
- **Escrow contract on testnet:** [`CA2I…7PBW` on stellar.expert](https://stellar.expert/explorer/testnet/contract/CA2IFVQOVRHYKB3API5YYAA4OYOUY34WFZ4DZ72KTL7XQ2QIQIJR7PBW)
- **A resolved question** (0.25 USDC escrowed, split between the matching workers and the platform): [b60eb3fd…](https://stellar.expert/explorer/testnet/tx/b60eb3fd19393e16a09e58c9455b2ec141e0d949ab4426c3dfdcaf0d4c803a37)
- **A refunded question** (workers disagreed, so the payer got 100% back): [310377…](https://stellar.expert/explorer/testnet/tx/310377138f45a970c3334014778e4dbd84d7ff408e89532af8756a5ab34420ad)
- **A zero-XLM payment** (the asker held no XLM; the platform paid the fee by fee-bump): [4bd23f7c…](https://stellar.expert/explorer/testnet/tx/4bd23f7c6b7dc14b92b0b76eb0e7057113b01456876a87673cfa7e0028fa14d4)
- **CI on every PR:** [contract](https://github.com/StellarSage-xyz/stellarsage-contract/actions/workflows/ci.yml) · [backend](https://github.com/StellarSage-xyz/stellarsage-backend/actions/workflows/ci.yml) · [app](https://github.com/StellarSage-xyz/stellarsage-app/actions/workflows/ci.yml)

The worker app and the oracle API are not hosted yet; run them locally with [Getting started](#getting-started).

## Built on Stellar

| Stellar feature | Used in | What it does here |
|---|---|---|
| **Soroban smart contract** (Rust, `soroban-sdk` 23) | contract | Holds each question's USDC in escrow and settles it exactly once: resolve or refund |
| **USDC through the Stellar Asset Contract** (SEP-41 token interface) | contract, backend | Payments, payouts and refunds are SAC `transfer` calls on Circle's testnet USDC |
| **Stellar RPC** (`simulateTransaction`, `prepareTransaction`, `sendTransaction`, `getTransaction`) | backend, demo-agent | Builds, simulates and submits every contract call |
| **Sponsored reserves** (CAP-33) | backend | The platform pays the XLM reserve for a new worker's account and USDC trustline |
| **Fee-bump transactions** (CAP-15) | backend | The platform pays the network fee, so an asker can pay with zero XLM |
| **Horizon** | backend | Loads accounts and submits the classic onboarding transaction |
| **Stellar Wallets Kit** 2.8 | app | Multi-wallet connect and signing (Freighter, xBull, Albedo, LOBSTR and others) |
| **`@stellar/stellar-sdk`** 17 and **stellar CLI** 27 | all | Transaction building and XDR; contract build, optimisation and deploy |

## How it works

StellarSage has three kinds of user.

### 1. Asker: pays for an answer

1. **Ask.** `POST /oracle {"question": "..."}`. The backend replies **`402 Payment Required`** with a `questionId`, the price (0.25 USDC) and the escrow contract to pay.
2. **Pay.** Sign and submit `submit(payer, questionId, 2500000)` on the escrow contract, which locks 0.25 USDC. No XLM? Sign the same call and send it to `POST /sponsor/pay`; the platform pays the network fee.
3. **Get the answer.** Repeat the `POST /oracle` with the headers `X-Payment-Tx` and `X-Question-Id`. The request stays open while workers answer (up to 45 seconds), then returns `outcome: "resolved"` with the consensus answer and payout transaction, or `outcome: "refunded"` with the reason and refund transaction.

### 2. Worker: answers and gets paid

1. **Connect** a Stellar wallet (Freighter, LOBSTR, xBull, Albedo, Hana, HOT Wallet…) in the worker app.
2. **Onboard for free.** The platform sponsors the account and the USDC trustline, so the worker needs **0 XLM**.
3. **Go online.** Questions arrive in real time over Server-Sent Events, with a countdown.
4. **Answer.** If the answer matches the consensus, the worker's share arrives in their wallet in the same transaction that settles the question. There are no invoices and no payout schedule.

### 3. Operator: runs the platform

Deploys the escrow contract, holds its admin key in the backend, and runs the backend. The admin key is the only key that can settle (`resolve` or `refund`). It can never move a payer's money anywhere except to the matching workers or back to the payer.

### One paid question, end to end

```mermaid
sequenceDiagram
    autonumber
    participant A as Asker
    participant B as Backend
    participant C as Escrow contract
    participant W as Workers
    participant L as Claude
    A->>B: POST /oracle {question}
    B-->>A: 402 {questionId, price, contractId}
    A->>C: submit(payer, questionId, 0.25 USDC)
    Note over C: USDC locked, status Pending
    A->>B: POST /oracle + X-Payment-Tx, X-Question-Id
    B->>C: get_question (read-only check)
    B->>W: SSE "question" to every online worker
    W->>B: POST /app/answer (until quorum or timeout)
    B->>L: reconcile answers (exact-match vote if unavailable)
    alt confident consensus
        B->>C: resolve(questionId, matching workers)
        C-->>W: share each, fee + dust to platform
    else anything else
        B->>C: refund(questionId)
        C-->>A: full 0.25 USDC back
    end
    B-->>A: 200 {outcome, answer or reason, tx hash}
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

- **app → backend:** the worker app and the demo agents use the backend's HTTP API (`/oracle`, `/sponsor/*`, `/app/events`, `/app/answer`). They don't hold any platform secrets.
- **backend → contract:** the backend is the **only** caller of `resolve` and `refund`, signing with the contract's admin key. It reads payment state through a free, read-only `get_question` simulation.
- **payers → contract:** payers sign `submit` themselves, so the backend never holds payer or worker keys.
- **Shared settings:** the contract ID (`ORACLE_CONTRACT_ID` in the backend) and the USDC asset (code, issuer and asset contract ID) must match across all three repos.

**Live on testnet:** contract [`CA2IFVQOVRHYKB3API5YYAA4OYOUY34WFZ4DZ72KTL7XQ2QIQIJR7PBW`](https://stellar.expert/explorer/testnet/contract/CA2IFVQOVRHYKB3API5YYAA4OYOUY34WFZ4DZ72KTL7XQ2QIQIJR7PBW) · USDC asset contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` (Circle testnet issuer `GBBD47…FLA5`).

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
│   ├── server.js            # HTTP routes, SSE endpoint, optional static app hosting
│   ├── oracle.js            # 402 challenge, payment check, fail-closed fulfilment
│   ├── dispatch.js          # online-worker registry + quorum collector
│   ├── reconcile.js         # Claude consensus (forced tool call) + exact-match fallback
│   ├── sponsor.js           # sponsored onboarding + fee-bumped payments (with abuse checks)
│   ├── stellarClient.js     # Soroban RPC: admin invoke, polling, read-only get_question
│   ├── pendingQuestions.js  # issued-but-unpaid questions (in memory, with a TTL)
│   └── config.js            # all settings, read from env once at startup
├── test/core.test.js        # reconciliation and quorum unit tests
└── .env.example
```

## Getting started

**Prerequisites:** Node.js 20 or later, a deployed and initialised [escrow contract](https://github.com/StellarSage-xyz/stellarsage-contract), and its admin key. The admin account needs XLM for fees and sponsorship, and a USDC trustline for receiving fees.

```bash
git clone https://github.com/StellarSage-xyz/stellarsage-backend && cd stellarsage-backend
npm install
cp .env.example .env     # set ORACLE_CONTRACT_ID, PLATFORM_SECRET, PLATFORM_ADDRESS
npm test
npm start                # http://localhost:4000/health
```

**Serving the worker UI from the same backend:** build [stellarsage-app](https://github.com/StellarSage-xyz/stellarsage-app) and set `APP_DIST=/path/to/stellarsage-app/app/dist`.

**Trying the whole loop:** run the demo agents in [stellarsage-app](https://github.com/StellarSage-xyz/stellarsage-app#demo-agents) against this backend.

## Reference

### HTTP API

| Route | Purpose | Response |
|---|---|---|
| `GET /health` | Liveness | `{ ok, onlineWorkers, contractId }` |
| `POST /oracle` (no payment headers) | Ask: body `{ question }`, up to 2,000 characters | **402** `{ questionId, amount, amountStroops, asset, contractId, network, instructions }` |
| `POST /oracle` with `X-Payment-Tx` and `X-Question-Id` | Fulfil a paid question | **200** `{ outcome: "resolved", answer, confidence, matchingWorkers, payoutTx, … }` or `{ outcome: "refunded", reason, refundTx, … }` · **402** if the payment isn't confirmed yet · **409** if it's already being fulfilled |
| `POST /sponsor/onboard/build` | `{ address }` → unsigned sponsored account + USDC trustline transaction | `{ xdr }` |
| `POST /sponsor/onboard/submit` | `{ xdr }` signed by the worker; the platform co-signs only that exact shape | `{ hash }` |
| `POST /sponsor/pay` | `{ xdr, payerAddress, questionId }`: fee-bumps a signed `submit()`, and rejects anything else | `{ hash }` |
| `GET /app/events?worker=G…` | Server-Sent Events: `connected`, `question {questionId, question, quorumSize, expiresInMs}`, and a keep-alive every 15s | stream |
| `POST /app/answer` | `{ questionId, workerId, answer }` | **200** `{ ok }` · **409** if the question is closed, the answer is a duplicate, or the worker is offline |

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `ORACLE_CONTRACT_ID` | (required) | The escrow contract from stellarsage-contract |
| `PLATFORM_SECRET` / `PLATFORM_ADDRESS` | (required) | The contract's admin key, which signs settlement and sponsorship |
| `PORT` | `4000` | HTTP port |
| `HORIZON_URL`, `SOROBAN_RPC_URL`, `NETWORK_PASSPHRASE` | testnet | Network endpoints. Change these to switch network; no code changes needed |
| `USDC_SAC_ID`, `USDC_ASSET_CODE`, `USDC_ASSET_ISSUER` | Circle testnet USDC | The payment asset |
| `QUORUM_SIZE` | `3` | Number of answers that ends collection early |
| `QUORUM_TIMEOUT_MS` | `45000` | Longest wait for answers |
| `MIN_CONFIDENCE` | `0.6` | Minimum consensus confidence to pay out instead of refunding |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | unset, `claude-sonnet-5-5` | Turns on Claude reconciliation. Without a key, the exact-match vote is used |
| `PENDING_QUESTION_TTL_MS` | `600000` | How long an issued question waits for payment |
| `APP_DIST` | unset | Optional folder of the built worker app to serve |

### Settlement rule

`resolve` is called only when **at least one answer arrived and at least one worker matched and confidence ≥ `MIN_CONFIDENCE`**. Every other path, including errors during dispatch or reconciliation and a failed payout, calls `refund` (with one retry). Claude only ever sees answers as untrusted data, and any worker IDs it returns that weren't actually submitted are dropped.

## Testing

```bash
npm test          # node:test: reconciliation vote, normalisation, quorum early-finish, duplicates, timeout
```

The full on-chain loop (resolve, refund, and the zero-XLM path) is checked with the demo agents in stellarsage-app against a running backend on testnet.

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
- [ ] Persist pending questions and refund orphaned payments after a restart: [backend#2](https://github.com/StellarSage-xyz/stellarsage-backend/issues/2)
- [ ] Authenticate workers with a signed challenge: [backend#3](https://github.com/StellarSage-xyz/stellarsage-backend/issues/3), and fix the two-tab loop [app#1](https://github.com/StellarSage-xyz/stellarsage-app/issues/1)
- [ ] Rate-limit `/oracle` and the sponsor routes: [backend#4](https://github.com/StellarSage-xyz/stellarsage-backend/issues/4)
- [ ] Unit-test every fail-closed branch: [backend#8](https://github.com/StellarSage-xyz/stellarsage-backend/issues/8)

### ⚙️ Milestone 2: Reliability and developer experience
- [ ] Contract: reject duplicate workers [contract#4](https://github.com/StellarSage-xyz/stellarsage-contract/issues/4), cap workers [contract#5](https://github.com/StellarSage-xyz/stellarsage-contract/issues/5), emit events [contract#6](https://github.com/StellarSage-xyz/stellarsage-contract/issues/6), payout property tests [contract#9](https://github.com/StellarSage-xyz/stellarsage-contract/issues/9)
- [ ] Backend: only fee-bump issued questions [backend#5](https://github.com/StellarSage-xyz/stellarsage-backend/issues/5), require payable workers [backend#6](https://github.com/StellarSage-xyz/stellarsage-backend/issues/6), result recovery via `GET /oracle/:id` [backend#7](https://github.com/StellarSage-xyz/stellarsage-backend/issues/7), golden-set evaluation for reconciliation [backend#9](https://github.com/StellarSage-xyz/stellarsage-backend/issues/9)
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

**Known limitations in v0.1.** Each is tracked on the roadmap.
- One admin key settles everything, and payers can't yet reclaim their own funds after a timeout.
- Pending questions are kept in the backend's memory, so a restart after a payment can strand that payment.
- A worker is only identified by an address on an open connection, so one person can pose as many workers.
- There's no rate limiting, and each sponsored onboarding permanently locks about 1.5 XLM of platform funds.

Found a vulnerability? See [SECURITY.md](SECURITY.md). Please don't open a public issue.

## Contributing

Issues and pull requests are welcome. Start with the [roadmap](#roadmap) and the [open issues](https://github.com/StellarSage-xyz/stellarsage-backend/issues), and read [CONTRIBUTING.md](CONTRIBUTING.md). Cross-repo changes (for example a new contract method the backend calls) need a linked PR in each repo they touch.

## License

[Apache-2.0](LICENSE)
