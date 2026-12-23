import { z } from "zod";

/**
 * Native Claude contingency: while enabled, every Fable, Opus and Sonnet request on the native
 * `claude` provider is served by the newest live Sonnet, for every API key and regardless of its
 * per-family budget rules. Haiku keeps its own model.
 *
 * It is a setting of its own (not a `claudeSiwcContingency.mode`) so turning it on and off never
 * loses the SIWC target, connection and single/segmented choice.
 */
export const claudeNativeContingencySchema = z.object({ enabled: z.boolean() }).strict();

export type ClaudeNativeContingencySettings = z.infer<typeof claudeNativeContingencySchema>;
