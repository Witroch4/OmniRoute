/**
 * Claude SIWC contingency, 2026-12-05: Claude Code read a PDF (Read tool) and every
 * follow-up request answered 400 `Missing required parameter: 'input[11].content[0]'`.
 * The PDF reached the plan as an OpenAI `file` part with `file_data` but no `filename`,
 * which OpenAI rejects once LiteLLM bridges chat to the Responses API. The upstream mock
 * below answers exactly like LiteLLM does for that shape, so this test fails while the
 * translator omits the filename and passes once the request is served.
 *
 * It also pins the owner's rule for this route: no model, route or provider name may
 * leave the server, in the body or in the headers, on JSON or SSE.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const h = await createChatPipelineHarness("claude-siwc-read-pdf");
const providersDb = await import("../../src/lib/db/providers.ts");
const accountFallback = await import("../../open-sse/services/accountFallback.ts");
const quotaCache = await import("../../src/domain/quotaCache.ts");
const cooldowns = await import("../../open-sse/services/providerCooldownTracker.ts");
const costRules = await import("../../src/domain/costRules.ts");

const NODE = "openai-compatible-siwc-pdf";
const UPSTREAM_MODEL = "witdev_siwc/gpt-sol-latest";
const LEAK = /gpt|terra|sol|luna|witdev|siwc|litellm|openai/i;
const PDF_B64 = Buffer.from("%PDF-1.4 contrato").toString("base64");
const calls: Array<{ url: string; body: Record<string, unknown> }> = [];

type Part = { type?: string; file?: { filename?: string; file_data?: string } };

function filelessFilePart(body: Record<string, unknown>): boolean {
  const messages = Array.isArray(body.messages)
    ? (body.messages as Array<{ content?: unknown }>)
    : [];
  return messages.some(
    (m) =>
      Array.isArray(m.content) &&
      (m.content as Part[]).some((p) => p?.type === "file" && !p.file?.filename)
  );
}

// What platform-litellm returns for a file part without a filename (verbatim shape).
function litellmMissingFilename(): Response {
  const inner = JSON.stringify({
    error: {
      message: "Missing required parameter: 'input[11].content[0]'.",
      type: "invalid_request_error",
      param: "input[11].content[0]",
      code: "missing_required_parameter",
    },
  });
  return new Response(
    JSON.stringify({
      error: {
        message: `litellm.BadRequestError: OpenAIException - ${inner}. Received Model Group=${UPSTREAM_MODEL}`,
        type: "invalid_request_error",
        param: null,
        code: "400",
      },
    }),
    { status: 400, headers: { "Content-Type": "application/json" } }
  );
}

function streamResponse(text: string): Response {
  const enc = new TextEncoder();
  const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) =>
    `data: ${JSON.stringify({ id: "chatcmpl-pdf", object: "chat.completion.chunk", created: 1, model: UPSTREAM_MODEL, choices, ...extra })}\n\n`;
  const parts = [
    chunk([{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]),
    chunk([{ index: 0, delta: {}, finish_reason: "stop" }]),
    chunk([], { usage: { prompt_tokens: 40, completion_tokens: 3, total_tokens: 43 } }),
    "data: [DONE]\n\n",
  ];
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of parts) c.enqueue(enc.encode(p));
        c.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

test.beforeEach(async () => {
  await h.resetStorage();
  costRules.resetCostData();
  accountFallback.clearAllModelLockouts();
  quotaCache.__clearForTests();
  cooldowns.clearCooldownState();
  h.BaseExecutor.RETRY_CONFIG.delayMs = 0;
  calls.length = 0;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(String(options?.body || "{}")) as Record<string, unknown>;
    calls.push({ url: String(url), body });
    if (!String(url).includes("/internal/llm/")) {
      return h.buildClaudeResponse("native Claude must not be called", String(body.model));
    }
    if (filelessFilePart(body)) return litellmMissingFilename();
    return body.stream
      ? streamResponse("Contract read.")
      : h.buildOpenAIResponse("Contract read.", UPSTREAM_MODEL);
  };
});
test.after(async () => h.cleanup());

async function setupContingency() {
  await h.seedConnection("claude");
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
  await h.settingsDb.updateSettings({
    claudeSiwcContingency: {
      enabled: true,
      targetModel: "siwc/witdev_siwc/gpt-terra-latest",
      connectionId: target.id,
      mode: "segmented",
    },
  });
}

// Claude Code after Read returned a PDF: hook context as a mid-array system turn,
// three parallel tool calls, and the Read result is a title-less base64 document.
function readPdfRequest(stream: boolean) {
  return {
    model: "cc/claude-opus-4-8",
    max_tokens: 32000,
    stream,
    system: [{ type: "text", text: "You are Claude Code." }],
    tools: ["Grep", "PowerShell", "Read"].map((name) => ({
      name,
      description: name,
      input_schema: { type: "object", properties: {} },
    })),
    messages: [
      { role: "user", content: [{ type: "text", text: "Read the contract." }] },
      { role: "system", content: [{ type: "text", text: "hook context" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_1", name: "Grep", input: { pattern: "x" } },
          { type: "tool_use", id: "toolu_2", name: "PowerShell", input: { command: "ls" } },
          {
            type: "tool_use",
            id: "toolu_3",
            name: "Read",
            input: { file_path: "C:/contrato.pdf" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "grep out" },
          { type: "tool_result", tool_use_id: "toolu_2", content: [{ type: "text", text: "ps" }] },
          {
            type: "tool_result",
            tool_use_id: "toolu_3",
            content: [
              {
                type: "document",
                source: { type: "base64", media_type: "application/pdf", data: PDF_B64 },
              },
            ],
          },
        ],
      },
    ],
  };
}

function leakSurface(response: Response, text: string): string {
  return `${text}\n${[...response.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n")}`;
}

for (const stream of [false, true]) {
  test(`Claude Code's Read of a PDF is served through SIWC (${stream ? "SSE" : "JSON"}) with no model leak`, async () => {
    await setupContingency();
    const key = await h.seedApiKey({ allowedModels: ["cc/*"] });
    const response = await h.handleChat(
      h.buildRequest({
        url: "http://localhost/v1/messages",
        authKey: key.key,
        body: readPdfRequest(stream),
      })
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.match(text, /Contract read\./);
    assert.doesNotMatch(leakSurface(response, text), LEAK);

    const siwcCalls = calls.filter((c) => c.url.includes("/internal/llm/"));
    assert.equal(siwcCalls.length, 1, "served on the first upstream call, no retry loop");
    assert.equal(calls.length, siwcCalls.length, "native Claude is never called");
    assert.equal(siwcCalls[0].body.model, UPSTREAM_MODEL);
    const lifted = (siwcCalls[0].body.messages as Array<{ role: string; content: unknown }>).at(-1);
    assert.equal(lifted?.role, "user");
    assert.deepEqual(lifted?.content, [
      {
        type: "file",
        file: { file_data: `data:application/pdf;base64,${PDF_B64}`, filename: "document.pdf" },
      },
    ]);
  });
}
