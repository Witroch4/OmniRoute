/**
 * Model budget routing — the ladder decision.
 *
 * Walks a key's rules against REAL family spend in the current weekly window and
 * returns the provider/model that should actually serve the request, plus the
 * pair the client asked for (which is what the request gets billed as).
 *
 * Real spend, not normalized, is load-bearing here: a redirected request is
 * recorded with billed_model = the original family, so a normalized reading
 * would never attribute it to the family that SERVED it and the ladder could
 * never advance past its first rung.
 */

import { listModelBudgetRules, type ModelBudgetRule } from "@/lib/db/apiKeyModelBudgetRules";
import { getActiveSyncedCatalog } from "@/lib/db/models/activeSyncedCatalog";
import {
  getApiKeyFamilyRealSpendSince,
  getApiKeyWeeklyWindowStartIso,
  type ApiKeyUsageLimitMetadata,
} from "./apiKeyUsageLimits";
import {
  matchesFamilyGlob,
  matchesFamilyGlobAgainstFullId,
  resolveFamilyTargetModel,
} from "./modelFamilyGlob";

const MAX_HOPS = 4;
const CACHE_TTL_MS = 60_000;

export interface ModelBudgetRedirect {
  provider: string;
  model: string;
  billedProvider: string;
  billedModel: string;
  ruleId: string;
  hops: number;
}

export interface ModelBudgetRoutingDeps {
  listRules?: (apiKeyId: string) => ModelBudgetRule[];
  getFamilySpend?: (
    apiKeyId: string,
    provider: string,
    familyGlob: string,
    sinceIso: string
  ) => Promise<number>;
  resolveTarget?: (provider: string, glob: string) => string | null;
  /** Model ids the provider's synced catalog reports (newest models the registry lacks). */
  getLiveModelIds?: (provider: string) => Promise<readonly string[]>;
  getWindowStartIso?: () => Promise<string>;
  warn?: (message: string) => void;
}

type CacheEntry = { exhausted: boolean; expiresAt: number };
const spendCache = new Map<string, CacheEntry>();
const inertRulesWarned = new Set<string>();
// Finding 5 (final review): warn once per rule when matchesFamilyGlob (bare-id match,
// decides eligibility) and the spend query's SQL GLOB (full stored id, no stripping)
// structurally disagree -- see matchesFamilyGlobAgainstFullId's doc comment. Fails safe
// (spend reads 0, rule never exhausts, never a failed request) but silently, so this is
// the only signal an operator gets that a configured rule can never advance.
const structuralSpendMismatchWarned = new Set<string>();

/** Model ids the provider's live (synced) catalog reports; empty when it cannot be read. */
export async function getSyncedModelIds(provider: string): Promise<readonly string[]> {
  try {
    const catalog = await getActiveSyncedCatalog(provider);
    return catalog.models
      .map((model) => (typeof model?.id === "string" ? model.id : ""))
      .filter((id) => id.length > 0);
  } catch {
    return []; // the registry alone still resolves, as before this fork change
  }
}

export function clearModelBudgetRoutingCacheForTests(): void {
  spendCache.clear();
  inertRulesWarned.clear();
  structuralSpendMismatchWarned.clear();
}

function cacheKey(apiKeyId: string, ruleId: string, sinceIso: string): string {
  return `${apiKeyId}::${ruleId}::${sinceIso}`;
}

async function isRuleExhausted(
  rule: ModelBudgetRule,
  apiKeyId: string,
  sinceIso: string,
  getFamilySpend: NonNullable<ModelBudgetRoutingDeps["getFamilySpend"]>,
  now: number
): Promise<boolean> {
  const key = cacheKey(apiKeyId, rule.id, sinceIso);
  const cached = spendCache.get(key);
  if (cached && cached.expiresAt > now) return cached.exhausted;

  const spent = await getFamilySpend(apiKeyId, rule.sourceProvider, rule.sourceFamily, sinceIso);
  const exhausted = spent >= rule.weeklyLimitUsd;
  spendCache.set(key, { exhausted, expiresAt: now + CACHE_TTL_MS });
  return exhausted;
}

/**
 * Resolve where this request should actually go. Returns null when no rule
 * applies, when every applicable rule is still under its cap, or when a rule is
 * inert (its target glob matches nothing on the target provider).
 */
export async function resolveModelBudgetRedirect(
  input: {
    apiKeyId: string;
    provider: string;
    model: string;
    usageLimitMetadata?: ApiKeyUsageLimitMetadata;
    now?: number;
  },
  deps: ModelBudgetRoutingDeps = {}
): Promise<ModelBudgetRedirect | null> {
  const apiKeyId = typeof input.apiKeyId === "string" ? input.apiKeyId : "";
  if (!apiKeyId || !input.provider || !input.model) return null;

  const listRules = deps.listRules ?? listModelBudgetRules;
  const rules = listRules(apiKeyId);
  if (rules.length === 0) return null;

  const now = input.now ?? Date.now();
  const getFamilySpend = deps.getFamilySpend ?? getApiKeyFamilyRealSpendSince;
  const getLiveModelIds = deps.getLiveModelIds ?? getSyncedModelIds;
  // Only read when a rule is exhausted: the synced catalog is a DB read.
  const resolveTarget = async (targetProvider: string, glob: string): Promise<string | null> =>
    deps.resolveTarget
      ? deps.resolveTarget(targetProvider, glob)
      : resolveFamilyTargetModel(targetProvider, glob, await getLiveModelIds(targetProvider));
  const warn = deps.warn ?? ((message: string) => console.warn(`[BUDGET_ROUTING] ${message}`));
  const getWindowStartIso =
    deps.getWindowStartIso ??
    (() =>
      getApiKeyWeeklyWindowStartIso(
        input.usageLimitMetadata ?? { id: apiKeyId, allowedConnections: [] },
        {},
        now
      ));

  // Lazy + memoized: only paid for once a rule actually matches the current
  // provider/model, and at most once per call even across multiple hops —
  // the default getWindowStartIso does a real DB query, so a key with a rule
  // that simply doesn't apply to this request must not pay for it.
  let sinceIsoPromise: Promise<string> | null = null;
  const ensureSinceIso = (): Promise<string> => {
    if (!sinceIsoPromise) sinceIsoPromise = getWindowStartIso();
    return sinceIsoPromise;
  };

  const billedProvider = input.provider;
  const billedModel = input.model;
  let provider = input.provider;
  let model = input.model;
  let ruleId = "";
  let hops = 0;
  const visited = new Set<string>([`${provider}/${model}`.toLowerCase()]);

  // Among rules of equal priority, `id ASC` (a randomUUID tie-break) is
  // effectively random ordering — `Array.find` below picks the FIRST match
  // deterministically for a given `rules` array, but which rule that is when
  // priorities tie is arbitrary by design; no additional sort is added here.
  while (hops < MAX_HOPS) {
    const rule = rules.find(
      (candidate) =>
        candidate.sourceProvider.toLowerCase() === provider.toLowerCase() &&
        matchesFamilyGlob(model, candidate.sourceFamily)
    );
    if (!rule) break;

    // Finding 5: the rule matched by its bare model id, but the spend query scans the
    // FULL stored id. When those structurally disagree (a slash-bearing model id and a
    // source glob with no leading wildcard spanning the prefix), the family's real spend
    // will always read 0 and this rule can never exhaust -- warn once so it doesn't go
    // completely silent.
    if (
      model.includes("/") &&
      !matchesFamilyGlobAgainstFullId(model, rule.sourceFamily) &&
      !structuralSpendMismatchWarned.has(rule.id)
    ) {
      structuralSpendMismatchWarned.add(rule.id);
      warn(
        `rule ${rule.id} matched "${model}" by its bare id, but the spend query matches the FULL stored model id (getApiKeyFamilyRealSpendSince's SQL GLOB) and never will for this provider's slash-bearing ids — real spend on this family will always read 0, so this rule can never exhaust`
      );
    }

    const sinceIso = await ensureSinceIso();
    if (!(await isRuleExhausted(rule, apiKeyId, sinceIso, getFamilySpend, now))) break;

    const targetModel = await resolveTarget(rule.targetProvider, rule.targetFamily);
    if (!targetModel) {
      if (!inertRulesWarned.has(rule.id)) {
        inertRulesWarned.add(rule.id);
        warn(
          `rule ${rule.id} is inert: target family "${rule.targetFamily}" matches no model on provider "${rule.targetProvider}"`
        );
      }
      break;
    }

    const next = `${rule.targetProvider}/${targetModel}`.toLowerCase();
    if (visited.has(next)) break;
    visited.add(next);

    provider = rule.targetProvider;
    model = targetModel;
    ruleId = rule.id;
    hops += 1;
  }

  if (hops === 0) return null;
  return { provider, model, billedProvider, billedModel, ruleId, hops };
}
