/**
 * Per-API-key cap on simultaneous chat requests (`maxSessions`): a slot per request from
 * admission until the response body ends; over the cap a short wait, then a 429 with
 * Retry-After.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resetAll } from "../../open-sse/services/accountSemaphore.ts";
import {
  acquireApiKeyConcurrencySlot,
  getApiKeyConcurrencyRetryAfterSeconds,
  getApiKeyConcurrencyWaitMs,
  getApiKeyInFlightCounts,
  releaseApiKeyConcurrencySlot,
  resolveApiKeyConcurrencyLimit,
  withApiKeyConcurrencyRelease,
} from "../../src/sse/handlers/chat/apiKeyConcurrency.ts";

const NO_WAIT = { OMNIROUTE_API_KEY_CONCURRENCY_WAIT_MS: "0" };
let keySeq = 0;
const newKey = () => `key-${process.pid}-${++keySeq}`;
const req = () => ({}) as object;

test.afterEach(() => resetAll());

async function readAll(response: Response): Promise<string> {
  return await response.text();
}

test("limit and env knobs", () => {
  assert.equal(resolveApiKeyConcurrencyLimit(4), 4);
  assert.equal(resolveApiKeyConcurrencyLimit(0), 0);
  assert.equal(resolveApiKeyConcurrencyLimit(-2), 0);
  assert.equal(resolveApiKeyConcurrencyLimit(2.5), 0);
  assert.equal(resolveApiKeyConcurrencyLimit(null), 0);
  assert.equal(getApiKeyConcurrencyWaitMs({}), 10_000);
  assert.equal(getApiKeyConcurrencyWaitMs(NO_WAIT), 0);
  assert.equal(
    getApiKeyConcurrencyWaitMs({ OMNIROUTE_API_KEY_CONCURRENCY_WAIT_MS: "999999" }),
    120_000
  );
  assert.equal(getApiKeyConcurrencyWaitMs({ OMNIROUTE_API_KEY_CONCURRENCY_WAIT_MS: "x" }), 10_000);
  assert.equal(getApiKeyConcurrencyRetryAfterSeconds({}), 30);
  assert.equal(
    getApiKeyConcurrencyRetryAfterSeconds({
      OMNIROUTE_API_KEY_CONCURRENCY_RETRY_AFTER_SECONDS: "60",
    }),
    60
  );
  assert.equal(
    getApiKeyConcurrencyRetryAfterSeconds({
      OMNIROUTE_API_KEY_CONCURRENCY_RETRY_AFTER_SECONDS: "0",
    }),
    30
  );
  assert.equal(
    getApiKeyConcurrencyRetryAfterSeconds({
      OMNIROUTE_API_KEY_CONCURRENCY_RETRY_AFTER_SECONDS: "9999",
    }),
    600
  );
});

test("requests within the cap pass; the next one is refused with Retry-After when nothing frees", async () => {
  const key = newKey();
  const held = [req(), req()];
  for (const r of held) {
    assert.deepEqual(await acquireApiKeyConcurrencySlot(r, key, 2, null, NO_WAIT), { ok: true });
  }
  assert.equal(getApiKeyInFlightCounts()[key], 2);
  assert.deepEqual(await acquireApiKeyConcurrencySlot(req(), key, 2, null, NO_WAIT), {
    ok: false,
    limit: 2,
    retryAfterSeconds: 30,
  });
  // Another key is not affected.
  assert.deepEqual(await acquireApiKeyConcurrencySlot(req(), newKey(), 2, null, NO_WAIT), {
    ok: true,
  });
  for (const r of held) releaseApiKeyConcurrencySlot(r);
  assert.equal(getApiKeyInFlightCounts()[key], undefined);
});

test("an over-cap request waits for a slot that frees within the wait, without any error", async () => {
  const key = newKey();
  const first = req();
  await acquireApiKeyConcurrencySlot(first, key, 1, null, NO_WAIT);
  setTimeout(() => releaseApiKeyConcurrencySlot(first), 50);
  const startedAt = Date.now();
  const slot = await acquireApiKeyConcurrencySlot(req(), key, 1, null, {
    OMNIROUTE_API_KEY_CONCURRENCY_WAIT_MS: "2000",
  });
  assert.deepEqual(slot, { ok: true });
  assert.ok(Date.now() - startedAt < 1_500);
});

test("the wait is bounded: no slot in time means a 429 after the wait", async () => {
  const key = newKey();
  await acquireApiKeyConcurrencySlot(req(), key, 1, null, NO_WAIT);
  const startedAt = Date.now();
  const slot = await acquireApiKeyConcurrencySlot(req(), key, 1, null, {
    OMNIROUTE_API_KEY_CONCURRENCY_WAIT_MS: "150",
    OMNIROUTE_API_KEY_CONCURRENCY_RETRY_AFTER_SECONDS: "45",
  });
  assert.deepEqual(slot, { ok: false, limit: 1, retryAfterSeconds: 45 });
  assert.ok(Date.now() - startedAt >= 120);
});

test("a cap of 0 is unlimited and one request never takes two slots", async () => {
  const key = newKey();
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(await acquireApiKeyConcurrencySlot(req(), key, 0, null, NO_WAIT), {
      ok: true,
    });
  }
  assert.equal(getApiKeyInFlightCounts()[key], undefined);
  const r = req();
  await acquireApiKeyConcurrencySlot(r, key, 1, null, NO_WAIT);
  assert.deepEqual(await acquireApiKeyConcurrencySlot(r, key, 1, null, NO_WAIT), { ok: true });
  assert.equal(getApiKeyInFlightCounts()[key], 1);
});

test("the slot is held while the response streams and released when the body ends", async () => {
  const key = newKey();
  const handler = withApiKeyConcurrencyRelease(async (request: object) => {
    await acquireApiKeyConcurrencySlot(request, key, 1, null, NO_WAIT);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: hi\n\n"));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "x-test": "1" } });
  });
  const response = await handler(req());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-test"), "1");
  assert.equal(getApiKeyInFlightCounts()[key], 1, "slot held until the client reads the body");
  assert.equal(await readAll(response), "data: hi\n\n");
  assert.equal(getApiKeyInFlightCounts()[key], undefined);
});

test("the slot is released when the client goes away mid-stream", async () => {
  const key = newKey();
  const handler = withApiKeyConcurrencyRelease(async (request: object) => {
    await acquireApiKeyConcurrencySlot(request, key, 1, null, NO_WAIT);
    return new Response(new ReadableStream<Uint8Array>({ pull() {} }), { status: 200 });
  });
  const response = await handler(req());
  assert.equal(getApiKeyInFlightCounts()[key], 1);
  await response.body!.cancel("client closed");
  assert.equal(getApiKeyInFlightCounts()[key], undefined);
});

test("the slot is released at once for a body-less response and when the handler throws", async () => {
  const key = newKey();
  const noBody = withApiKeyConcurrencyRelease(async (request: object) => {
    await acquireApiKeyConcurrencySlot(request, key, 1, null, NO_WAIT);
    return new Response(null, { status: 204 });
  });
  assert.equal((await noBody(req())).status, 204);
  assert.equal(getApiKeyInFlightCounts()[key], undefined);

  const throws = withApiKeyConcurrencyRelease(async (request: object) => {
    await acquireApiKeyConcurrencySlot(request, key, 1, null, NO_WAIT);
    throw new Error("boom");
  });
  await assert.rejects(throws(req()), /boom/);
  assert.equal(getApiKeyInFlightCounts()[key], undefined);
  // The key is usable again.
  assert.deepEqual(await acquireApiKeyConcurrencySlot(req(), key, 1, null, NO_WAIT), { ok: true });
});

test("responses of requests that took no slot pass through untouched", async () => {
  const original = new Response("plain", { status: 201 });
  const handler = withApiKeyConcurrencyRelease(async () => original);
  assert.equal(await handler(req()), original);
});
