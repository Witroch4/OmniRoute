/**
 * Claude SIWC contingency: the ChatGPT plan sometimes closes a turn on purpose with an
 * empty assistant message (a `completed` response, 4 output tokens, finish_reason "stop").
 * That is the model's answer, not a broken upstream. OmniRoute used to turn it into a 502,
 * so Claude Code showed an error and resent the identical prompt several times. Only the
 * configured contingency connection gets this trust; every other compatible node keeps the
 * empty-content guard.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-siwc-empty-"));
process.env.DATA_DIR = TEST_DATA_DIR;
const core = await import("../../src/lib/db/core.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const {
  markEmptyTurnExecution,
  hasTrustedEmptyTurn,
  trustedEmptyTurnProtocolFor,
  dropTrustedEmptyTurnPlaceholder,
} = await import("../../open-sse/utils/emptyTurnPolicy.ts");

const enc = new TextEncoder();
const SIWC_URL = "https://api.witdev.com.br/internal/llm/v1/chat/completions";
const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) =>
  `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "gpt-6.1-terra", choices, ...extra })}\n\n`;
// What LiteLLM streams for the plan's empty `completed` turn.
const EMPTY_TURN = [
  chunk([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]),
  chunk([{ index: 0, delta: {}, finish_reason: "stop" }]),
  chunk([], { usage: { prompt_tokens: 286728, completion_tokens: 4, total_tokens: 286732 } }),
  "data: [DONE]\n\n",
];

function upstream(chunks: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const part of chunks) c.enqueue(enc.encode(part));
      c.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const credentials = { connectionId: "siwc-conn", apiKey: "sk-litellm-virtual" };

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("only the configured contingency connection is trusted to end a turn empty", () => {
  const settings = { claudeSiwcContingency: { enabled: true, connectionId: "siwc-conn" } };
  assert.equal(trustedEmptyTurnProtocolFor(settings, { connectionId: "siwc-conn" }), "openai");
  assert.equal(trustedEmptyTurnProtocolFor(settings, { connectionId: "other" }), null);
  assert.equal(trustedEmptyTurnProtocolFor({}, { connectionId: "siwc-conn" }), null);
  assert.equal(trustedEmptyTurnProtocolFor(null, { connectionId: "siwc-conn" }), null);
});

test("a trusted origin's normal empty stop is a trusted empty turn; an untrusted one is not", async () => {
  const trusted = markEmptyTurnExecution(upstream(EMPTY_TURN), SIWC_URL, credentials, {
    trustedProtocol: "openai",
  });
  await trusted.text();
  assert.equal(hasTrustedEmptyTurn(trusted), true);

  // Same bytes from a compatible node without the grant keep the empty-content guard.
  const untrusted = markEmptyTurnExecution(upstream(EMPTY_TURN), SIWC_URL, credentials);
  await untrusted.text();
  assert.equal(hasTrustedEmptyTurn(untrusted), false);

  // A failed stream never becomes a trusted empty turn, even from the trusted origin.
  const failed = markEmptyTurnExecution(
    upstream([chunk([], { error: { message: "boom" } }), ...EMPTY_TURN]),
    SIWC_URL,
    credentials,
    { trustedProtocol: "openai" }
  );
  await failed.text();
  assert.equal(hasTrustedEmptyTurn(failed), false);
});

async function translateToClaude(permitsEmptyTurn?: () => boolean) {
  const options = {
    mode: "translate",
    targetFormat: FORMATS.OPENAI,
    sourceFormat: FORMATS.CLAUDE,
    provider: "openai-compatible-chat-siwc",
    model: "witdev_siwc/gpt-terra-latest",
    body: { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "ok" }] },
    ...(permitsEmptyTurn ? { permitsEmptyTurn } : {}),
  };
  return new Response(
    upstream(EMPTY_TURN).body!.pipeThrough(createSSEStream(options as never))
  ).text();
}

test("a trusted empty turn reaches a Claude client as an empty end_turn, not an error", async () => {
  const text = await translateToClaude(() => true);
  assert.match(text, /"stop_reason":"end_turn"/);
  assert.match(text, /event: message_stop/);
  assert.doesNotMatch(text, /"type":"error"/);
  assert.doesNotMatch(text, /empty response/i);
});

test("without the grant the same empty turn still fails, so other providers can fail over", async () => {
  await assert.rejects(translateToClaude());
  await assert.rejects(translateToClaude(() => false));
});

test("JSON: only the converter's empty placeholder is dropped from a trusted empty turn", () => {
  const empty = {
    type: "message",
    content: [{ type: "text", text: "(empty response)" }],
    stop_reason: "end_turn",
  };
  dropTrustedEmptyTurnPlaceholder(empty);
  assert.deepEqual(empty.content, []);

  const real = {
    type: "message",
    content: [{ type: "text", text: "oi" }],
    stop_reason: "end_turn",
  };
  dropTrustedEmptyTurnPlaceholder(real);
  assert.equal(real.content.length, 1);

  const truncated = {
    type: "message",
    content: [{ type: "text", text: "(empty response)" }],
    stop_reason: "max_tokens",
  };
  dropTrustedEmptyTurnPlaceholder(truncated);
  assert.equal(truncated.content.length, 1);
});
