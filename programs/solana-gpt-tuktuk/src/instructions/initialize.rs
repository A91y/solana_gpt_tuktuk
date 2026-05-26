use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::AccountMeta as SolanaAccountMeta;
use anchor_lang::InstructionData;

use tuktuk_program::{
    compile_transaction,
    tuktuk::{
        cpi::{accounts::QueueTaskV0, queue_task_v0},
        types::TriggerV0,
    },
    types::QueueTaskArgsV0,
    TransactionSourceV0,
};

use crate::{errors::GptTuktukError, Initialize, ORACLE_PROGRAM_ID};

pub fn handler(
    ctx: Context<Initialize>,
    prompt: String,
    interval_secs: u64,
    _oracle_seed: u8,
    task_id: u16,
) -> Result<()> {
    require!(prompt.len() <= 256, GptTuktukError::PromptTooLong);
    require!(interval_secs >= 60, GptTuktukError::IntervalTooShort);

    let agent_config = &mut ctx.accounts.agent_config;
    agent_config.owner           = ctx.accounts.owner.key();
    agent_config.llm_context     = ctx.accounts.llm_context.key();
    agent_config.oracle_counter  = ctx.accounts.counter.key();
    agent_config.task_queue      = ctx.accounts.task_queue.key();
    agent_config.interval_secs   = interval_secs;
    agent_config.prompt          = prompt.clone();
    agent_config.query_count     = 0;
    agent_config.pending_task_id = task_id;
    agent_config.bump            = ctx.bumps.agent_config;

    let latest_response = &mut ctx.accounts.latest_response;
    latest_response.agent_config = agent_config.key();
    latest_response.response     = String::new();
    latest_response.responded_at = 0;
    latest_response.query_index  = 0;
    latest_response.bump         = ctx.bumps.latest_response;

    let system_prompt = format!("You are a Solana oracle agent. {}", prompt);
    solana_gpt_oracle::cpi::create_llm_context(
        CpiContext::new(
            ctx.accounts.oracle_program.to_account_info(),
            solana_gpt_oracle::cpi::accounts::CreateLlmContext {
                payer:           ctx.accounts.owner.to_account_info(),
                counter:         ctx.accounts.counter.to_account_info(),
                context_account: ctx.accounts.llm_context.to_account_info(),
                system_program:  ctx.accounts.system_program.to_account_info(),
            },
        ),
        system_prompt,
    )?;

    let first_interaction = derive_interaction_pda(
        &ctx.accounts.queue_authority.key(),
        &ctx.accounts.llm_context.key(),
    );

    let compiled_tx = build_scheduled_query_compiled_tx(
        &agent_config.key(),
        &ctx.accounts.llm_context.key(),
        &first_interaction,
        &ctx.accounts.queue_authority.key(),
        &ctx.accounts.oracle_program.key(),
    )?;

    let deadline = ctx
        .accounts
        .clock
        .unix_timestamp
        .checked_add(interval_secs as i64)
        .ok_or(GptTuktukError::ArithmeticOverflow)?;

    let qa_bump = ctx.bumps.queue_authority;
    let qa_seeds: &[&[u8]] = &[b"queue_authority", &[qa_bump]];

    queue_task_v0(
        CpiContext::new_with_signer(
            ctx.accounts.tuktuk_program.to_account_info(),
            QueueTaskV0 {
                payer:                ctx.accounts.owner.to_account_info(),
                queue_authority:      ctx.accounts.queue_authority.to_account_info(),
                task_queue:           ctx.accounts.task_queue.to_account_info(),
                task_queue_authority: ctx.accounts.task_queue_authority.to_account_info(),
                task:                 ctx.accounts.task.to_account_info(),
                system_program:       ctx.accounts.system_program.to_account_info(),
            },
            &[qa_seeds],
        ),
        QueueTaskArgsV0 {
            trigger:      TriggerV0::Timestamp(deadline),
            transaction:  TransactionSourceV0::CompiledV0(compiled_tx),
            crank_reward: Some(0),
            free_tasks:   1,
            id:           task_id,
            description:  format!("gpt-query:{}", task_id),
        },
    )?;

    Ok(())
}

pub fn derive_interaction_pda(payer: &Pubkey, context_account: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[b"interaction", payer.as_ref(), context_account.as_ref()],
        &ORACLE_PROGRAM_ID,
    )
    .0
}

pub fn build_scheduled_query_compiled_tx(
    agent_config:      &Pubkey,
    llm_context:       &Pubkey,
    interaction:       &Pubkey,
    queue_authority:   &Pubkey,
    oracle_program_id: &Pubkey,
) -> Result<tuktuk_program::CompiledTransactionV0> {
    let accounts = vec![
        SolanaAccountMeta::new(*agent_config,               false),
        SolanaAccountMeta::new(*llm_context,                false),
        SolanaAccountMeta::new(*interaction,                false),
        SolanaAccountMeta::new_readonly(*oracle_program_id, false),
        SolanaAccountMeta::new(*queue_authority,            false),
        SolanaAccountMeta::new_readonly(anchor_lang::solana_program::system_program::ID, false),
        SolanaAccountMeta::new_readonly(anchor_lang::solana_program::sysvar::clock::ID,  false),
    ];

    let ix = anchor_lang::solana_program::instruction::Instruction {
        program_id: crate::ID,
        accounts,
        data: crate::instruction::ScheduledQuery {}.data(),
    };

    let (compiled, _) = compile_transaction(vec![ix], vec![])
        .map_err(|_| error!(GptTuktukError::ArithmeticOverflow))?;

    Ok(compiled)
}
