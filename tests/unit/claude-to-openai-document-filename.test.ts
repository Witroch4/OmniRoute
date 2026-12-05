/**
 * A Claude `document` block (a PDF that Claude Code's Read tool returns inside a
 * tool_result) becomes an OpenAI `file` part with an inline `file_data` data URI.
 * OpenAI requires `filename` next to `file_data`: without it the Responses API
 * rejects the request with `400 Missing required parameter: 'input[N].content[0]'`
 * (reproduced 2026-12-05 through LiteLLM's chat→Responses bridge on the Claude SIWC
 * contingency; the same PDF with a filename was read correctly). Claude Code sends
 * no `title`, so the translator must supply a filename itself.
 */
import test from "node:test";
import assert from "node:assert/strict";

await import("../../open-sse/translator/bootstrap.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

type Part = Record<string, unknown> & { type?: string; file?: Record<string, unknown> };
type Message = {
  role: string;
  content: unknown;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string }>;
};

const PDF_B64 = Buffer.from("%PDF-1.4 fake document body").toString("base64");
const PDF_DATA_URI = `data:application/pdf;base64,${PDF_B64}`;
const pdfDocument = () => ({
  type: "document",
  source: { type: "base64", media_type: "application/pdf", data: PDF_B64 },
});

// The incident's shape: hook context as mid-array system turns, three parallel tool
// calls, and the Read result is a PDF with no title.
function claudeCodeReadPdfBody() {
  return {
    model: "witdev_siwc/gpt-sol-latest",
    max_tokens: 32000,
    system: [{ type: "text", text: "You are Claude Code." }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Read the contract." }] },
      { role: "system", content: [{ type: "text", text: "hook context" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_1", name: "Grep", input: { pattern: "x" } },
          { type: "tool_use", id: "call_2", name: "PowerShell", input: { command: "ls" } },
          { type: "tool_use", id: "call_3", name: "Read", input: { file_path: "C:/contrato.pdf" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: "grep out" },
          { type: "tool_result", tool_use_id: "call_2", content: [{ type: "text", text: "ps" }] },
          { type: "tool_result", tool_use_id: "call_3", content: [pdfDocument()] },
        ],
      },
    ],
  };
}

function toOpenAI(body: unknown) {
  return translateRequest(
    FORMATS.CLAUDE,
    FORMATS.OPENAI,
    "witdev_siwc/gpt-sol-latest",
    structuredClone(body),
    true,
    null,
    "openai-compatible-chat-test"
  ) as { messages: Message[] };
}

test("a PDF returned by Claude Code's Read is lifted as a file part WITH a filename", () => {
  const { messages } = toOpenAI(claudeCodeReadPdfBody());

  const readResult = messages.find((m) => m.role === "tool" && m.tool_call_id === "call_3");
  assert.ok(readResult, "expected the Read tool message");
  assert.equal(readResult.content, "[tool returned a document; see attached]");

  const lifted = messages.at(-1);
  assert.equal(lifted?.role, "user");
  assert.ok(Array.isArray(lifted?.content), "lifted turn must carry content parts");
  const parts = lifted.content as Part[];
  assert.equal(parts.length, 1);
  assert.equal(parts[0].type, "file");
  assert.deepEqual(parts[0].file, { file_data: PDF_DATA_URI, filename: "document.pdf" });
});

test("a title-less base64 PDF in a user turn also gets a filename", () => {
  const { messages } = toOpenAI({
    model: "m",
    max_tokens: 100,
    messages: [{ role: "user", content: [{ type: "text", text: "Read it" }, pdfDocument()] }],
  });
  const parts = messages.at(-1)?.content as Part[];
  const file = parts.find((p) => p.type === "file");
  assert.ok(file, "expected a file part");
  assert.equal(file.file?.filename, "document.pdf");
});

test("Claude → OpenAI Responses (Codex targets) keeps the filename on input_file", () => {
  const body = translateRequest(
    FORMATS.CLAUDE,
    FORMATS.OPENAI_RESPONSES,
    "gpt-6-sol",
    structuredClone(claudeCodeReadPdfBody()),
    true,
    null,
    "codex"
  ) as { input: Array<Record<string, unknown>> };
  const fileParts = body.input
    .flatMap((item) => (Array.isArray(item.content) ? (item.content as Part[]) : []))
    .filter((p) => p.type === "input_file");
  assert.equal(fileParts.length, 1, `expected one input_file, got ${JSON.stringify(fileParts)}`);
  assert.equal(fileParts[0].filename, "document.pdf");
  assert.equal(fileParts[0].file_data, PDF_DATA_URI);
});
