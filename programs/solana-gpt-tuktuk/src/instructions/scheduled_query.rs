use anchor_lang::prelude::*;
use anchor_lang::Discriminator;

use tuktuk_program::{
    tuktuk::types::TriggerV0,
    RunTaskReturnV0, TaskReturnV0, TransactionSourceV0,
};

use crate::{
    errors::GptTuktukError,
    instructions::initialize::{build_scheduled_query_compiled_tx, derive_interaction_pda},
    ScheduledQuery,
};

pub fn handler(ctx: Context<ScheduledQuery>) -> Result<RunTaskReturnV0> {
    let agent_config_key = ctx.accounts.agent_config.key();
    let interval_secs    = ctx.accounts.agent_config.interval_secs;

    // Derive latest_response pubkey for oracle callback metadata
    let (latest_response_key, _) = Pubkey::find_program_address(
        &[b"latest_response", agent_config_key.as_ref()],
        &crate::ID,
    );

    let agent_config  = &mut ctx.accounts.agent_config;
    let prompt        = agent_config.prompt.clone();
    let query_index   = agent_config
        .query_count
        .checked_add(1)
        .ok_or(GptTuktukError::ArithmeticOverflow)?;
    agent_config.query_count     = query_index;
    agent_config.pending_task_id = 0;

    let disc: [u8; 8] = crate::instruction::CallbackFromAgent::DISCRIMINATOR
        .try_into()
        .expect("discriminator is 8 bytes");

    let callback_extra_accounts = vec![
        solana_gpt_oracle::AccountMeta { pubkey: latest_response_key, is_signer: false, is_writable: true  },
        solana_gpt_oracle::AccountMeta { pubkey: agent_config_key,    is_signer: false, is_writable: false },
    ];

    let qa_bump   = ctx.bumps.queue_authority;
    let qa_seeds: &[&[u8]] = &[b"queue_authority", &[qa_bump]];

    solana_gpt_oracle::cpi::interact_with_llm(
        CpiContext::new_with_signer(
            ctx.accounts.oracle_program.to_account_info(),
            solana_gpt_oracle::cpi::accounts::InteractWithLlm {
                payer:           ctx.accounts.queue_authority.to_account_info(),
                interaction:     ctx.accounts.interaction.to_account_info(),
                context_account: ctx.accounts.llm_context.to_account_info(),
                system_program:  ctx.accounts.system_program.to_account_info(),
            },
            &[qa_seeds],
        ),
        prompt,
        crate::ID,
        disc,
        Some(callback_extra_accounts),
    )?;

    let next_deadline = ctx
        .accounts
        .clock
        .unix_timestamp
        .checked_add(interval_secs as i64)
        .ok_or(GptTuktukError::ArithmeticOverflow)?;

    let next_interaction = derive_interaction_pda(
        &ctx.accounts.queue_authority.key(),
        &ctx.accounts.llm_context.key(),
    );

    let compiled_tx = build_scheduled_query_compiled_tx(
        &agent_config_key,
        &ctx.accounts.llm_context.key(),
        &next_interaction,
        &ctx.accounts.queue_authority.key(),
        &ctx.accounts.oracle_program.key(),
    )?;

    Ok(RunTaskReturnV0 {
        tasks: vec![TaskReturnV0 {
            trigger:      TriggerV0::Timestamp(next_deadline),
            transaction:  TransactionSourceV0::CompiledV0(compiled_tx),
            crank_reward: Some(0),
            free_tasks:   1,
            description:  format!("gpt-query:{}", query_index),
        }],
        accounts: vec![],
    })
}
