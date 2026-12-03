// The chat handler enforces the key's simultaneous-request cap (`maxSessions`) at admission.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ISOLATED_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-key-concurrency-"));
process.env.DATA_DIR = ISOLATED_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "key-concurrency-test-secret";
process.env.OMNIROUTE_API_KEY_CONCURRENCY_WAIT_MS = "0";
process.env.OMNIROUTE_API_KEY_CONCURRENCY_RETRY_AFTER_SECONDS = "30";

const core = await import("../../src/lib/db/core.ts");
const usageHistory = await import("../../src/lib/usage/usageHistory.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const chatHandler = await import("../../src/sse/handlers/chat.ts");
const concurrency = await import("../../src/sse/handlers/chat/apiKeyConcurrency.ts");
const semaphore = await import("../../open-sse/services/accountSemaphore.ts");

test.after(() => {
  try {
    usageHistory.clearPendingRequests();
  } catch {}
  try {
    apiKeysDb.resetApiKeyState();
  } catch {}
  semaphore.resetAll();
  core.resetDbInstance();
  fs.rmSync(ISOLATED_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function chatRequest(key: string): Request {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: "openai/gpt-4.1",
      messages: [{ role: "user", content: "hi" }],
    }),
  });
}

async function concurrencyRefusal(response: Response): Promise<boolean> {
  if (response.status !== 429) return false;
  const text = await response.clone().text();
  return text.includes("Too many simultaneous requests for this API key");
}

test("a key at its simultaneous-request cap gets 429 with Retry-After; a free slot lets it through", async () => {
  const created = await apiKeysDb.createApiKey("Concurrency Key", "machine-concurrency");
  await apiKeysDb.updateApiKeyPermissions(created.id, { maxSessions: 1 });

  // Another request of the same key is in flight.
  const inFlight = {};
  assert.deepEqual(
    await concurrency.acquireApiKeyConcurrencySlot(inFlight, created.id, 1, null, {
      OMNIROUTE_API_KEY_CONCURRENCY_WAIT_MS: "0",
    }),
    { ok: true }
  );

  const refused = await chatHandler.handleChat(chatRequest(created.key));
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("Retry-After"), "30");
  assert.equal(await concurrencyRefusal(refused), true);
  assert.equal((await refused.json()).error.code, "api_key_concurrency_limit");

  concurrency.releaseApiKeyConcurrencySlot(inFlight);
  const admitted = await chatHandler.handleChat(chatRequest(created.key));
  assert.equal(await concurrencyRefusal(admitted), false);
  await admitted.text();
  // The admitted request released its slot with its response.
  assert.equal(concurrency.getApiKeyInFlightCounts()[created.id], undefined);
});

test("a key without a cap is never refused for concurrency", async () => {
  const created = await apiKeysDb.createApiKey("Uncapped Key", "machine-uncapped");
  const response = await chatHandler.handleChat(chatRequest(created.key));
  assert.equal(await concurrencyRefusal(response), false);
  await response.text();
});
