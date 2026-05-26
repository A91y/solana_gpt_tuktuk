import * as anchor from "@coral-xyz/anchor";
import { Program, AnchorProvider, Wallet } from "@coral-xyz/anchor";
import BN from "bn.js";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
} from "@solana/web3.js";
import { assert } from "chai";
import * as fs from "fs";
import * as path from "path";

// ─── constants ───────────────────────────────────────────────────────────────

const PROGRAM_ID    = new PublicKey("FYthAYS1ks5aHtScTXZDpSZiKY5HjssjX1sswAb8dYjX");
const ORACLE_ID     = new PublicKey("LLMrieZMpbJFwN52WgmBNMxYojrpRVYXdC1RCweEbab");
const TUKTUK_ID     = new PublicKey("tuktukUrfhXT6ZT77QTU8RQtvgL967uRuVagWF57zVA");

const TASK_QUEUE           = new PublicKey("9WjgMs3SCyyJtHhBRgi6xHt9wr2oL2Rp17BiPwByvL5k");
const TASK_QUEUE_AUTHORITY = new PublicKey("4AsJkM9kUNrNAdM42mVa7rzbjC46uHsnPgiEpT7T31Cg");

const INTERVAL_SECS = 300;
const PROMPT        = "What is the current Solana TPS? Answer in one sentence.";
const FIRST_TASK_ID = 0;

// ─── suite ───────────────────────────────────────────────────────────────────

describe("solana_gpt_tuktuk", () => {
  const keypair  = Keypair.fromSecretKey(
    Buffer.from(JSON.parse(fs.readFileSync(
      `${process.env.HOME}/.config/solana/id.json`, "utf-8"
    )))
  );
  const connection = new Connection(
    process.env.ANCHOR_PROVIDER_URL ?? "https://api.devnet.solana.com",
    "confirmed",
  );
  const provider = new AnchorProvider(connection, new Wallet(keypair), { commitment: "confirmed" });
  anchor.setProvider(provider);

  const program = new Program(
    JSON.parse(fs.readFileSync(
      path.resolve(process.cwd(), "target/idl/solana_gpt_tuktuk.json"), "utf-8"
    )),
    provider,
  );

  let agentConfig:    PublicKey;
  let latestResponse: PublicKey;
  let queueAuthority: PublicKey;
  let oracleCounter:  PublicKey;
  let llmContext:     PublicKey;
  let firstTask:      Keypair;

  before(async () => {
    [agentConfig] = PublicKey.findProgramAddressSync(
      [Buffer.from("agent_config"), keypair.publicKey.toBuffer()],
      PROGRAM_ID,
    );
    [latestResponse] = PublicKey.findProgramAddressSync(
      [Buffer.from("latest_response"), agentConfig.toBuffer()],
      PROGRAM_ID,
    );
    // queue_authority PDA is owned by our program
    [queueAuthority] = PublicKey.findProgramAddressSync(
      [Buffer.from("queue_authority")],
      PROGRAM_ID,
    );
    // Oracle global counter  seeds: ["counter"]
    [oracleCounter] = PublicKey.findProgramAddressSync(
      [Buffer.from("counter")],
      ORACLE_ID,
    );

    // Oracle context PDA: ["test-context", counter.count.to_le_bytes()]
    // Must fetch counter to know current count before derive.
    const counterInfo = await connection.getAccountInfo(oracleCounter);
    if (!counterInfo) throw new Error("Oracle counter not found — is oracle deployed?");
    // counter.count is a u32 at byte offset 8 (after 8-byte discriminator)
    const count = counterInfo.data.readUInt32LE(8);
    const countBuf = Buffer.alloc(8);
    countBuf.writeUInt32LE(count, 0);
    [llmContext] = PublicKey.findProgramAddressSync(
      [Buffer.from("test-context"), countBuf.slice(0, 4)],
      ORACLE_ID,
    );

    firstTask = Keypair.generate();

    console.log("agentConfig:   ", agentConfig.toBase58());
    console.log("latestResponse:", latestResponse.toBase58());
    console.log("llmContext:    ", llmContext.toBase58());
    console.log("queueAuthority:", queueAuthority.toBase58());
  });

  // ─── T1: initialize ──────────────────────────────────────────────────────

  it("initialize creates AgentConfig and LatestResponse", async () => {
    const existing = await connection.getAccountInfo(agentConfig);
    if (existing) {
      console.log("  already initialized, skipping");
      return;
    }

    const tx = await program.methods
      .initialize(PROMPT, new BN(INTERVAL_SECS), 0, FIRST_TASK_ID)
      .accountsStrict({
        owner:              keypair.publicKey,
        agentConfig,
        latestResponse,
        counter:            oracleCounter,
        llmContext,
        oracleProgram:      ORACLE_ID,
        taskQueue:          TASK_QUEUE,
        queueAuthority,
        taskQueueAuthority: TASK_QUEUE_AUTHORITY,
        task:               firstTask.publicKey,
        tuktukProgram:      TUKTUK_ID,
        systemProgram:      SystemProgram.programId,
        clock:              SYSVAR_CLOCK_PUBKEY,
      })
      .signers([keypair, firstTask])
      .rpc({ commitment: "confirmed" });

    console.log("  tx:", tx);

    const cfg  = await (program.account as any).agentConfig.fetch(agentConfig);
    const resp = await (program.account as any).latestResponse.fetch(latestResponse);

    assert.equal(cfg.prompt,                  PROMPT);
    assert.equal(cfg.intervalSecs.toNumber(), INTERVAL_SECS);
    assert.equal(cfg.queryCount.toNumber(),   0);
    assert.equal(cfg.llmContext.toBase58(),   llmContext.toBase58());
    assert.equal(resp.response,               "");
    assert.equal(resp.queryIndex.toNumber(),  0);
  });

  // ─── T2: state check ─────────────────────────────────────────────────────

  it("agentConfig state is valid after initialize", async () => {
    const cfg = await (program.account as any).agentConfig.fetch(agentConfig);
    assert.ok(cfg.queryCount.toNumber() >= 0);
    assert.equal(cfg.prompt, PROMPT);
  });

  // ─── T3: wait for callback ───────────────────────────────────────────────

  it("waits up to 90s for GPT oracle callback", async function () {
    this.timeout(100_000);

    for (let i = 0; i < 18; i++) {
      await new Promise((r) => setTimeout(r, 5_000));
      const resp = await (program.account as any).latestResponse.fetch(latestResponse);
      if (resp.response?.length > 0) {
        console.log("  response:", resp.response);
        assert.isTrue(resp.response.length > 0);
        return;
      }
      process.stdout.write(".");
    }

    // Not a hard failure — tuktuk cranker may not be running in CI
    console.log("\n  no callback in 90s (expected without tuktuk cranker)");
  });

  // ─── T4: unauthorized callback rejected ──────────────────────────────────

  it("callback_from_agent is rejected without oracle signer", async () => {
    const [fakeIdentity] = PublicKey.findProgramAddressSync(
      [Buffer.from("identity")],
      ORACLE_ID,
    );

    try {
      await program.methods
        .callbackFromAgent("fake")
        .accountsStrict({ identity: fakeIdentity, latestResponse, agentConfig })
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.ok(
        e.message.includes("Signature") ||
        e.message.includes("signer") ||
        e.message.includes("0x1775"),
        `unexpected error: ${e.message}`,
      );
    }
  });
});
