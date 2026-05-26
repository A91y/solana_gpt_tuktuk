# solana-gpt-tuktuk

An Anchor program on Solana devnet that periodically queries an AI oracle (Magicblock's `solana-gpt-oracle`) using Helium's Tuktuk on-chain task scheduler. The oracle's response is stored on-chain and emitted as an event.

---

## Overview

```
┌─────────────────────────────────────────────────────────────────┐
│                         Tuktuk Scheduler                        │
│                                                                 │
│  Task Queue  ──► run_task_v0 ──► scheduled_query (our program) │
│      ▲                                   │                      │
│      │                                   │ RunTaskReturnV0      │
│      └───────────────────────────────────┘ (re-queue next task) │
└─────────────────────────────────────────────────────────────────┘
                              │
                              │ interact_with_llm CPI
                              ▼
                    solana-gpt-oracle program
                              │
                              │ callback_from_agent CPI (async)
                              ▼
                    our program stores response
                    in LatestResponse account
```

### What happens on each cycle

1. The **crank** (a local script) polls the Tuktuk task queue every 5 seconds.
2. When a task is due, the crank submits `run_task_v0` to Tuktuk.
3. Tuktuk CPI-calls our program's **`scheduled_query`** instruction.
4. `scheduled_query` calls `interact_with_llm` on the oracle (via CPI), passing:
   - The stored prompt
   - Our program ID + `callback_from_agent` discriminator, so the oracle knows where to call back
   - The `latest_response` and `agent_config` addresses as callback extra accounts
5. `scheduled_query` returns a `RunTaskReturnV0` with the next task's compiled transaction (same accounts, trigger = `now + interval_secs`). Tuktuk queues it — no re-entrancy.
6. The oracle's off-chain agent reads the `interaction` account, calls the AI model, and invokes **`callback_from_agent`** on our program.
7. `callback_from_agent` stores the response in `LatestResponse` and emits a `GptResponseReceived` event.

---

## Architecture

### On-chain accounts

| Account | Seeds | Description |
|---|---|---|
| `AgentConfig` | `["agent_config", owner]` | Stores prompt, interval, llm_context address, task queue address, query count |
| `LatestResponse` | `["latest_response", agent_config]` | Stores the most recent oracle response + timestamp |
| `queue_authority` | `["queue_authority"]` | PDA owned by this program. Signs oracle CPIs and Tuktuk CPIs. Holds SOL to pay interaction account rent |

### External programs

| Program | ID | Role |
|---|---|---|
| `solana-gpt-oracle` | `LLMrieZMpbJFwN52WgmBNMxYojrpRVYXdC1RCweEbab` | Magicblock AI oracle. Receives `interact_with_llm`, calls AI, calls back |
| `tuktuk` | `tuktukUrfhXT6ZT77QTU8RQtvgL967uRuVagWF57zVA` | Helium on-chain task scheduler |

### Instructions

| Instruction | Caller | Description |
|---|---|---|
| `initialize` | Owner wallet | Creates `AgentConfig` + `LatestResponse`, sets up LLM context via oracle CPI, queues first task |
| `scheduled_query` | Tuktuk (via crank) | Fires oracle query, returns next task to Tuktuk for re-queueing |
| `callback_from_agent` | Oracle identity PDA | Stores AI response, emits event |
| `cancel_pending_task` | Owner wallet | Dequeues a pending task via Tuktuk CPI (used by `setup` before reinitializing) |
| `close_agent` | Owner wallet | Closes `AgentConfig` + `LatestResponse`, returning rent to owner |

### Re-entrancy solution

Tuktuk's `run_task_v0` calls our program. If our program then called Tuktuk's `queue_task_v0` directly, Solana would reject it as a re-entrant CPI. Instead, `scheduled_query` returns `RunTaskReturnV0` — a Borsh-serialized return value that Tuktuk reads after the inner instruction exits and uses to queue the next task itself.

---

## Project layout

```
programs/
  solana-gpt-tuktuk/src/
    lib.rs                    # #[program] entry points + all #[derive(Accounts)] structs
    state.rs                  # AgentConfig + LatestResponse account definitions
    errors.rs                 # GptTuktukError enum
    instructions/
      initialize.rs           # initialize handler; builds compiled tx for Tuktuk
      scheduled_query.rs      # fires oracle CPI; returns next task to Tuktuk
      callback.rs             # stores oracle response; emits GptResponseReceived
      cancel_pending_task.rs  # dequeues a task via Tuktuk CPI
      close_agent.rs          # closes agent accounts

scripts/
  setup.ts                    # one-time devnet setup (task queue, register authority, initialize)
  crank.ts                    # local crank loop — polls queue and executes due tasks

tests/
  solana-gpt-tuktuk.ts        # devnet test suite (4 tests)
```

---

## Prerequisites

- Rust + Cargo
- [Anchor CLI](https://www.anchor-lang.com/docs/installation) `0.31.1`
- Solana CLI with a funded devnet keypair at `~/.config/solana/id.json`
- Node.js / Yarn

---

## Setup

### 1. Build

```bash
unset CARGO_TARGET_DIR   # prevent stale build artifacts
anchor build
```

### 2. Deploy

```bash
unset CARGO_TARGET_DIR
anchor deploy
```

The program deploys to `FYthAYS1ks5aHtScTXZDpSZiKY5HjssjX1sswAb8dYjX` (already set in `Anchor.toml`).

### 3. Install JS dependencies

```bash
yarn install
```

### 4. One-time setup

```bash
anchor run setup
```

This script (idempotent — safe to re-run):

1. **Funds `queue_authority`** with 0.05 SOL if balance is below 0.01 SOL (pays oracle interaction account rent)
2. **Creates a Tuktuk task queue** named `gpt-<first-8-chars-of-wallet>` (wallet-scoped to avoid devnet collisions) — skips if it already exists
3. **Registers `queue_authority`** as an authorised signer on the task queue — skips if already registered
4. If `AgentConfig` already exists: **cancels the pending task** via `cancel_pending_task` CPI, then **closes `AgentConfig` + `LatestResponse`** via `close_agent`
5. **Calls `initialize`**: creates `AgentConfig`, creates the LLM context on the oracle, and queues the first Tuktuk task

At the end it prints the `taskQueue` and `taskQueueAuthority` addresses — update `tests/solana-gpt-tuktuk.ts` if they change.

---

## Running the crank

```bash
anchor run crank
```

Polls the task queue every 5 seconds and executes any due tasks. Runs until `Ctrl-C`.

Optional environment variables:

| Variable | Default | Description |
|---|---|---|
| `QUEUE_NAME` | `gpt-<wallet-prefix>` | Override the task queue name to look up |
| `CRANK_POLL_MS` | `5000` | Polling interval in milliseconds |

The crank signs transactions with the wallet from `ANCHOR_WALLET` (defaults to `~/.config/solana/id.json`). You pay the Solana transaction fee (~0.000005 SOL) per crank submission.

---

## Running the tests

Tests run against **devnet** and assume `anchor run setup` has been run at least once.

```bash
anchor test --skip-deploy --skip-local-validator
```

### Test suite (`tests/solana-gpt-tuktuk.ts`)

| Test | What it checks |
|---|---|
| **initialize creates AgentConfig and LatestResponse** | Calls `initialize` (skips if already exists); verifies prompt, interval, and query count stored correctly |
| **agentConfig state is valid after initialize** | Reads state and asserts prompt matches and query count is non-negative |
| **waits up to 90s for GPT oracle callback** | Polls `LatestResponse` every 5 s for up to 90 s; passes if a response arrives, soft-passes if not (crank may not be running in CI) |
| **callback_from_agent is rejected without oracle signer** | Sends `callback_from_agent` without the oracle identity PDA signing — expects an error |

> **Note**: test 3 only receives a response if `anchor run crank` is running concurrently AND a task is due within the 90-second window. It is intentionally a soft failure when no crank is running.

---

## Re-initializing after a redeploy

`anchor run setup` handles this automatically:

1. Reads `pending_task_id` from the existing `AgentConfig`
2. Calls `cancel_pending_task` to dequeue the old task from Tuktuk
3. Calls `close_agent` to close `AgentConfig` + `LatestResponse`
4. Re-runs `initialize` with a fresh compiled transaction matching the new program binary

---

## Known issues

### Oracle callback not received

**Status:** Under investigation.

**Symptom:** `anchor run crank` successfully executes `scheduled_query` on every interval (observable via `query_count` incrementing in the crank output), but `LatestResponse` is never updated — the crank always prints `last response: (none yet)`.

**Root cause:** The on-chain side is fully functional:
- Tuktuk schedules and executes the `scheduled_query` task correctly.
- `scheduled_query` calls the `interact_with_llm` CPI on the Magicblock oracle program (`LLMrieZMpbJFwN52WgmBNMxYojrpRVYXdC1RCweEbab`), which creates/updates the `interaction` account with our prompt and callback metadata.
- The `interaction` account data is correct (verified on-chain: prompt stored, callback discriminator set, extra accounts registered).

The missing piece is the **Magicblock oracle off-chain service** — the background relayer that watches for `interaction` accounts on devnet, sends the prompt to the LLM, and submits the `callback_from_llm` transaction back to our program. After 7 executions, zero callback transactions have ever touched the `interaction` account (`GT5sSd5SGr23U8Q564zZTiQ2Hg2Gk6PEmHh8uxXXywnS`), confirming the service is not active or not processing our program's requests.

**Next steps:**
- Check for issues with the oracle service.
- Once the oracle service responds, `callback_from_agent` will be called by the oracle's `identity` PDA signer, `LatestResponse` will be written, and the crank will print the response automatically.

---

## Cost breakdown

| Fee | Who pays | Amount |
|---|---|---|
| Solana tx fee (crank) | Whoever runs `anchor run crank` | ~0.000005 SOL per execution |
| Oracle interaction rent | `queue_authority` PDA | ~0.00089 SOL (refunded after callback) |
| Task re-queueing | Tuktuk task queue balance | Tuktuk manages from queue's pre-funded lamports |
| Account creation (setup) | Owner wallet | One-time rent for `AgentConfig` + `LatestResponse` |
