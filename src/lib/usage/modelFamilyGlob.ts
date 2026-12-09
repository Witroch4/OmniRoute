/**
 * Model "family" matching for budget routing rules.
 *
 * A family is deliberately a glob over the bare model id (`claude-opus-*`) and
 * not a new taxonomy: a glob picks up future members like `claude-opus-5` with
 * no code change, which is exactly the model that reached production unpriced
 * on 2026-07-25 and broke every USD figure. Only `*` is supported; every other
 * character is literal.
 */

import { getRegistryEntry } from "@omniroute/open-sse/config/providerRegistry.ts";

function bareModelId(modelId: string): string {
  const trimmed = modelId.trim();
  const slash = trimmed.indexOf("/");
  return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .trim()
    .toLowerCase()
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/** Whether `modelId` (with or without a provider prefix) belongs to `glob`. */
export function matchesFamilyGlob(modelId: string, glob: string): boolean {
  if (!modelId || !glob) return false;
  return globToRegExp(glob).test(bareModelId(modelId).toLowerCase());
}

/**
 * Whether `glob` would match `modelId` the way the spend query actually matches it:
 * `apiKeyUsageLimits.ts`'s `getApiKeyFamilyRealSpendSince` runs `LOWER(model) GLOB
 * @familyGlob` against the FULL stored model id, with no provider-prefix stripping --
 * unlike {@link matchesFamilyGlob} above, which strips up to the first `/` before
 * matching (see its own review-round note, carried into this final review as Finding 5).
 *
 * For a provider whose registry ids carry an internal slash (cline's
 * "anthropic/claude-sonnet-4.6", cloudflare-ai's "@cf/meta/...") a source glob with no
 * leading wildcard can match the BARE id (so the ladder decides a rule applies) while
 * never matching the FULL id the spend query scans -- spend then always reads 0, the
 * rule never exhausts, and the cap silently never fires. Used only to detect and warn
 * about that mismatch; not part of the matching decision itself.
 */
export function matchesFamilyGlobAgainstFullId(modelId: string, glob: string): boolean {
  if (!modelId || !glob) return false;
  return globToRegExp(glob).test(modelId.trim().toLowerCase());
}

/**
 * Numeric version of a model id, for "newest member" ordering: every digit run
 * in the id, in order (`claude-opus-5-5` -> [5, 5], `gpt-5.6-terra` -> [5, 6]).
 * Date-like runs (6+ digits, e.g. the `20251001` snapshot suffix) are dropped:
 * a snapshot is the same model as its undated alias, not a newer one.
 */
function modelVersion(modelId: string): number[] {
  const runs: string[] = modelId.match(/\d+/g) ?? [];
  return runs.filter((run) => run.length < 6).map(Number);
}

/** Positive when `a` is a newer version than `b`; missing components read as 0. */
function compareVersions(a: number[], b: number[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Whether `candidateId` is a strictly newer version than `currentId` (same version rule as above). */
export function isNewerModelVersion(candidateId: string, currentId: string): boolean {
  return compareVersions(modelVersion(candidateId), modelVersion(currentId)) > 0;
}

/**
 * Resolve a family glob to a concrete model id on `provider`: the NEWEST
 * registry member that matches, by the version numbers in its id — an
 * overflow always lands on the latest model of the target family, the same
 * rule the platform's bare `opus`/`sonnet` shortcuts follow.
 *
 * This used to take the first registry match and rely on the registry being
 * newest-first. That held until 2026-09-23, when `claude-opus-5-5` was listed
 * after `claude-opus-5` and every `fable -> claude-opus-*` overflow kept going
 * to the older model. Registry order now only breaks ties between ids with the
 * same version (effort tiers: `gpt-6-astra` before `gpt-6-astra-high`), so the
 * base id still wins there exactly as before.
 *
 * Returns null when the provider is unknown or nothing matches. Callers must
 * treat null as "no redirect" — a misconfigured rule is inert, never an error.
 */
export function resolveFamilyTargetModel(
  provider: string,
  glob: string,
  liveIds: readonly string[] = []
): string | null {
  if (!provider || !glob) return null;
  const entry = getRegistryEntry(provider);
  const registryIds = Array.isArray(entry?.models)
    ? entry.models.map((model) => (typeof model?.id === "string" ? model.id : ""))
    : [];
  if (registryIds.length === 0 && liveIds.length === 0) return null;
  return pickNewestFamilyMember(mergeFamilyCandidateIds(registryIds, liveIds), glob);
}

/**
 * Registry ids first, then the ids only the live (synced) catalog knows, shortest first.
 *
 * Fork: the static registry lags the provider. On 2026-12-09 it still topped Codex out at
 * `gpt-6.1-sol` / `gpt-5.6-terra` while the accounts already served `gpt-6.2-sol` and
 * `gpt-6.1-terra`, so a `gpt-*-sol*` overflow would not land on the newest Sol. Live ids
 * close that gap; sorting them by length keeps the base id ahead of its effort variants on a
 * version tie (`gpt-6.2-sol` before `gpt-6.2-sol-high`), the same tie rule the registry gives.
 */
export function mergeFamilyCandidateIds(
  registryIds: readonly string[],
  liveIds: readonly string[]
): string[] {
  const seen = new Set(registryIds.map((id) => id.toLowerCase()));
  const extras = liveIds
    .filter((id) => typeof id === "string" && id.length > 0 && !seen.has(id.toLowerCase()))
    .filter((id, index, all) => all.indexOf(id) === index)
    .sort((a, b) => a.length - b.length);
  return [...registryIds, ...extras];
}

/**
 * The newest id in `ids` matching `glob`; on a version tie the earlier id wins.
 * Pure, so the ordering rule is testable against any list, not only today's
 * registry (which happens to be newest-first and would hide a regression).
 */
export function pickNewestFamilyMember(ids: readonly string[], glob: string): string | null {
  if (!glob) return null;
  const pattern = globToRegExp(glob);
  let best: { id: string; version: number[] } | null = null;
  for (const id of ids) {
    if (!id || !pattern.test(id.toLowerCase())) continue;
    const version = modelVersion(id);
    // Strictly newer only: on a tie the earlier entry keeps the slot.
    if (!best || compareVersions(version, best.version) > 0) best = { id, version };
  }
  return best?.id ?? null;
}
