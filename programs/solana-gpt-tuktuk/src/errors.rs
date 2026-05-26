use anchor_lang::prelude::*;

#[error_code]
pub enum GptTuktukError {
    #[msg("Callback must be signed by the oracle identity PDA")]
    UnauthorizedCallback,

    #[msg("Prompt text exceeds 256-character limit")]
    PromptTooLong,

    #[msg("Interval must be at least 60 seconds")]
    IntervalTooShort,

    #[msg("Arithmetic overflow when computing next deadline")]
    ArithmeticOverflow,
}
