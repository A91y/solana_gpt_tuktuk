use anchor_lang::prelude::*;

declare_id!("FYthAYS1ks5aHtScTXZDpSZiKY5HjssjX1sswAb8dYjX");

pub mod errors;
pub mod instructions;
pub mod state;

use instructions::{callback, cancel_pending_task, close_agent, initialize, scheduled_query};
use state::{AgentConfig, LatestResponse};

pub const ORACLE_PROGRAM_ID: Pubkey =
    anchor_lang::solana_program::pubkey!("LLMrieZMpbJFwN52WgmBNMxYojrpRVYXdC1RCweEbab");

#[program]
pub mod solana_gpt_tuktuk {
    use super::*;

    pub fn initialize(
        ctx: Context<Initialize>,
        prompt: String,
        interval_secs: u64,
        oracle_seed: u8,
        task_id: u16,
    ) -> Result<()> {
        initialize::handler(ctx, prompt, interval_secs, oracle_seed, task_id)
    }

    pub fn scheduled_query(ctx: Context<ScheduledQuery>) -> Result<tuktuk_program::RunTaskReturnV0> {
        scheduled_query::handler(ctx)
    }

    pub fn callback_from_agent(
        ctx: Context<CallbackFromAgent>,
        response: String,
    ) -> Result<()> {
        callback::handler(ctx, response)
    }

    pub fn close_agent(ctx: Context<CloseAgent>) -> Result<()> {
        close_agent::handler(ctx)
    }

    pub fn cancel_pending_task(ctx: Context<CancelPendingTask>) -> Result<()> {
        cancel_pending_task::handler(ctx)
    }
}

#[derive(Accounts)]
#[instruction(prompt: String, interval_secs: u64)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(
        init,
        payer = owner,
        space = AgentConfig::BASE_SPACE,
        seeds = [b"agent_config", owner.key().as_ref()],
        bump,
    )]
    pub agent_config: Account<'info, AgentConfig>,

    #[account(
        init,
        payer = owner,
        space = LatestResponse::BASE_SPACE,
        seeds = [b"latest_response", agent_config.key().as_ref()],
        bump,
    )]
    pub latest_response: Account<'info, LatestResponse>,

    /// CHECK: oracle-owned counter, validated by oracle CPI
    #[account(mut)]
    pub counter: Account<'info, solana_gpt_oracle::Counter>,

    /// CHECK: oracle-owned context PDA, created by oracle CPI
    #[account(mut)]
    pub llm_context: UncheckedAccount<'info>,

    /// CHECK: address constraint enforces oracle program id
    #[account(address = ORACLE_PROGRAM_ID)]
    pub oracle_program: UncheckedAccount<'info>,

    #[account(mut)]
    pub task_queue: Account<'info, tuktuk_program::TaskQueueV0>,

    /// CHECK: PDA owned by this program, used as signer for tuktuk CPI
    #[account(seeds = [b"queue_authority"], bump)]
    pub queue_authority: UncheckedAccount<'info>,

    /// CHECK: validated by tuktuk program
    pub task_queue_authority: UncheckedAccount<'info>,

    /// CHECK: initialized by tuktuk CPI
    #[account(mut)]
    pub task: UncheckedAccount<'info>,

    pub tuktuk_program: Program<'info, tuktuk_program::tuktuk::program::Tuktuk>,
    pub system_program: Program<'info, System>,
    pub clock: Sysvar<'info, Clock>,
}

#[derive(Accounts)]
pub struct ScheduledQuery<'info> {
    #[account(
        mut,
        seeds = [b"agent_config", agent_config.owner.as_ref()],
        bump  = agent_config.bump,
    )]
    pub agent_config: Account<'info, AgentConfig>,

    /// CHECK: oracle-owned context account, address verified via agent_config
    #[account(mut, address = agent_config.llm_context)]
    pub llm_context: UncheckedAccount<'info>,

    /// CHECK: oracle-owned interaction PDA
    #[account(
        mut,
        seeds = [b"interaction", queue_authority.key().as_ref(), llm_context.key().as_ref()],
        seeds::program = ORACLE_PROGRAM_ID,
        bump,
    )]
    pub interaction: UncheckedAccount<'info>,

    /// CHECK: address constraint enforces oracle program id
    #[account(address = ORACLE_PROGRAM_ID)]
    pub oracle_program: UncheckedAccount<'info>,

    /// CHECK: PDA owned by this program, pays rent for oracle interaction account
    #[account(mut, seeds = [b"queue_authority"], bump)]
    pub queue_authority: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
    pub clock: Sysvar<'info, Clock>,
}

#[derive(Accounts)]
pub struct CancelPendingTask<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(
        seeds  = [b"agent_config", owner.key().as_ref()],
        bump   = agent_config.bump,
        has_one = owner,
    )]
    pub agent_config: Account<'info, AgentConfig>,

    /// CHECK: PDA signer for the dequeue CPI
    #[account(seeds = [b"queue_authority"], bump)]
    pub queue_authority: UncheckedAccount<'info>,

    /// CHECK: validated by tuktuk program
    pub task_queue_authority: UncheckedAccount<'info>,

    #[account(mut, address = agent_config.task_queue)]
    pub task_queue: Account<'info, tuktuk_program::TaskQueueV0>,

    /// CHECK: the pending task, validated by tuktuk program
    #[account(mut)]
    pub task: UncheckedAccount<'info>,

    pub tuktuk_program: Program<'info, tuktuk_program::tuktuk::program::Tuktuk>,
}

#[derive(Accounts)]
pub struct CloseAgent<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(
        mut,
        close  = owner,
        seeds  = [b"agent_config", owner.key().as_ref()],
        bump   = agent_config.bump,
        has_one = owner,
    )]
    pub agent_config: Account<'info, AgentConfig>,

    #[account(
        mut,
        close  = owner,
        seeds  = [b"latest_response", agent_config.key().as_ref()],
        bump   = latest_response.bump,
    )]
    pub latest_response: Account<'info, LatestResponse>,
}

#[derive(Accounts)]
pub struct CallbackFromAgent<'info> {
    /// CHECK: oracle identity PDA; signer + seeds::program constraints ensure
    /// only the oracle can sign for this address
    #[account(
        signer,
        seeds = [b"identity"],
        seeds::program = ORACLE_PROGRAM_ID,
        bump,
    )]
    pub identity: AccountInfo<'info>,

    #[account(
        mut,
        seeds = [b"latest_response", agent_config.key().as_ref()],
        bump  = latest_response.bump,
    )]
    pub latest_response: Account<'info, LatestResponse>,

    #[account(
        seeds = [b"agent_config", agent_config.owner.as_ref()],
        bump  = agent_config.bump,
    )]
    pub agent_config: Account<'info, AgentConfig>,
}
