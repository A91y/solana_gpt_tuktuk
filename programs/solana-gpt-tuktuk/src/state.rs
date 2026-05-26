use anchor_lang::prelude::*;

#[account]
#[derive(Default)]
pub struct AgentConfig {
    pub owner:           Pubkey,
    pub llm_context:     Pubkey,
    pub oracle_counter:  Pubkey,
    pub task_queue:      Pubkey,
    pub interval_secs:   u64,
    pub prompt:          String,
    pub query_count:     u64,
    pub pending_task_id: u16,
    pub bump:            u8,
}

impl AgentConfig {
    pub const BASE_SPACE: usize = 8 + 32 + 32 + 32 + 32 + 8 + 4 + 256 + 8 + 2 + 1 + 16;
}

#[account]
#[derive(Default)]
pub struct LatestResponse {
    pub agent_config: Pubkey,
    pub response:     String,
    pub responded_at: i64,
    pub query_index:  u64,
    pub bump:         u8,
}

impl LatestResponse {
    pub const BASE_SPACE: usize = 8 + 32 + 4 + 1024 + 8 + 8 + 1 + 16;
}
