/**
 * One-time setup script. Run after `anchor deploy`:
 *
 *   anchor run setup
 *
 * Does:
 *   1. Creates a Tuktuk task queue (idempotent — skips if already exists)
 *   2. Registers our program's queue_authority PDA on the queue
 *   3. Funds the queue with 0.05 SOL for crank rewards
 *   4. Calls `initialize` on our program
 *
 * Prints the task queue address at the end — update the test if needed.
 */

import * as anchor from "@coral-xyz/anchor";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  init as initTuktuk,
  createTaskQueue,
  getTaskQueueForName,
  taskQueueAuthorityKey,
  nextAvailableTaskIds,
  taskKey,
} from "@helium/tuktuk-sdk";
import * as fs from "fs";
import * as path from "path";

// ── config ────────────────────────────────────────────────────────────────────

const RPC_URL     = process.env.ANCHOR_PROVIDER_URL ?? "https://api.devnet.solana.com";
const WALLET_PATH = process.env.ANCHOR_WALLET ?? `${process.env.HOME}/.config/solana/id.json`;
const PROGRAM_ID  = new PublicKey("FYthAYS1ks5aHtScTXZDpSZiKY5HjssjX1sswAb8dYjX");
const ORACLE_ID   = new PublicKey("LLMrieZMpbJFwN52WgmBNMxYojrpRVYXdC1RCweEbab");
const TUKTUK_ID   = new PublicKey("tuktukUrfhXT6ZT77QTU8RQtvgL967uRuVagWF57zVA");

const PROMPT        = "What is the current Solana TPS? Answer in one sentence.";
const INTERVAL_SECS = 300;
// Wallet-scoped name avoids collisions with other devnet users.
// Must be ≤32 chars (tuktuk on-chain limit).
const makeQueueName = (pk: PublicKey) => `gpt-${pk.toBase58().slice(0, 8)}`;

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  const keypair  = Keypair.fromSecretKey(
    Buffer.from(JSON.parse(fs.readFileSync(WALLET_PATH, "utf-8")))
  );
  const connection = new Connection(RPC_URL, "confirmed");
  const provider   = new AnchorProvider(connection, new Wallet(keypair), { commitment: "confirmed" });
  anchor.setProvider(provider);

  const program = new anchor.Program(
    JSON.parse(fs.readFileSync(
      path.resolve(__dirname, "../target/idl/solana_gpt_tuktuk.json"), "utf-8"
    )),
    provider,
  );

  const tuktuk = await initTuktuk(provider);
  const QUEUE_NAME = makeQueueName(keypair.publicKey);

  // ── PDAs ──────────────────────────────────────────────────────────────────────

  const [agentConfig] = PublicKey.findProgramAddressSync(
    [Buffer.from("agent_config"), keypair.publicKey.toBuffer()],
    PROGRAM_ID,
  );
  const [latestResponse] = PublicKey.findProgramAddressSync(
    [Buffer.from("latest_response"), agentConfig.toBuffer()],
    PROGRAM_ID,
  );
  const [queueAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from("queue_authority")],
    PROGRAM_ID,
  );

  // Oracle global counter seeds: ["counter"]
  const [oracleCounter] = PublicKey.findProgramAddressSync(
    [Buffer.from("counter")],
    ORACLE_ID,
  );

  // Oracle context PDA: ["test-context", counter.count (u32 LE)]
  // Must read current count from chain so we know which slot will be created.
  const counterInfo = await connection.getAccountInfo(oracleCounter);
  if (!counterInfo) throw new Error("Oracle counter not found — is the oracle deployed to devnet?");
  const count    = counterInfo.data.readUInt32LE(8); // u32 after 8-byte discriminator
  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32LE(count, 0);
  const [llmContext] = PublicKey.findProgramAddressSync(
    [Buffer.from("test-context"), countBuf],
    ORACLE_ID,
  );

  console.log("wallet:        ", keypair.publicKey.toBase58());
  console.log("agentConfig:   ", agentConfig.toBase58());
  console.log("latestResponse:", latestResponse.toBase58());
  console.log("llmContext:    ", llmContext.toBase58());
  console.log("queueAuthority:", queueAuthority.toBase58());

  // ── 0. Fund queue_authority so it can pay oracle interaction rent ────────────

  const qaBalance = await connection.getBalance(queueAuthority);
  if (qaBalance < 0.01 * LAMPORTS_PER_SOL) {
    const fundQaTx = new anchor.web3.Transaction().add(
      SystemProgram.transfer({
        fromPubkey: keypair.publicKey,
        toPubkey:   queueAuthority,
        lamports:   0.05 * LAMPORTS_PER_SOL,
      })
    );
    await provider.sendAndConfirm(fundQaTx);
    console.log("queue_authority funded with 0.05 SOL");
  } else {
    console.log("queue_authority already funded:", (qaBalance / LAMPORTS_PER_SOL).toFixed(4), "SOL");
  }

  // ── 1. Create task queue ──────────────────────────────────────────────────────

  let taskQueue: PublicKey;

  const existingQueue = await getTaskQueueForName(tuktuk, QUEUE_NAME);

  if (existingQueue) {
    taskQueue = existingQueue;
    console.log("reusing task queue:", taskQueue.toBase58());
  } else {
    console.log("creating task queue...");
    const builder = await createTaskQueue(tuktuk, {
      name:           QUEUE_NAME,
      capacity:       10,
      minCrankReward: new anchor.BN(0),
      staleTaskAge:   600,
      lookupTables:   [],
    });
    const { pubkeys } = await builder.rpcAndKeys();
    taskQueue = pubkeys.taskQueue as PublicKey;
    console.log("task queue created:", taskQueue.toBase58());

    // Fund queue for crank rewards (on top of min_deposit already transferred by tuktuk)
    const fundTx = new anchor.web3.Transaction().add(
      SystemProgram.transfer({
        fromPubkey: keypair.publicKey,
        toPubkey:   taskQueue,
        lamports:   0.05 * LAMPORTS_PER_SOL,
      })
    );
    await provider.sendAndConfirm(fundTx);
    console.log("queue funded with 0.05 SOL");
  }

  // ── 2. Register queue_authority on queue (idempotent) ────────────────────────

  const [taskQueueAuthority] = taskQueueAuthorityKey(taskQueue, queueAuthority);
  const authInfo = await connection.getAccountInfo(taskQueueAuthority);
  if (!authInfo) {
    console.log("registering queue authority...");
    await (tuktuk.methods as any)
      .addQueueAuthorityV0()
      .accounts({
        payer:           keypair.publicKey,
        updateAuthority: keypair.publicKey,
        queueAuthority,
        taskQueue,
      })
      .rpc();
    console.log("queue authority registered:", taskQueueAuthority.toBase58());
  } else {
    console.log("queue authority already registered:", taskQueueAuthority.toBase58());
  }

  // ── 3. Initialize program (close existing state first to refresh compiled tx) ─

  const agentInfo = await connection.getAccountInfo(agentConfig);
  if (agentInfo) {
    console.log("\ncancelling pending task and closing agentConfig...");

    const agentConfigAcc = await (program.account as any).agentConfig.fetch(agentConfig);
    const pendingTaskId: number = agentConfigAcc.pendingTaskId;
    const [pendingTask] = taskKey(taskQueue, pendingTaskId);
    const taskInfo = await connection.getAccountInfo(pendingTask);

    if (taskInfo) {
      await (program.methods as any)
        .cancelPendingTask()
        .accountsStrict({
          owner:              keypair.publicKey,
          agentConfig,
          queueAuthority,
          taskQueueAuthority,
          taskQueue,
          task:               pendingTask,
          tuktukProgram:      TUKTUK_ID,
        })
        .rpc({ commitment: "confirmed" });
      console.log(`cancelled task id=${pendingTaskId}`);
    } else {
      console.log(`task id=${pendingTaskId} already closed`);
    }

    await (program.methods as any)
      .closeAgent()
      .accountsStrict({
        owner:          keypair.publicKey,
        agentConfig,
        latestResponse,
      })
      .rpc({ commitment: "confirmed" });
    console.log("closed agentConfig — reinitializing...");
  }

  // Pick a free task ID from the queue bitmap
  const queueAcc = await tuktuk.account.taskQueueV0.fetch(taskQueue);
  const [taskId] = nextAvailableTaskIds(queueAcc.taskBitmap, 1);
  const [firstTask] = taskKey(taskQueue, taskId);

  console.log(`\ncalling initialize (taskId=${taskId})...`);
  const tx = await (program.methods as any)
    .initialize(PROMPT, new anchor.BN(INTERVAL_SECS), 0, taskId)
    .accountsStrict({
      owner:              keypair.publicKey,
      agentConfig,
      latestResponse,
      counter:            oracleCounter,
      llmContext,
      oracleProgram:      ORACLE_ID,
      taskQueue,
      queueAuthority,
      taskQueueAuthority,
      task:               firstTask,
      tuktukProgram:      TUKTUK_ID,
      systemProgram:      SystemProgram.programId,
      clock:              SYSVAR_CLOCK_PUBKEY,
    })
    .rpc({ commitment: "confirmed" });

  console.log("initialize tx:", tx);
  console.log(`\nagent is live — fires every ${INTERVAL_SECS}s`);

  console.log("\n─────────────────────────────────────────────────────");
  console.log("taskQueue:          ", taskQueue.toBase58());
  console.log("taskQueueAuthority: ", taskQueueAuthority.toBase58());
  console.log("─────────────────────────────────────────────────────");
  console.log("Update TASK_QUEUE / TASK_QUEUE_AUTHORITY in the test if these are new.");
}

main().catch((e) => { console.error(e); process.exit(1); });
