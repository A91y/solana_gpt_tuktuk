/**
 * Local Tuktuk crank for devnet testing.
 *
 *   anchor run crank
 *
 * Polls the task queue and executes any tasks whose trigger timestamp has
 * passed. Displays the active prompt at startup and prints each new oracle
 * response as it arrives.  Runs until Ctrl-C.
 *
 * Override the queue name:  QUEUE_NAME=my-queue anchor run crank
 * Override poll interval:   CRANK_POLL_MS=5000  anchor run crank
 */

import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import {
  init as initTuktuk,
  taskKey,
  getTaskQueueForName,
  runTask,
} from "@helium/tuktuk-sdk";
import { PublicKey, Transaction } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";

// ── config ────────────────────────────────────────────────────────────────────

const PROGRAM_ID = new PublicKey("FYthAYS1ks5aHtScTXZDpSZiKY5HjssjX1sswAb8dYjX");

const makeQueueName = (pk: PublicKey) => `gpt-${pk.toBase58().slice(0, 8)}`;

const POLL_INTERVAL_MS = Number(process.env.CRANK_POLL_MS ?? 5_000);

// ── helpers ───────────────────────────────────────────────────────────────────

function queuedTaskIds(bitmap: Buffer): number[] {
  const out: number[] = [];
  for (let byte = 0; byte < bitmap.length; byte++) {
    const b = bitmap[byte];
    if (b === 0) continue;
    for (let bit = 0; bit < 8; bit++) {
      if ((b & (1 << bit)) !== 0) out.push(byte * 8 + bit);
    }
  }
  return out;
}

function dueAtSecs(trigger: any): number | null {
  if (trigger.now !== undefined) return 0;
  if (trigger.timestamp) return trigger.timestamp[0].toNumber();
  return null;
}

function printResponse(prompt: string, latest: any) {
  const ts = new Date(latest.respondedAt * 1000).toISOString();
  console.log(`\n[oracle response — query #${latest.queryIndex} at ${ts}]`);
  console.log(`  prompt:   ${prompt}`);
  console.log(`  response: ${latest.response}\n`);
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = new Program(
    JSON.parse(fs.readFileSync(
      path.resolve(process.cwd(), "target/idl/solana_gpt_tuktuk.json"), "utf-8"
    )),
    provider,
  );

  const tuktuk    = await initTuktuk(provider);
  const queueName = process.env.QUEUE_NAME ?? makeQueueName(provider.publicKey);
  const taskQueue = await getTaskQueueForName(tuktuk, queueName);

  if (!taskQueue) {
    throw new Error(`Queue '${queueName}' not found — run 'anchor run setup' first.`);
  }

  // Derive our program's PDAs
  const [agentConfig] = PublicKey.findProgramAddressSync(
    [Buffer.from("agent_config"), provider.publicKey.toBuffer()],
    PROGRAM_ID,
  );
  const [latestResponse] = PublicKey.findProgramAddressSync(
    [Buffer.from("latest_response"), agentConfig.toBuffer()],
    PROGRAM_ID,
  );

  // Display startup info including the active prompt
  const cfg = await (program.account as any).agentConfig.fetch(agentConfig);
  console.log("queue:         ", taskQueue.toBase58());
  console.log("crank turner:  ", provider.publicKey.toBase58());
  console.log("prompt:        ", cfg.prompt);
  console.log(`interval:       every ${cfg.intervalSecs}s`);

  const resp = await (program.account as any).latestResponse.fetch(latestResponse);
  if (resp.response) {
    console.log(`last response:  [query #${resp.queryIndex}] ${resp.response}`);
  } else {
    console.log("last response:  (none yet)");
  }
  console.log(`\npolling every ${POLL_INTERVAL_MS / 1000}s  (Ctrl-C to stop)\n`);

  let lastQueryIndex: number = resp.queryIndex;

  while (true) {
    try {
      const queueAcc = await tuktuk.account.taskQueueV0.fetch(taskQueue);
      const ids      = queuedTaskIds(Buffer.from(queueAcc.taskBitmap));
      const now      = Math.floor(Date.now() / 1000);

      // Show current query count so we can track if scheduled_query is executing
      const currentCfg = await (program.account as any).agentConfig.fetch(agentConfig);
      const queuedIds  = ids.length ? ids.join(", ") : "none";
      console.log(`[t=${now}] query_count=${currentCfg.queryCount}  queued_tasks=[${queuedIds}]`);

      for (const id of ids) {
        const taskPk = taskKey(taskQueue, id)[0];
        let taskAcc;
        try {
          taskAcc = await tuktuk.account.taskV0.fetch(taskPk);
        } catch {
          continue;
        }

        const dueAt = dueAtSecs(taskAcc.trigger);
        const secsUntilDue = dueAt !== null ? dueAt - now : null;
        if (dueAt === null || dueAt > now) {
          console.log(`  task ${id}: due in ${secsUntilDue}s`);
          continue;
        }

        console.log(`  cranking task id=${id} (${taskPk.toBase58()})`);
        try {
          const ixs = await runTask({
            program:     tuktuk,
            task:        taskPk,
            crankTurner: provider.publicKey,
          });
          const sig = await provider.sendAndConfirm(
            new Transaction().add(...ixs),
            [],
            { skipPreflight: true },
          );
          console.log(`  ✓ sig=${sig}`);
          console.log(`  https://solscan.io/tx/${sig}?cluster=devnet`);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error(`  ✗ task ${id}: ${msg}`);
        }
      }

      const latest = await (program.account as any).latestResponse.fetch(latestResponse);
      if (latest.queryIndex > lastQueryIndex && latest.response) {
        printResponse(cfg.prompt, latest);
        lastQueryIndex = latest.queryIndex;
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("poll cycle failed:", msg);
    }

    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
