import type { RegistryEntry } from "../../shared.ts";
import {
  getClaudeCliHeaders,
  mapStainlessOs,
  mapStainlessArch,
  ANTHROPIC_BETA_CLAUDE_OAUTH,
  ANTHROPIC_VERSION_HEADER,
  CLAUDE_CLI_STAINLESS_PACKAGE_VERSION,
  CLAUDE_CLI_STAINLESS_RUNTIME_VERSION,
  resolvePublicCred,
} from "../../shared.ts";

export const claudeProvider: RegistryEntry = {
  id: "claude",
  alias: "cc",
  format: "claude",
  executor: "default",
  baseUrl: "https://api.anthropic.com/v1/messages",
  urlSuffix: "?beta=true",
  authType: "oauth",
  authHeader: "x-api-key",
  defaultContextLength: 200000,
  headers: getClaudeCliHeaders(),
  oauth: {
    clientIdEnv: "CLAUDE_OAUTH_CLIENT_ID",
    clientIdDefault: resolvePublicCred("claude_id"),
    tokenUrl: "https://api.anthropic.com/v1/oauth/token",
  },
  models: [
    {
      id: "claude-fable-5-2",
      name: "Claude Fable 5.2",
      contextLength: 1000000,
      maxOutputTokens: 128000,
      supportsReasoning: true,
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh", "max"],
      supportsXHighEffort: true,
      supportsVision: true,
      unsupportedParams: ["temperature", "top_p", "top_k"],
    },
    {
      id: "claude-fable-5-1",
      name: "Claude Fable 5.1",
      contextLength: 1000000,
      maxOutputTokens: 128000,
      supportsReasoning: true,
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh", "max"],
      supportsXHighEffort: true,
      supportsVision: true,
      // Same sampling constraint as Fable 5 / Opus 4.7+: non-default
      // temperature/top_p/top_k draw a 400; effort steers reasoning instead.
      unsupportedParams: ["temperature", "top_p", "top_k"],
    },
    {
      id: "claude-fable-5",
      name: "Claude Fable 5",
      contextLength: 1000000,
      maxOutputTokens: 128000,
      // Opus 4.7+/Fable 5 reject non-default temperature/top_p/top_k with a 400 (sampling
      // is fixed; reasoning is steered by output_config.effort). Strip them before dispatch.
      supportsReasoning: true,
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh", "max"],
      supportsXHighEffort: true,
      unsupportedParams: ["temperature", "top_p", "top_k"],
    },
    // Claude Opus 5.6 (1M context, 128K output, $4/$20). Newest Opus: budget-rule overflow to
    // `claude-opus-*` lands here (the resolver picks the highest version, see
    // lib/usage/modelFamilyGlob.ts). Fork: newest-first, so it is also the cc/ Opus default.
    {
      id: "claude-opus-5-6",
      name: "Claude Opus 5.6",
      contextLength: 1000000,
      maxOutputTokens: 128000,
      supportsReasoning: true,
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh", "max"],
      supportsXHighEffort: true,
      supportsVision: true,
      unsupportedParams: ["temperature", "top_p", "top_k"],
    },
    // Claude Opus 5.5 — launched 2026-09-23 (1M context, 128K output, $4/$20).
    // Fork: listed BEFORE Opus 5 (newest-first).
    // Upstream keeps Opus 5 first for connections whose live catalog predates the
    // launch (#14612); the fork's accounts serve Opus 5.5 (verified live 2026-09-23).
    {
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      contextLength: 1000000,
      maxOutputTokens: 128000,
      supportsReasoning: true,
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh", "max"],
      supportsXHighEffort: true,
      supportsVision: true,
      unsupportedParams: ["temperature", "top_p", "top_k"],
    },
    {
      id: "claude-opus-5",
      name: "Claude Opus 5",
      contextLength: 1000000,
      maxOutputTokens: 128000,
      supportsReasoning: true,
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh", "max"],
      supportsXHighEffort: true,
      unsupportedParams: ["temperature", "top_p", "top_k"],
    },
    {
      id: "claude-opus-4-8",
      name: "Claude Opus 4.8",
      contextLength: 1000000,
      maxOutputTokens: 128000,
      supportsReasoning: true,
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh", "max"],
      supportsXHighEffort: true,
      unsupportedParams: ["temperature", "top_p", "top_k"],
    },
    {
      id: "claude-opus-4-7",
      name: "Claude Opus 4.7",
      contextLength: 1000000,
      maxOutputTokens: 128000,
      supportsReasoning: true,
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh", "max"],
      supportsXHighEffort: true,
      unsupportedParams: ["temperature", "top_p", "top_k"],
    },
    {
      id: "claude-opus-4-6",
      name: "Claude Opus 4.6",
      supportsXHighEffort: false,
      contextLength: 1000000,
      maxOutputTokens: 128000,
      supportsReasoning: true,
      supportedThinkingEfforts: ["low", "medium", "high", "max"],
    },
    {
      id: "claude-opus-4-5-20251101",
      name: "Claude Opus 4.5",
      supportsXHighEffort: false,
      contextLength: 200000,
      maxOutputTokens: 64000,
      supportsReasoning: true,
      supportedThinkingEfforts: ["low", "medium", "high"],
    },
    // Claude Sonnet 5.6 (1M context, 128K output, $2/$10, adaptive thinking, default effort
    // medium, efforts up to max). Newest Sonnet, so budget-rule overflow to `claude-sonnet-*`
    // and the native Claude contingency land here (lib/usage/modelFamilyGlob.ts).
    {
      id: "claude-sonnet-5-6",
      name: "Claude Sonnet 5.6",
      contextLength: 1000000,
      maxOutputTokens: 128000,
      supportsReasoning: true,
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh", "max"],
      supportsXHighEffort: true,
      supportsVision: true,
      unsupportedParams: ["temperature", "top_p", "top_k"],
    },
    // Claude Sonnet 5.5 — launched 2026-09-28 (1M context, 128K output, $2/$10,
    // adaptive thinking, default effort high).
    {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      contextLength: 1000000,
      maxOutputTokens: 128000,
      supportsXHighEffort: true,
      // Sonnet 5.5 caps effort at xhigh. Listing the tiers here makes the
      // executor lower a requested "max" to "xhigh" instead of forwarding it.
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh"],
      unsupportedParams: ["temperature", "top_p", "top_k"],
    },
    {
      id: "claude-sonnet-5",
      name: "Claude Sonnet 5",
      contextLength: 1000000,
      maxOutputTokens: 128000,
      // Sonnet 5 is the first Sonnet-tier model to support xhigh effort — do NOT copy
      // the `supportsXHighEffort: false` from the older claude-sonnet-4-6/4-5 entries.
      supportsXHighEffort: true,
      // Sonnet 5 rejects non-default temperature/top_p/top_k with a 400 (adaptive-only;
      // reasoning steered by output_config.effort). Mirrors the Opus/Fable entries.
      unsupportedParams: ["temperature", "top_p", "top_k"],
    },
    {
      id: "claude-sonnet-4-6",
      name: "Claude Sonnet 4.6",
      supportsXHighEffort: false,
      contextLength: 1000000,
      maxOutputTokens: 64000,
    },
    {
      id: "claude-sonnet-4-5-20250929",
      name: "Claude Sonnet 4.5",
      supportsXHighEffort: false,
      contextLength: 200000,
      maxOutputTokens: 64000,
    },
    // Claude Haiku 5.5 — launched 2026-10-07 (1M context, 128K output, adaptive
    // thinking, default effort medium). Newest Haiku, so it is also the Claude Code
    // `haiku` default (providerRegistry.getClaudeCodeDefaultModels picks the first).
    {
      id: "claude-haiku-5-5",
      name: "Claude Haiku 5.5",
      supportsXHighEffort: false,
      contextLength: 1000000,
      maxOutputTokens: 128000,
      unsupportedParams: ["temperature", "top_p", "top_k"],
    },
    {
      id: "claude-haiku-4-5-20251001",
      name: "Claude Haiku 4.5",
      supportsXHighEffort: false,
      contextLength: 200000,
      maxOutputTokens: 64000,
    },
  ],
};
