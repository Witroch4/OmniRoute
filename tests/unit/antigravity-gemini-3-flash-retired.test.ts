/**
 * Gemini 3 Flash (`gemini-3-flash`) is retired on agy / antigravity (2026-12-10).
 *
 * The official agy CLI 1.5.27 (`agy models`) no longer lists it: its catalog is
 * Gemini 4 Neon / Carbon / Hydrogen, the Orchestrators and Claude Opus / Sonnet 5.5.
 * Cloud Code still answers the id, but every streamed reply ends before the terminal
 * marker OmniRoute's stream recovery waits for, so each request was re-opened 4 times
 * (5 identical generation calls per request on the shared accounts). The id also kept
 * being published by /v1/models from a stale synced catalog.
 *
 * Covered here: the chat refusal (404 naming a live successor, no upstream call), the
 * discovery filter, and the read-time filter of stored synced catalogs, which is what
 * /v1/models lists while the live catalog refresh is unavailable.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("antigravity-gemini-3-flash-retired");
const { BaseExecutor, buildRequest, handleChat, resetStorage, settingsDb } = harness;
const providersDb = await import("../../src/lib/db/providers.ts");
const { findRetiredAntigravityModel, retiredAntigravityModelMessage } =
  await import("../../open-sse/config/antigravityRetiredModels.ts");
const { isDiscoverableAntigravityModelId } =
  await import("../../open-sse/config/antigravityModelAliases.ts");
const { isDiscoverableAgyModelId } = await import("../../open-sse/config/agyModels.ts");
const { isUnifiedChatSourceModelSelectable } =
  await import("../../src/app/api/v1/models/catalogModelPolicy.ts");
const { clearAntigravityProjectCache } =
  await import("../../open-sse/services/antigravityProjectBootstrap.ts");
const { seedAntigravityIdeVersionCache, seedAntigravityCliVersionCache } =
  await import("../../open-sse/services/antigravityVersion.ts");

test.beforeEach(async () => {
  BaseExecutor.RETRY_CONFIG.delayMs = 0;
  process.env.ANTIGRAVITY_CREDITS = "off";
  await resetStorage();
  await settingsDb.updateSettings({ requestRetry: 0, maxRetryIntervalSec: 0 });
  clearAntigravityProjectCache();
  seedAntigravityIdeVersionCache("2026.12.10-gemini-3-flash-test");
  seedAntigravityCliVersionCache("2026.12.10-gemini-3-flash-test");
});

test.afterEach(() => {
  clearAntigravityProjectCache();
  delete process.env.ANTIGRAVITY_CREDITS;
});

test.after(async () => {
  BaseExecutor.RETRY_CONFIG.delayMs = harness.originalRetryDelayMs;
  await harness.cleanup();
});

test("gemini-3-flash is retired on agy, antigravity and ag, with a Gemini 4 successor", () => {
  for (const provider of ["agy", "antigravity", "ag"]) {
    const retired = findRetiredAntigravityModel(provider, "gemini-3-flash");
    assert.ok(retired, `${provider}/gemini-3-flash must be retired`);
    assert.equal(retired.family, "Gemini 3 Flash");
    assert.equal(retired.replacement, "gemini-4-hydrogen-low");
  }
  assert.equal(
    retiredAntigravityModelMessage(
      "antigravity",
      "gemini-3-flash",
      findRetiredAntigravityModel("antigravity", "gemini-3-flash")!
    ),
    'Model "antigravity/gemini-3-flash" is no longer available: Google retired Gemini 3 Flash ' +
      "on the Antigravity backend. Use gemini-4-hydrogen-low instead."
  );
});

test("gemini-3-flash stays usable where it is alive, and live Gemini ids are untouched", () => {
  for (const provider of ["gemini", "opencode", "opencode-zen", "vertex", "openrouter"]) {
    assert.equal(findRetiredAntigravityModel(provider, "gemini-3-flash"), null, provider);
  }
  for (const id of [
    "gemini-4-hydrogen-low",
    "gemini-4-carbon-medium",
    "gemini-4-neon-high",
    "gemini-3.1-flash-lite",
    "gemini-3.5-flash-lite",
    "gemini-3-flash-preview",
  ]) {
    assert.equal(findRetiredAntigravityModel("antigravity", id), null, id);
  }
});

test("discovery drops gemini-3-flash on both Antigravity catalogs", () => {
  assert.equal(isDiscoverableAntigravityModelId("gemini-3-flash"), false);
  assert.equal(isDiscoverableAgyModelId("gemini-3-flash"), false);
  assert.equal(isDiscoverableAntigravityModelId("gemini-4-hydrogen-low"), true);
  assert.equal(isDiscoverableAgyModelId("gemini-4-hydrogen-low"), true);
});

test("/v1/models does not list gemini-3-flash for agy/antigravity from a stored synced catalog", () => {
  for (const provider of ["antigravity", "agy"]) {
    assert.equal(
      isUnifiedChatSourceModelSelectable(provider, { id: "gemini-3-flash" }),
      false,
      provider
    );
    for (const id of ["gemini-4-hydrogen-low", "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"]) {
      assert.equal(isUnifiedChatSourceModelSelectable(provider, { id }), true, `${provider}/${id}`);
    }
  }
  // Other providers keep listing their own gemini-3-flash.
  assert.equal(isUnifiedChatSourceModelSelectable("opencode", { id: "gemini-3-flash" }), true);
});

test("a chat request for antigravity/gemini-3-flash is refused locally with 404", async () => {
  await providersDb.createProviderConnection({
    provider: "antigravity",
    authType: "oauth",
    name: "antigravity-gemini-3-flash",
    email: "antigravity-gemini-3-flash@example.test",
    accessToken: "ya29.fake-retired-token",
    refreshToken: "1//fake-retired-refresh",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    isActive: true,
    testStatus: "active",
    providerSpecificData: { projectId: "project-retired" },
  });
  let generationCalls = 0;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url.includes(":streamGenerateContent")) generationCalls += 1;
    return new Response(
      'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}\n\n',
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    );
  };

  const response = await handleChat(
    buildRequest({
      body: {
        model: "antigravity/gemini-3-flash",
        stream: true,
        messages: [{ role: "user", content: "responda apenas: ok" }],
      },
    })
  );
  const text = await response.text();

  assert.equal(response.status, 404, text);
  // The public error boundary answers with the controlled model_not_found body (the
  // successor hint stays in the RETIRED_MODEL log line), same as the 3.5–3.7 retirements.
  assert.match(text, /"code":"model_not_found"/);
  assert.equal(generationCalls, 0, "a retired model must never reach Cloud Code");
});
