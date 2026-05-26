use anchor_lang::prelude::*;

use crate::{errors::GptTuktukError, CallbackFromAgent};

#[event]
pub struct GptResponseReceived {
    pub agent_config: Pubkey,
    pub query_index:  u64,
    pub responded_at: i64,
}

pub fn handler(ctx: Context<CallbackFromAgent>, response: String) -> Result<()> {
    require!(ctx.accounts.identity.is_signer, GptTuktukError::UnauthorizedCallback);

    let now = Clock::get()?.unix_timestamp;
    let latest_response = &mut ctx.accounts.latest_response;
    let agent_config    = &ctx.accounts.agent_config;

    latest_response.response     = response;
    latest_response.responded_at = now;
    latest_response.query_index  = agent_config.query_count;

    emit!(GptResponseReceived {
        agent_config: agent_config.key(),
        query_index:  agent_config.query_count,
        responded_at: now,
    });

    Ok(())
}
