/**
 * inspect.ts
 *
 * Prints the current on-chain state: AgentConfig + LatestResponse.
 *
 *   anchor run inspect
 */

import * as anchor from "@coral-xyz/anchor";
import { Program, AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";

const RPC_URL     = process.env.ANCHOR_PROVIDER_URL ?? "https://api.devnet.solana.com";
const WALLET_PATH = process.env.ANCHOR_WALLET ?? `${process.env.HOME}/.config/solana/id.json`;
const PROGRAM_ID  = new PublicKey("GptTkKYourProgramIDHere11111111111111111111");

async function main() {
  const keypair    = Keypair.fromSecretKey(
    Buffer.from(JSON.parse(fs.readFileSync(WALLET_PATH, "utf-8")))
  );
  const connection = new Connection(RPC_URL, "confirmed");
  const wallet     = new Wallet(keypair);
  const provider   = new AnchorProvider(connection, wallet, { commitment: "confirmed" });
  anchor.setProvider(provider);

  const idl = JSON.parse(
    fs.readFileSync(
      path.resolve(__dirname, "../target/idl/solana_gpt_tuktuk.json"),
      "utf-8"
    )
  );
  const program = new Program(idl, PROGRAM_ID, provider);

  const [agentConfig]    = PublicKey.findProgramAddressSync(
    [Buffer.from("agent_config"), keypair.publicKey.toBuffer()],
    PROGRAM_ID,
  );
  const [latestResponse] = PublicKey.findProgramAddressSync(
    [Buffer.from("latest_response"), agentConfig.toBuffer()],
    PROGRAM_ID,
  );

  console.log("─────────────────────────────────────────────────────");
  console.log("AgentConfig:    ", agentConfig.toBase58());
  console.log("LatestResponse: ", latestResponse.toBase58());
  console.log("─────────────────────────────────────────────────────\n");

  try {
    const cfg = await (program.account as any).agentConfig.fetch(agentConfig);
    console.log("AgentConfig:");
    console.log("  owner:          ", cfg.owner.toBase58());
    console.log("  llmContext:     ", cfg.llmContext.toBase58());
    console.log("  intervalSecs:   ", cfg.intervalSecs.toNumber());
    console.log("  prompt:         ", cfg.prompt);
    console.log("  queryCount:     ", cfg.queryCount.toNumber());
    console.log("  pendingTaskId:  ", cfg.pendingTaskId);
  } catch {
    console.log("AgentConfig: not found (run `anchor run setup` first)");
  }

  console.log();

  try {
    const resp = await (program.account as any).latestResponse.fetch(latestResponse);
    const ts   = new Date(resp.respondedAt.toNumber() * 1000);
    console.log("LatestResponse:");
    console.log("  queryIndex:     ", resp.queryIndex.toNumber());
    console.log("  respondedAt:    ", ts.toISOString());
    console.log("  response:\n");
    console.log("  ┌─────────────────────────────────────────────────");
    console.log("  │", resp.response || "(empty – no callback received yet)");
    console.log("  └─────────────────────────────────────────────────");
  } catch {
    console.log("LatestResponse: not found");
  }
}

main().catch(console.error);
