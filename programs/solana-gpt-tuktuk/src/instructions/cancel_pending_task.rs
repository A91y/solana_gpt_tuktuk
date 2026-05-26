use anchor_lang::prelude::*;
use tuktuk_program::tuktuk::cpi::{accounts::DequeueTaskV0, dequeue_task_v0};

use crate::CancelPendingTask;

pub fn handler(ctx: Context<CancelPendingTask>) -> Result<()> {
    let qa_bump = ctx.bumps.queue_authority;
    let qa_seeds: &[&[u8]] = &[b"queue_authority", &[qa_bump]];

    dequeue_task_v0(
        CpiContext::new_with_signer(
            ctx.accounts.tuktuk_program.to_account_info(),
            DequeueTaskV0 {
                queue_authority:      ctx.accounts.queue_authority.to_account_info(),
                rent_refund:          ctx.accounts.owner.to_account_info(),
                task_queue_authority: ctx.accounts.task_queue_authority.to_account_info(),
                task_queue:           ctx.accounts.task_queue.to_account_info(),
                task:                 ctx.accounts.task.to_account_info(),
            },
            &[qa_seeds],
        ),
    )?;

    Ok(())
}
