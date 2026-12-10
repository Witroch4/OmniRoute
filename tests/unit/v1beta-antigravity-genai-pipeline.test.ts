// End-to-end through the native Gemini route: a `genai` client (the agy app/CLI in
// gateway mode with AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai) calls
// POST /v1beta/models/antigravity/<model>:streamGenerateContent?alt=sse.
// Before the fix the path keyword `antigravity` made the converted OpenAI body
// look like an antigravity envelope, no translation ran and Cloud Code got
// `messages` (400 "Unknown name \"messages\": Cannot find field.").
import test from "node:test";
import assert from "node:assert/strict";

import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("v1beta-antigravity-genai");
const { BaseExecutor, buildRequest, handleChat, resetStorage, settingsDb } = harness;
const providersDb = await import("../../src/lib/db/providers.ts");
const { clearAntigravityProjectCache } =
  await import("../../open-sse/services/antigravityProjectBootstrap.ts");
const { seedAntigravityIdeVersionCache, seedAntigravityCliVersionCache } =
  await import("../../open-sse/services/antigravityVersion.ts");
const { POST: v1betaPost } = await import("../../src/app/api/v1beta/models/[...path]/route.ts");

const MODEL = "gemini-3.8-flash-high";

test.beforeEach(async () => {
  BaseExecutor.RETRY_CONFIG.delayMs = 0;
  process.env.ANTIGRAVITY_CREDITS = "off";
  await resetStorage();
  await settingsDb.updateSettings({ requestRetry: 0, maxRetryIntervalSec: 0 });
  clearAntigravityProjectCache();
  seedAntigravityIdeVersionCache("2026.12.09-v1beta-genai-test");
  seedAntigravityCliVersionCache("2026.12.09-v1beta-genai-test");
});

test.afterEach(() => {
  clearAntigravityProjectCache();
  delete process.env.ANTIGRAVITY_CREDITS;
});

test.after(async () => {
  BaseExecutor.RETRY_CONFIG.delayMs = harness.originalRetryDelayMs;
  await harness.cleanup();
});

async function seedAntigravityConnection() {
  await providersDb.createProviderConnection({
    provider: "antigravity",
    authType: "oauth",
    name: "antigravity-genai",
    email: "antigravity-genai@example.test",
    accessToken: "ya29.fake-genai-token",
    refreshToken: "1//fake-genai-refresh",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    isActive: true,
    testStatus: "active",
    providerSpecificData: { projectId: "project-genai" },
  });
}

/** Stands in for Cloud Code: records generation bodies, answers like the real SSE. */
function stubCloudCode() {
  const generationBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname.includes("cloudcode-pa") && url.pathname.endsWith(":streamGenerateContent")) {
      const raw = await request.text();
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      generationBodies.push(parsed);
      if (parsed.messages !== undefined) {
        // What Cloud Code answers to an OpenAI-shaped body.
        return new Response(
          JSON.stringify({
            error: {
              code: 400,
              message: 'Invalid JSON payload received. Unknown name "messages": Cannot find field.',
              status: "INVALID_ARGUMENT",
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":1,"totalTokenCount":6}}}\n\n',
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );
    }
    if (url.hostname.includes("googleapis.com")) {
      // Metadata/quota side calls: answer empty so they never decide the outcome.
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error(`Unexpected external fetch: ${request.url}`);
  };
  return generationBodies;
}

const GENAI_BODY = {
  systemInstruction: { parts: [{ text: "You are a helpful agent." }] },
  contents: [{ role: "user", parts: [{ text: "responda apenas: ok" }] }],
  generationConfig: { maxOutputTokens: 1024 },
};

async function callGenai(provider: string, action: string) {
  const url = `http://localhost:20128/v1beta/models/${provider}/${MODEL}:${action}${
    action === "streamGenerateContent" ? "?alt=sse" : ""
  }`;
  const request = new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(GENAI_BODY),
  });
  return v1betaPost(request, {
    params: Promise.resolve({ path: [provider, `${MODEL}:${action}`] }),
  });
}

function assertCloudCodeEnvelope(body: Record<string, unknown> | undefined) {
  assert.ok(body, "Cloud Code must have been called");
  assert.equal(body.messages, undefined, "OpenAI messages must not reach Cloud Code");
  const inner = body.request as Record<string, unknown> | undefined;
  assert.ok(inner, "Cloud Code body must carry the request envelope");
  assert.equal(inner.messages, undefined);
  assert.ok(Array.isArray(inner.contents) && inner.contents.length > 0);
  assert.match(JSON.stringify(inner.contents), /responda apenas: ok/);
}

test("genai stream on antigravity/<model> reaches Cloud Code as contents and streams Gemini SSE back", async () => {
  await seedAntigravityConnection();
  const generationBodies = stubCloudCode();

  const response = await callGenai("antigravity", "streamGenerateContent");
  const text = await response.text();

  assert.equal(response.status, 200, text);
  assertCloudCodeEnvelope(generationBodies[0]);
  const chunks = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as { candidates?: Array<{ content?: unknown }> });
  assert.ok(chunks.length > 0, `expected Gemini SSE chunks, got: ${text.slice(0, 300)}`);
  assert.match(JSON.stringify(chunks.map((c) => c.candidates)), /"text":"ok"/);
  assert.doesNotMatch(text, /\[DONE\]/, "Gemini SSE has no [DONE] sentinel");
});

test("genai non-stream on antigravity/<model> returns a Gemini GenerateContentResponse", async () => {
  await seedAntigravityConnection();
  const generationBodies = stubCloudCode();

  const response = await callGenai("antigravity", "generateContent");
  const payload = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };

  assert.equal(response.status, 200, JSON.stringify(payload));
  assertCloudCodeEnvelope(generationBodies[0]);
  assert.equal(payload.candidates?.[0]?.content?.parts?.[0]?.text, "ok");
});

test("the agy/ alias on the same route keeps working", async () => {
  await providersDb.createProviderConnection({
    provider: "agy",
    authType: "oauth",
    name: "agy-genai",
    email: "agy-genai@example.test",
    accessToken: "ya29.fake-agy-token",
    refreshToken: "1//fake-agy-refresh",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    isActive: true,
    testStatus: "active",
    providerSpecificData: { projectId: "project-genai" },
  });
  const generationBodies = stubCloudCode();

  const response = await callGenai("agy", "streamGenerateContent");
  const text = await response.text();

  assert.equal(response.status, 200, text);
  assertCloudCodeEnvelope(generationBodies[0]);
  assert.match(text, /"text":"ok"/);
});

test("the openai protocol (/v1/chat/completions) on antigravity/<model> is unchanged", async () => {
  await seedAntigravityConnection();
  const generationBodies = stubCloudCode();

  const response = await handleChat(
    buildRequest({
      body: {
        model: `antigravity/${MODEL}`,
        stream: false,
        messages: [{ role: "user", content: "responda apenas: ok" }],
      },
    })
  );
  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };

  assert.equal(response.status, 200, JSON.stringify(payload));
  assertCloudCodeEnvelope(generationBodies[0]);
  assert.equal(payload.choices?.[0]?.message?.content, "ok");
});
