/**
 * The one OpenAI text model Collab's AI features call. When OpenAI retires it,
 * change this line.
 *
 * GPT-6.2 Sol is OpenAI's model for everyday work, confirmed by the owner for
 * these features. It is a reasoning model, so Chat Completions requests must not
 * send `temperature` (only the default is accepted) or `max_tokens` (use
 * `max_completion_tokens`).
 */
export const OPENAI_TEXT_MODEL = 'gpt-6.2-sol';

/**
 * The reasoning effort every OpenAI text call asks for. These are short text
 * tasks; GPT-6.x models reject `none`, so `low` is the lightest setting.
 */
export const OPENAI_REASONING_EFFORT = 'low' as const;

// Room for the hidden reasoning a reasoning model spends before it answers.
// OpenAI suggests reserving about 25,000 tokens; only tokens used are billed.
const REASONING_TOKEN_RESERVE = 25_000;

/**
 * `max_completion_tokens` for a reply of about `visibleTokens`: the cap counts
 * the model's hidden reasoning too, so a small cap alone can leave no answer.
 */
export function openAIOutputLimit(visibleTokens: number): number {
  return visibleTokens + REASONING_TOKEN_RESERVE;
}
