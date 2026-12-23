import { logAuditEvent } from "@/lib/compliance";
import { getCachedSettings } from "@/lib/db/readCache";
import { getSyncedModelIds } from "@/lib/usage/modelBudgetRouting";
import { pickNewestFamilyMember, resolveFamilyTargetModel } from "@/lib/usage/modelFamilyGlob";
import { resolveProviderId } from "@/shared/constants/providers";
import * as log from "../../utils/logger";

const NATIVE_PROVIDER = "claude";
const TARGET_FAMILY = "claude-sonnet-*";

/** Families the native contingency takes over: `sonnet` = served by the newest Sonnet. */
export type ClaudeNativeCoverage = "sonnet" | "haiku";

export type ClaudeNativeContingencyRoute = {
  coverage: ClaudeNativeCoverage;
  /** The model that serves the request. Equal to the requested one when nothing changes. */
  model: string;
};

export function isClaudeNativeContingencyEnabled(
  settings: Record<string, unknown> | null | undefined
): boolean {
  const config = settings?.claudeNativeContingency;
  return (
    typeof config === "object" && config !== null && "enabled" in config && config.enabled === true
  );
}

/** Fable/Opus/Sonnet → `sonnet`, Haiku → `haiku` (kept as is), anything else → not covered. */
export function claudeNativeCoverageFor(model: string): ClaudeNativeCoverage | null {
  if (!/^claude-/i.test(model)) return null;
  if (/(?:^|-)haiku(?:-|$)/i.test(model)) return "haiku";
  if (/(?:^|-)(?:fable|opus|sonnet)(?:-|$)/i.test(model)) return "sonnet";
  return null;
}

/**
 * The newest Sonnet the connected accounts serve, from the live synced catalog. The static registry
 * is only the reserve for an empty catalog: it may list a model these accounts do not have yet.
 */
export async function resolveClaudeNativeContingencyTarget(): Promise<string | null> {
  const liveIds = await getSyncedModelIds(NATIVE_PROVIDER);
  return (
    pickNewestFamilyMember(liveIds, TARGET_FAMILY) ??
    resolveFamilyTargetModel(NATIVE_PROVIDER, TARGET_FAMILY)
  );
}

/**
 * The route the native contingency gives a request, or null when it does not apply (off, another
 * provider, another family, or no Sonnet known). A null keeps normal routing; a route also means
 * per-family budget rules and the SIWC contingency are skipped for this request.
 *
 * It only picks the model. The caller keeps every permission gate, so a key that blocks a model
 * stays blocked.
 */
export async function resolveClaudeNativeContingency(
  provider: string | null | undefined,
  model: string | null | undefined,
  settings?: Record<string, unknown> | null
): Promise<ClaudeNativeContingencyRoute | null> {
  if (!provider || !model || resolveProviderId(provider) !== NATIVE_PROVIDER) return null;
  const coverage = claudeNativeCoverageFor(model);
  if (!coverage) return null;
  if (!isClaudeNativeContingencyEnabled(settings ?? (await getCachedSettings()))) return null;
  if (coverage === "haiku") return { coverage, model };
  const target = await resolveClaudeNativeContingencyTarget();
  if (!target) {
    log.warn("CLAUDE_NATIVE_CONTINGENCY", "No Sonnet model is known; keeping normal routing");
    return null;
  }
  return { coverage, model: target };
}

/**
 * The request body for the substituted model. Only fields that are valid on the requested model
 * but not on a Sonnet are removed here; thinking, tool_choice and sampling limits are normalized
 * later from the served model's own spec.
 * - `speed` (Fast Mode) exists only on Fable and Opus.
 * - a `fallbacks` LIST is validated against the requested model's permitted fallbacks, and Claude
 *   Code's list for Fable/Opus names models a Sonnet may not fall back to. `"default"` is valid.
 */
export function toClaudeNativeContingencyBody<T>(body: T, model: string): T {
  if (typeof body !== "object" || body === null) return body;
  const next: Record<string, unknown> = { ...(body as Record<string, unknown>), model };
  delete next.speed;
  if (Array.isArray(next.fallbacks)) delete next.fallbacks;
  return next as T;
}

/**
 * Resolves the route and, when it changes the model, returns the body for the served model and
 * records the substitution (log + audit). The caller keeps billing and echoing the asked model.
 */
export async function applyClaudeNativeContingency<T>(
  provider: string,
  model: string,
  body: T,
  actor?: string | null
): Promise<{ model: string; body: T } | null> {
  const route = await resolveClaudeNativeContingency(provider, model);
  if (!route) return null;
  if (route.model === model) return { model, body };
  const original_model = `${provider}/${model}`;
  const served_model = `${provider}/${route.model}`;
  log.info("CLAUDE_NATIVE_CONTINGENCY", `${original_model} → ${served_model}`);
  logAuditEvent({
    action: "routing.claude_native_contingency",
    actor: actor || "system",
    target: provider,
    details: { original_model, served_model },
  });
  return { model: route.model, body: toClaudeNativeContingencyBody(body, route.model) };
}
