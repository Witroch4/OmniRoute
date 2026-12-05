/**
 * The public error boundary (hide routed models, control upstream prose) must not take
 * away what clients and OmniRoute's own recovery need:
 * - Claude Code's numeric context-limit messages (it lowers max_tokens / compacts on them);
 * - OmniRoute's own pre-routing refusals (weekly quota with reset time, key scope);
 * - `insufficient_quota` when the provider names it in `type` (clients stop retrying);
 * - `empty_content` on the stream wire (combo quality checks rotate on it).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildControlledErrorBody, errorResponse } from "../../open-sse/utils/error.ts";
import { buildStreamErrorChunks } from "../../open-sse/utils/streamHandler.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";
import { controlChatErrorResponse } from "../../src/sse/handlers/chat/publicErrors.ts";
import { markPublicRejection } from "../../src/sse/handlers/chat/publicRejection.ts";

const decode = (chunks: Uint8Array[]) => chunks.map((c) => new TextDecoder().decode(c)).join("");

test("Claude Code's context-limit messages survive the boundary; other prose does not", () => {
  const tooLong = "prompt is too long: 210345 tokens > 200000 maximum";
  const maxTokens =
    "input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000, " +
    "decrease input length or `max_tokens` and try again";

  assert.equal(buildControlledErrorBody(400, { code: "400" }, tooLong).error.message, tooLong);
  assert.equal(
    buildControlledErrorBody(400, undefined, `[400]: ${maxTokens}`).error.message,
    maxTokens,
    "the internal status prefix is dropped"
  );
  assert.equal(
    buildControlledErrorBody(400, undefined, `${tooLong} for witdev_siwc/gpt-terra-latest`).error
      .message,
    "Bad request",
    "anything beyond the numeric shape falls back to the controlled message"
  );
  assert.equal(
    buildControlledErrorBody(400, undefined, "messages.3: tool_use ids must be unique").error
      .message,
    "Bad request"
  );
});

test("a provider that names insufficient_quota in `type` keeps the quota code", () => {
  const body = buildControlledErrorBody(
    429,
    { type: "insufficient_quota", code: "upstream_error" },
    "Quota exhausted for gpt-6-sol"
  );
  assert.equal(body.error.code, "insufficient_quota");
  assert.equal(body.error.message, "The usage limit has been reached.");
});

test("an empty turn keeps `empty_content` on chat and Responses wires", () => {
  const chat = decode(
    buildStreamErrorChunks(502, FORMATS.OPENAI, { code: "empty_content" }) as Uint8Array[]
  );
  assert.match(chat, /"code":"empty_content"/);
  assert.match(chat, /"message":"The service returned an empty response\."/);

  const responses = decode(
    buildStreamErrorChunks(502, FORMATS.OPENAI_RESPONSES, {
      code: "empty_content",
    }) as Uint8Array[]
  );
  assert.match(responses, /"code":"empty_content"/);

  const generic = decode(
    buildStreamErrorChunks(502, FORMATS.OPENAI, { code: "upstream_error" }) as Uint8Array[]
  );
  assert.doesNotMatch(generic, /upstream_error/, "only controlled codes override the mapping");
});

test("OmniRoute's own pre-routing refusal keeps its wording at the boundary", async () => {
  const message =
    "This API key reached its weekly usage quota (101%). Resets in 2d 23h 1m. " +
    "Choose another allowed model after reset.";
  const response = await controlChatErrorResponse(
    markPublicRejection(errorResponse(400, message, { code: "usage_limit_exceeded" }))
  );
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(body.error.message, message);
  assert.equal(body.error.code, "usage_limit_exceeded");
});

test("an unmarked or route-naming refusal still gets the controlled message", async () => {
  const unmarked = await controlChatErrorResponse(
    errorResponse(400, "This API key reached its weekly usage quota (101%).")
  );
  assert.equal((await unmarked.json()).error.message, "Bad request");

  const routeNaming = await controlChatErrorResponse(
    markPublicRejection(
      errorResponse(503, "Claude SIWC contingency is enabled but its configured target is down")
    )
  );
  const text = JSON.stringify(await routeNaming.json());
  assert.doesNotMatch(text, /SIWC|contingency/i);
});
