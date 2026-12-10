/**
 * The /v1beta Gemini ingress puts caller-chosen segments in its path:
 * /v1beta/models/<provider>/<model>:<action>. A provider or model segment that
 * happens to be an endpoint keyword must not steer format detection.
 *
 * Regression: `/v1beta/models/antigravity/gemini-3-flash:streamGenerateContent`
 * matched the `/antigravity` inbound-endpoint carve-out (meant for
 * `/v1/antigravity`), so the converted OpenAI body was classified as
 * sourceFormat "antigravity". With target "antigravity" too, no translation ran
 * and Cloud Code received `messages`: 400 "Invalid JSON payload received.
 * Unknown name \"messages\": Cannot find field." The `agy/` alias of the same
 * provider worked because its path carries no keyword.
 */
import test from "node:test";
import assert from "node:assert/strict";

const { detectFormatFromEndpoint, detectFormatFromUrl } =
  await import("../../open-sse/services/provider.ts");
const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { translateRequest, initTranslators } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

initTranslators();

const GENAI_BODY = {
  systemInstruction: { parts: [{ text: "You are a helpful agent." }] },
  contents: [{ role: "user", parts: [{ text: "responda apenas: ok" }] }],
  generationConfig: { maxOutputTokens: 1024 },
};

const INGRESS_PATHS = [
  "/v1beta/models/antigravity/gemini-3-flash:streamGenerateContent",
  "/api/v1beta/models/antigravity/gemini-3-flash:streamGenerateContent",
  "/v1beta/models/antigravity/gemini-3-flash:generateContent",
  "/v1beta/models/antigravity:generateContent",
];

test("converted body on a /v1beta path whose provider is 'antigravity' detects as openai", () => {
  const converted = convertGeminiToInternal(GENAI_BODY, "antigravity/gemini-3-flash", true);
  for (const path of INGRESS_PATHS) {
    assert.equal(detectFormatFromEndpoint(converted, path), "openai", path);
  }
  assert.equal(
    detectFormatFromUrl(
      converted,
      "http://127.0.0.1:20128/v1beta/models/antigravity/gemini-3-flash:streamGenerateContent?alt=sse"
    ),
    "openai"
  );
});

test("other endpoint keywords in the /v1beta provider segment do not steer detection either", () => {
  const converted = convertGeminiToInternal(GENAI_BODY, "x/y", false);
  for (const keyword of ["messages", "responses", "chat/completions"]) {
    const path = `/v1beta/models/${keyword}/some-model:generateContent`;
    assert.equal(detectFormatFromEndpoint(converted, path), "openai", path);
  }
});

test("a raw gemini body on a /v1beta antigravity path still detects from the body", () => {
  assert.equal(
    detectFormatFromEndpoint(
      GENAI_BODY,
      "/v1beta/models/antigravity/gemini-3-flash:streamGenerateContent"
    ),
    "gemini"
  );
});

test("the /v1/antigravity inbound endpoint keeps its carve-out", () => {
  const envelope = {
    model: "gemini-3-flash",
    project: "projects/test",
    request: { contents: [{ role: "user", parts: [{ text: "oi" }] }] },
  };
  assert.equal(detectFormatFromEndpoint(envelope, "/v1/antigravity"), "antigravity");
  assert.equal(
    detectFormatFromEndpoint(envelope, "/api/v1/antigravity:streamGenerateContent"),
    "antigravity"
  );
});

test("genai ingress → antigravity target sends a cloudcode body, not OpenAI messages", () => {
  const url =
    "http://127.0.0.1:20128/v1beta/models/antigravity/gemini-3-flash:streamGenerateContent?alt=sse";
  const converted = convertGeminiToInternal(GENAI_BODY, "antigravity/gemini-3-flash", true);
  const sourceFormat = detectFormatFromUrl(converted, url);
  const upstream = translateRequest(
    sourceFormat,
    FORMATS.ANTIGRAVITY,
    "gemini-3-flash",
    structuredClone(converted),
    true,
    null,
    "antigravity"
  ) as Record<string, unknown> & { request?: Record<string, unknown> };

  assert.equal(upstream.messages, undefined, "top-level messages must not reach Cloud Code");
  assert.ok(upstream.request, "antigravity body must carry the request envelope");
  assert.equal(upstream.request.messages, undefined);
  const contents = upstream.request.contents as Array<{ parts?: Array<{ text?: string }> }>;
  assert.ok(Array.isArray(contents) && contents.length > 0, "request.contents must be present");
  const text = JSON.stringify(contents);
  assert.match(text, /responda apenas: ok/);
});
