import test from "node:test";
import assert from "node:assert/strict";

import type { ModelBudgetRule } from "../../../src/lib/db/apiKeyModelBudgetRules.ts";
import {
  clearModelBudgetRoutingCacheForTests,
  resolveModelBudgetRedirect,
} from "../../../src/lib/usage/modelBudgetRouting.ts";
import {
  mergeFamilyCandidateIds,
  resolveFamilyTargetModel,
} from "../../../src/lib/usage/modelFamilyGlob.ts";

// What the Codex accounts' synced catalog held on 2026-12-09 (production), effort variants
// listed first on purpose: the base id must still win its version.
const CODEX_LIVE = [
  "gpt-6.2-sol-high",
  "gpt-6.2-sol",
  "gpt-6.2-astra-xhigh",
  "gpt-6.2-astra",
  "gpt-6.1-terra-high",
  "gpt-6.1-terra",
  "gpt-6.1-sol",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-6-luna",
];

test("registry ids keep their order; live-only ids follow, shortest first, without repeats", () => {
  assert.deepEqual(
    mergeFamilyCandidateIds(
      ["gpt-6.1-sol", "gpt-6-sol"],
      ["gpt-6.2-sol-high", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-sol"]
    ),
    ["gpt-6.1-sol", "gpt-6-sol", "gpt-6.2-sol", "gpt-6.2-sol-high"]
  );
});

test("the newest family member comes from the live catalog when the registry lags", () => {
  // Without the live catalog the static registry stops at 6.1 Sol and 5.6 Terra.
  assert.equal(resolveFamilyTargetModel("codex", "gpt-*-terra*"), "gpt-5.6-terra");
  assert.equal(resolveFamilyTargetModel("codex", "gpt-*-sol*", CODEX_LIVE), "gpt-6.2-sol");
  assert.equal(resolveFamilyTargetModel("codex", "gpt-*-terra*", CODEX_LIVE), "gpt-6.1-terra");
  assert.equal(resolveFamilyTargetModel("codex", "gpt-*-astra*", CODEX_LIVE), "gpt-6.2-astra");
});

function rule(sourceFamily: string, weeklyLimitUsd: number, targetFamily: string): ModelBudgetRule {
  return {
    id: `rule-${sourceFamily}`,
    apiKeyId: "key-1",
    enabled: true,
    priority: 0,
    sourceProvider: "codex",
    sourceFamily,
    weeklyLimitUsd,
    targetProvider: "codex",
    targetFamily,
  };
}

const CODEX_LADDER = [
  rule("gpt-*-astra*", 15, "gpt-*-sol*"),
  rule("gpt-*-sol*", 60, "gpt-*-terra*"),
];

function deps(spend: Record<string, number>, live: readonly string[] = CODEX_LIVE) {
  return {
    listRules: () => CODEX_LADDER,
    getFamilySpend: async (_key: string, _provider: string, glob: string) => spend[glob] ?? 0,
    getLiveModelIds: async () => live,
    getWindowStartIso: async () => "2026-12-07T00:00:00.000Z",
    warn: () => {},
  };
}

const ASK_ASTRA = { apiKeyId: "key-1", provider: "codex", model: "gpt-6.2-astra" };

test("Astra past its cap goes to the newest Sol, still billed as Astra", async () => {
  clearModelBudgetRoutingCacheForTests();
  const redirect = await resolveModelBudgetRedirect(ASK_ASTRA, deps({ "gpt-*-astra*": 16 }));
  assert.deepEqual(
    redirect && { model: redirect.model, billed: redirect.billedModel, hops: redirect.hops },
    { model: "gpt-6.2-sol", billed: "gpt-6.2-astra", hops: 1 }
  );
});

test("with Sol past its cap too, Astra walks down to the newest Terra", async () => {
  clearModelBudgetRoutingCacheForTests();
  const redirect = await resolveModelBudgetRedirect(
    ASK_ASTRA,
    deps({ "gpt-*-astra*": 16, "gpt-*-sol*": 61 })
  );
  assert.equal(redirect?.model, "gpt-6.1-terra");
  assert.equal(redirect?.hops, 2);
});

test("an empty live catalog falls back to the registry, as before", async () => {
  clearModelBudgetRoutingCacheForTests();
  const redirect = await resolveModelBudgetRedirect(
    { apiKeyId: "key-1", provider: "codex", model: "gpt-6.2-sol" },
    deps({ "gpt-*-sol*": 61 }, [])
  );
  assert.equal(redirect?.model, "gpt-5.6-terra");
});

test("under both caps nothing changes", async () => {
  clearModelBudgetRoutingCacheForTests();
  assert.equal(await resolveModelBudgetRedirect(ASK_ASTRA, deps({ "gpt-*-astra*": 14 })), null);
});
