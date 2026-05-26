/**
 * Local Tuktuk crank for devnet testing.
 *
 *   anchor run crank
 *
 * Polls the task queue and executes any tasks whose trigger timestamp has
 * passed.  Runs until Ctrl-C.
 *
 * Override the queue name:  QUEUE_NAME=my-queue anchor run crank
 * Override poll interval:   CRANK_POLL_MS=5000  anchor run crank
 */

import * as anchor from "@coral-xyz/anchor";
import {
  init as initTuktuk,
  taskKey,
  getTaskQueueForName,
  runTask,
} from "@helium/tuktuk-sdk";
import { Transaction } from "@solana/web3.js";

// ── config ────────────────────────────────────────────────────────────────────

// Must match the name used in setup.ts (wallet-scoped to avoid collisions).
const makeQueueName = (pk: anchor.web3.PublicKey) =>
  `gpt-${pk.toBase58().slice(0, 8)}`;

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

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const tuktuk    = await initTuktuk(provider);
  const queueName = process.env.QUEUE_NAME ?? makeQueueName(provider.publicKey);
  const taskQueue = await getTaskQueueForName(tuktuk, queueName);

  if (!taskQueue) {
    throw new Error(`Queue '${queueName}' not found — run 'anchor run setup' first.`);
  }

  console.log("queue:         ", taskQueue.toBase58());
  console.log("crank turner:  ", provider.publicKey.toBase58());
  console.log(`polling every ${POLL_INTERVAL_MS / 1000}s  (Ctrl-C to stop)\n`);

  while (true) {
    try {
      const queueAcc = await tuktuk.account.taskQueueV0.fetch(taskQueue);
      const ids      = queuedTaskIds(Buffer.from(queueAcc.taskBitmap));
      const now      = Math.floor(Date.now() / 1000);

      for (const id of ids) {
        const taskPk = taskKey(taskQueue, id)[0];
        let taskAcc;
        try {
          taskAcc = await tuktuk.account.taskV0.fetch(taskPk);
        } catch {
          continue;
        }

        const dueAt = dueAtSecs(taskAcc.trigger);
        if (dueAt === null || dueAt > now) continue;

        console.log(`[t=${now}] cranking task id=${id} (${taskPk.toBase58()})`);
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
          console.log(`  ✓ task ${id}  sig=${sig}`);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error(`  ✗ task ${id}: ${msg}`);
        }
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("poll cycle failed:", msg);
    }

    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
