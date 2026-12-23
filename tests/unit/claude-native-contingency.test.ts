import test from "node:test";
import assert from "node:assert/strict";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";
import { makeManagementSessionRequest } from "../helpers/managementSession.ts";

const h = await createChatPipelineHarness("claude-native-contingency");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const budgetRules = await import("../../src/lib/db/apiKeyModelBudgetRules.ts");
const budgetRouting = await import("../../src/lib/usage/modelBudgetRouting.ts");
const usageHistory = await import("../../src/lib/usage/usageHistory.ts");
const costRules = await import("../../src/domain/costRules.ts");
const settingsRoute = await import("../../src/app/api/settings/route.ts");
const { updateSettingsSchema } = await import("../../src/shared/validation/settingsSchemas.ts");
const { claudeNativeCoverageFor, resolveClaudeNativeContingencyTarget } =
  await import("../../src/sse/handlers/chat/claudeNativeContingency.ts");

const NODE = "openai-compatible-siwc-test";
const SIWC_TARGET = "siwc/witdev_siwc/gpt-terra-latest";
const SONNET = "claude-sonnet-5-6";
const calls: Array<{ url: string; body: Record<string, unknown> }> = [];

test.beforeEach(async () => {
  await h.resetStorage();
  costRules.resetCostData();
  budgetRouting.clearModelBudgetRoutingCacheForTests();
  h.BaseExecutor.RETRY_CONFIG.delayMs = 0;
  calls.length = 0;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(String(options?.body || "{}")) as Record<string, unknown>;
    calls.push({ url: String(url), body });
    return h.buildClaudeResponse("Claude served", String(body.model));
  };
});
test.after(async () => h.cleanup());

async function setup(enabled = true) {
  const source = await h.seedConnection("claude");
  await h.settingsDb.updateSettings({ claudeNativeContingency: { enabled } });
  return source;
}

async function enableSiwc(mode: "single" | "segmented" = "segmented") {
  await providersDb.createProviderNode({
    id: NODE,
    type: "openai-compatible",
    name: "Witdev SIWC",
    prefix: "siwc",
    baseUrl: "https://api.witdev.com.br/internal/llm/v1",
    chatPath: "/chat/completions",
    modelsPath: "/models",
  });
  const target = await h.seedConnection(NODE, {
    providerSpecificData: { baseUrl: "https://api.witdev.com.br/internal/llm/v1", apiType: "chat" },
  });
  const config = { enabled: true, targetModel: SIWC_TARGET, connectionId: target.id, mode };
  await h.settingsDb.updateSettings({ claudeSiwcContingency: config });
  return config;
}

async function chat(
  model: string,
  authKey?: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {}
) {
  return h.handleChat(
    h.buildRequest({
      url: "http://localhost/v1/messages",
      authKey,
      headers,
      body: {
        model,
        max_tokens: 100,
        stream: false,
        messages: [{ role: "user", content: "Hi" }],
        ...extra,
      },
    })
  );
}

async function billedUsage(keyId: string) {
  return (await h.waitFor(() =>
    h.core
      .getDbInstance()
      .prepare(
        "SELECT provider, model, billed_provider, billed_model FROM usage_history WHERE api_key_id = ? AND success = 1"
      )
      .get(keyId)
  )) as { provider: string; model: string; billed_provider: string; billed_model: string } | null;
}

async function patchSettings(body: Record<string, unknown>) {
  return settingsRoute.PATCH(
    await makeManagementSessionRequest("http://localhost/api/settings", { method: "PATCH", body })
  );
}

test("coverage: Fable, Opus and Sonnet go to Sonnet, Haiku keeps itself", () => {
  for (const model of ["claude-fable-5-2", "claude-opus-5-6", "claude-opus-4-8", "claude-sonnet-5"])
    assert.equal(claudeNativeCoverageFor(model), "sonnet", model);
  assert.equal(claudeNativeCoverageFor("claude-haiku-5-5"), "haiku");
  for (const model of ["gpt-6.2-sol", "gemini-3.8-flash", "claude-instant", "my-claude-opus-5"])
    assert.equal(claudeNativeCoverageFor(model), null, model);
});

for (const requested of ["claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-5"]) {
  test(`${requested} is served by the newest Sonnet, echoed and billed as requested`, async () => {
    const source = await setup();
    const key = await h.seedApiKey({ allowedModels: ["cc/*"], allowedConnections: [source.id] });
    const response = await chat(`cc/${requested}`, key.key);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).model, `cc/${requested}`);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /api\.anthropic\.com/);
    assert.equal(calls[0].body.model, SONNET);
    const usage = await billedUsage(key.id);
    assert.equal(usage?.provider, "claude");
    assert.equal(usage?.model, SONNET);
    assert.equal(usage?.billed_model, requested);
  });
}

test("Haiku stays on Haiku and the newest Sonnet is not rewritten", async () => {
  await setup();
  for (const model of ["claude-haiku-5-5", SONNET]) {
    calls.length = 0;
    const response = await chat(`cc/${model}`);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.model, model);
  }
});

test("off keeps each requested model", async () => {
  await setup(false);
  for (const model of ["claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-5"]) {
    calls.length = 0;
    const response = await chat(`cc/${model}`);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(calls[0].body.model, model);
  }
});

test("family budget rules do not decide a covered request", async () => {
  await setup();
  const key = await h.seedApiKey({ allowedModels: ["cc/*"] });
  const rule = (sourceFamily: string, targetFamily: string) => ({
    enabled: true,
    priority: 0,
    sourceProvider: "claude",
    sourceFamily,
    weeklyLimitUsd: 0.01,
    targetProvider: "claude",
    targetFamily,
  });
  budgetRules.replaceModelBudgetRules(key.id, [
    rule("claude-sonnet-*", "claude-haiku-*"),
    rule("claude-haiku-*", "claude-opus-*"),
  ]);
  for (const model of [SONNET, "claude-haiku-5-5"])
    await usageHistory.saveRequestUsage({
      provider: "claude",
      model,
      apiKeyId: key.id,
      tokens: { input: 1_000_000, output: 1_000_000 },
      success: true,
      timestamp: new Date().toISOString(),
    });
  for (const [requested, served] of [
    ["claude-opus-5-6", SONNET],
    [SONNET, SONNET],
    ["claude-haiku-5-5", "claude-haiku-5-5"],
  ]) {
    calls.length = 0;
    const response = await chat(`cc/${requested}`, key.key);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(calls[0].body.model, served, requested);
  }
});

test("a model the key blocks stays blocked", async () => {
  await setup();
  const key = await h.seedApiKey({ allowedModels: ["cc/*"] });
  await h.apiKeysDb.updateApiKeyPermissions(key.id, { blockedModels: ["claude-opus*"] });
  const blocked = await chat("cc/claude-opus-5-6", key.key);
  assert.equal(blocked.ok, false);
  assert.equal(calls.length, 0);
  const allowed = await chat("cc/claude-fable-5-2", key.key);
  assert.equal(allowed.status, 200, await allowed.clone().text());
});

test("the body carries nothing Sonnet 5.6 rejects", async () => {
  await setup();
  const tools = [{ name: "read_file", description: "r", input_schema: { type: "object" } }];
  const response = await chat("cc/claude-fable-5-2", undefined, {
    speed: "fast",
    fallbacks: [{ model: "claude-opus-5" }],
    thinking: { type: "disabled" },
    temperature: 0.2,
    top_k: 5,
    tools,
    tool_choice: { type: "tool", name: "read_file" },
  });
  assert.equal(response.status, 200, await response.clone().text());
  const body = calls[0].body;
  assert.equal(body.model, SONNET);
  for (const field of ["speed", "fallbacks", "temperature", "top_k"])
    assert.equal(field in body, false, field);
  assert.notEqual((body.thinking as { type?: string } | undefined)?.type, "disabled");
  const choice = (body.tool_choice as { type?: string } | undefined)?.type;
  assert.ok(choice === undefined || choice === "auto", String(choice));
  assert.equal((body.output_config as { effort?: string } | undefined)?.effort, "low");
  assert.equal((body.tools as unknown[]).length, 1);
});

test("an effort the client named survives, and between_tools is dropped", async () => {
  await setup();
  const response = await chat("cc/claude-sonnet-5-5", undefined, {
    thinking: { type: "between_tools" },
    output_config: { effort: "high" },
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.notEqual((calls[0].body.thinking as { type?: string } | undefined)?.type, "between_tools");
  assert.equal((calls[0].body.output_config as { effort?: string }).effort, "high");
});

test("Claude Code's mid-conversation system messages keep their place", async () => {
  await setup();
  const response = await chat(
    "cc/claude-opus-5-6",
    undefined,
    {
      system: [{ type: "text", text: "Base prompt" }],
      tools: [{ name: "read_file", description: "r", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: [{ type: "text", text: "Hello" }] },
        { role: "user", content: "Go on" },
        { role: "system", content: "Reminder in the middle" },
      ],
    },
    { "user-agent": "claude-cli/2.1.281 (external, cli)", "x-app": "cli" }
  );
  assert.equal(response.status, 200, await response.clone().text());
  const { messages, system } = calls[0].body as {
    messages: Array<{ role: string }>;
    system: unknown;
  };
  assert.deepEqual(
    messages.map((message) => message.role),
    ["user", "assistant", "user", "system"]
  );
  assert.equal(JSON.stringify(system).includes("Reminder in the middle"), false);
});

test("the newest Sonnet comes from the live catalog, the registry is the reserve", async () => {
  const source = await setup();
  assert.equal(await resolveClaudeNativeContingencyTarget(), SONNET);
  await modelsDb.replaceSyncedAvailableModelsForConnection("claude", source.id, [
    { id: "claude-sonnet-5-5", name: "Sonnet 5.5", source: "imported" },
    { id: "claude-sonnet-6", name: "Sonnet 6", source: "imported" },
    { id: "claude-opus-7", name: "Opus 7", source: "imported" },
  ]);
  assert.equal(await resolveClaudeNativeContingencyTarget(), "claude-sonnet-6");
});

test("a combo on an Opus target is served by Sonnet and keeps the combo name", async () => {
  await setup();
  await h.combosDb.createCombo({
    name: "Claude flow",
    models: ["cc/claude-opus-5-6"],
    strategy: "priority",
  });
  const key = await h.seedApiKey({ allowedCombos: ["Claude flow"], allowedModels: ["cc/*"] });
  const response = await chat("Claude flow", key.key);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).model, "Claude flow");
  assert.equal(calls[0].body.model, SONNET);
});

test("native wins over an enabled SIWC contingency", async () => {
  await setup();
  await enableSiwc();
  for (const [requested, served] of [
    ["claude-opus-5-6", SONNET],
    ["claude-haiku-5-5", "claude-haiku-5-5"],
  ]) {
    calls.length = 0;
    const response = await chat(`cc/${requested}`);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /api\.anthropic\.com/);
    assert.equal(calls[0].body.model, served);
  }
});

test("the schema accepts only a boolean switch", () => {
  const parse = (value: unknown) =>
    updateSettingsSchema.safeParse({ claudeNativeContingency: value }).success;
  assert.equal(parse({ enabled: true }), true);
  assert.equal(parse({ enabled: false }), true);
  assert.equal(parse({ enabled: "yes" }), false);
  assert.equal(parse({ enabled: true, model: "claude-sonnet-5" }), false);
});

test("PATCH keeps the two contingencies exclusive without losing the SIWC configuration", async () => {
  await setup(false);
  const siwc = await enableSiwc("segmented");
  const on = await patchSettings({ claudeNativeContingency: { enabled: true } });
  assert.equal(on.status, 200, await on.clone().text());
  let settings = await h.settingsDb.getSettings();
  assert.deepEqual(settings.claudeNativeContingency, { enabled: true });
  assert.deepEqual(settings.claudeSiwcContingency, { ...siwc, enabled: false });

  const back = await patchSettings({ claudeSiwcContingency: siwc });
  assert.equal(back.status, 200, await back.clone().text());
  settings = await h.settingsDb.getSettings();
  assert.deepEqual(settings.claudeNativeContingency, { enabled: false });
  assert.deepEqual(settings.claudeSiwcContingency, siwc);

  const unrelated = await patchSettings({ claudeNativeContingency: { enabled: false } });
  assert.equal(unrelated.status, 200);
  settings = await h.settingsDb.getSettings();
  assert.deepEqual(settings.claudeSiwcContingency, siwc);
});

test("GET reports the switch and the Sonnet it would serve", async () => {
  await setup();
  const response = await settingsRoute.GET(
    await makeManagementSessionRequest("http://localhost/api/settings", { method: "GET" })
  );
  const body = (await response.json()) as Record<string, unknown>;
  assert.deepEqual(body.claudeNativeContingency, { enabled: true });
  assert.equal(body.claudeNativeContingencyTarget, SONNET);
});
