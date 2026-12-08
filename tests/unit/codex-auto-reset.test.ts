import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-codex-auto-reset-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "test-codex-auto-reset-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const autoReset = await import("../../src/lib/usage/codexAutoReset.ts");
const watcher = await import("../../src/lib/services/codexAutoResetWatcher.ts");
const resetState = await import("../../src/lib/db/codexAutoReset.ts");
const trigger = await import("../../src/lib/usage/codexAutoResetTrigger.ts");

type Deps = import("../../src/lib/usage/codexAutoReset.ts").CodexAutoResetDeps;
type State = import("../../src/lib/db/codexAutoReset.ts").CodexAutoResetState;

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-08T20:00:00Z");
const WEEK = 7 * 24 * 3600;
const originalFetch = globalThis.fetch;

test.after(() => {
  globalThis.fetch = originalFetch;
  watcher.stopCodexAutoResetWatcher();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function window(used: number, hoursToReset: number, windowSeconds: number | null = WEEK) {
  return { used, resetAt: new Date(NOW + hoursToReset * HOUR).toISOString(), windowSeconds };
}

function harness(
  usage: Record<string, unknown>,
  opts: {
    enabled?: boolean;
    state?: State | null;
    redeemError?: string;
    leased?: boolean;
  } = {}
) {
  const redeemed: string[] = [];
  const audits: unknown[] = [];
  let state: State | null = opts.state ?? null;
  const clock = { now: NOW };
  const deps: Deps = {
    isLeased: async () => opts.leased ?? false,
    getConnection: async () => ({
      provider: "codex",
      authType: "oauth",
      isActive: true,
      providerSpecificData: { codexAutoReset: opts.enabled ?? true },
    }),
    readUsage: async () => usage,
    redeem: async (_id, key) => {
      redeemed.push(key);
      if (opts.redeemError) {
        throw Object.assign(new Error("upstream"), { code: opts.redeemError });
      }
    },
    getState: () => state,
    setState: (_id, next) => {
      state = next;
    },
    audit: (_id, details) => {
      audits.push(details);
    },
    now: () => clock.now,
  };
  return { deps, redeemed, audits, clock, state: () => state };
}

const run = (h: ReturnType<typeof harness>) =>
  autoReset.runCodexAutoReset("conn-1", "test", h.deps);

test("a spent weekly window redeems one credit and records it", async () => {
  const h = harness({ quotas: { session: window(100, 80) }, bankedResetCredits: 1 });
  assert.equal((await run(h)).status, "redeemed");
  assert.equal(h.redeemed.length, 1);
  assert.equal(h.audits.length, 1);
  assert.equal(h.state()?.redeemedAt, NOW);
});

test("nothing is spent while there is quota, when disabled, or on a stale reading", async () => {
  const cases: Array<[Record<string, unknown>, boolean, string]> = [
    [{ quotas: { session: window(99, 80) } }, true, "quota_available"],
    [{ quotas: { session: window(100, 80) } }, false, "disabled"],
    [{ quotas: { session: window(100, 80) }, _stale: true }, true, "reading_unavailable"],
    [{ message: "Codex token expired" }, true, "reading_unavailable"],
    [{ quotas: { session: window(100, 80) }, bankedResetCredits: 0 }, true, "no_credit"],
  ];
  for (const [usage, enabled, reason] of cases) {
    const h = harness(usage, { enabled });
    assert.equal((await run(h)).reason, reason);
    assert.equal(h.redeemed.length, 0, reason);
  }
});

test("an account held by an exclusive lease is left alone", async () => {
  const h = harness({ quotas: { session: window(100, 80) } }, { leased: true });
  assert.equal((await run(h)).reason, "leased");
  assert.equal(h.redeemed.length, 0);
});

test("a short window, Spark or code review never spend a credit", async () => {
  for (const quotas of [
    { session: window(100, 3, 5 * 3600), weekly: window(40, 80) },
    { session: window(100, 3, null) },
    { session: window(10, 80), gpt_5_3_codex_spark_session: window(100, 80) },
    { session: window(10, 80), code_review: window(100, 80) },
  ]) {
    const h = harness({ quotas, limitReached: false });
    assert.equal((await run(h)).reason, "quota_available");
    assert.equal(h.redeemed.length, 0);
  }
});

test("limit_reached counts the highest window even when the percent is rounded below 100", async () => {
  const h = harness({ quotas: { session: window(99, 80) }, limitReached: true });
  assert.equal((await run(h)).status, "redeemed");
});

test("a window that renews within the hour is left to renew by itself", async () => {
  const h = harness({ quotas: { session: window(100, 0.5) } });
  assert.equal((await run(h)).reason, "renews_soon");
  assert.equal(h.redeemed.length, 0);
});

test("a second credit is not spent within the hour even if the reading still says empty", async () => {
  const h = harness({ quotas: { session: window(100, 80) } });
  await run(h);
  h.clock.now += 10 * 60_000;
  assert.equal((await run(h)).reason, "recently_redeemed");
  assert.equal(h.redeemed.length, 1);
});

test("concurrent triggers share one redemption", async () => {
  const h = harness({ quotas: { session: window(100, 80) } });
  const results = await Promise.all([run(h), run(h), run(h)]);
  assert.equal(h.redeemed.length, 1);
  assert.ok(results.every((result) => result.status === "redeemed"));
});

test("an unknown outcome retries later with the same request id; a refusal gets a new one", async () => {
  for (const [code, sameKey] of [
    ["codex_reset_credit_failed", true],
    ["nothing_to_reset", false],
  ] as const) {
    const h = harness({ quotas: { session: window(100, 80) } }, { redeemError: code });
    assert.equal((await run(h)).status, "failed");
    assert.equal((await run(h)).reason, "backoff");
    h.clock.now += 11 * 60_000;
    await run(h);
    assert.equal(h.redeemed.length, 2);
    assert.equal(h.redeemed[0] === h.redeemed[1], sameKey, code);
  }
});

test("the watcher checks opted-in accounts, every minute only when almost empty", async () => {
  const checked: string[] = [];
  let now = NOW;
  const account = (id: string, codexAutoReset: boolean) => ({
    id,
    provider: "codex",
    authType: "oauth",
    isActive: true,
    providerSpecificData: { codexAutoReset },
  });
  const deps = {
    listConnections: async () => [
      account("low", true),
      account("full", true),
      account("off", false),
    ],
    check: async (id: string) => {
      checked.push(id);
      return { status: "skipped" as const, remaining: id === "low" ? 3 : 80 };
    },
    now: () => now,
  };
  watcher.stopCodexAutoResetWatcher();
  await watcher.runCodexAutoResetTick(deps);
  now += 60_000;
  await watcher.runCodexAutoResetTick(deps);
  assert.deepEqual(checked, ["low", "full", "low"]);
});

test("the 429 trigger is inert until the watcher starts", () => {
  const holder = globalThis as Record<symbol, unknown>;
  const key = Symbol.for("omniroute.codexAutoReset.trigger");
  trigger.requestCodexAutoReset("nobody-listening");
  watcher.startCodexAutoResetWatcher();
  assert.equal(typeof holder[key], "function");
  watcher.stopCodexAutoResetWatcher();
  assert.equal(holder[key], undefined);
});

test("end to end: real usage payload, real redemption path, one credit", async () => {
  const connection = (await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "auto reset",
    email: "auto-reset@example.test",
    accessToken: "codex-access-token",
    refreshToken: "codex-refresh-token",
    expiresAt: new Date(Date.now() + 24 * HOUR).toISOString(),
    providerSpecificData: { workspaceId: "workspace-123", codexAutoReset: true },
  })) as { id: string };

  let consumed = 0;
  globalThis.fetch = (async (url) => {
    const href = String(url);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (href.includes("/rate-limit-reset-credits/consume")) {
      consumed += 1;
      return json({ code: "reset" });
    }
    if (href.endsWith("/rate-limit-reset-credits")) {
      return json({ credits: [{ id: "credit-1", status: "available" }] });
    }
    if (href.includes("/wham/usage")) {
      return json({
        plan_type: "pro",
        rate_limit: {
          limit_reached: consumed === 0,
          primary_window: {
            used_percent: consumed === 0 ? 100 : 0,
            limit_window_seconds: WEEK,
            reset_at: Math.floor((Date.now() + 80 * HOUR) / 1000),
          },
        },
        rate_limit_reset_credits: { available_count: consumed === 0 ? 1 : 0 },
      });
    }
    return json({});
  }) as typeof fetch;

  assert.equal((await autoReset.runCodexAutoReset(connection.id, "test")).status, "redeemed");
  assert.equal(consumed, 1);
  assert.ok(resetState.getCodexAutoResetState(connection.id)?.redeemedAt);
  assert.equal(
    (await autoReset.runCodexAutoReset(connection.id, "test")).reason,
    "quota_available"
  );
  assert.equal(consumed, 1);
});
