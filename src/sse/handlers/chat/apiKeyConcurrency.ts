/**
 * Per-API-key cap on simultaneous chat requests (the key's `maxSessions` field).
 *
 * `maxSessions` used to limit "active sessions" — conversation fingerprints (model + system
 * prompt + first user message + tools + connection) kept for 15 minutes after their last
 * request. One Claude Code window produces many of those (main model, Haiku side calls, every
 * sub-agent) and none ever ends, so the count drifted away from anything a user could act on
 * and the limit blocked or allowed requests arbitrarily. The field now caps what actually loads
 * the upstream accounts: requests of that key IN FLIGHT at the same moment, from admission until
 * the response body finishes (or the client goes away).
 *
 * Over the cap a request first waits a short while for a slot — a burst of parallel sub-agents is
 * smoothed into a short delay without any error — and only if no slot frees in time does it get
 * a 429 with `Retry-After`, so the client backs off for a while before trying again.
 */
import {
  acquire,
  getStats as getSemaphoreStats,
} from "@omniroute/open-sse/services/accountSemaphore.ts";
import { wrapReadableStreamWithFinalize } from "@omniroute/open-sse/handlers/chatCore/streamFinalize.ts";
import { isSemaphoreCapacityError } from "@omniroute/open-sse/handlers/chatCore/streamErrorResult.ts";

const KEY_PREFIX = "apikey:";
const DEFAULT_WAIT_MS = 10_000;
const MAX_WAIT_MS = 120_000;
const DEFAULT_RETRY_AFTER_SECONDS = 30;
const MAX_RETRY_AFTER_SECONDS = 600;
/**
 * A slot is normally released when the response body ends or is cancelled. This ceiling only
 * guards against a response whose body is never read nor cancelled: such a request must not keep
 * the key's slot forever and lock the key out.
 */
const MAX_SLOT_HOLD_MS = 30 * 60 * 1000;

type Env = Record<string, string | undefined>;

function readInteger(raw: string | undefined): number | null {
  if (raw == null || raw.trim() === "") return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** How long an over-cap request waits for a slot (`OMNIROUTE_API_KEY_CONCURRENCY_WAIT_MS`, 0 = no wait). */
export function getApiKeyConcurrencyWaitMs(env: Env = process.env): number {
  const parsed = readInteger(env.OMNIROUTE_API_KEY_CONCURRENCY_WAIT_MS);
  return parsed === null ? DEFAULT_WAIT_MS : Math.min(parsed, MAX_WAIT_MS);
}

/** `Retry-After` of the 429 (`OMNIROUTE_API_KEY_CONCURRENCY_RETRY_AFTER_SECONDS`, 1-600). */
export function getApiKeyConcurrencyRetryAfterSeconds(env: Env = process.env): number {
  const parsed = readInteger(env.OMNIROUTE_API_KEY_CONCURRENCY_RETRY_AFTER_SECONDS);
  if (parsed === null || parsed < 1) return DEFAULT_RETRY_AFTER_SECONDS;
  return Math.min(parsed, MAX_RETRY_AFTER_SECONDS);
}

export function apiKeyConcurrencyGateKey(apiKeyId: string): string {
  return `${KEY_PREFIX}${apiKeyId}`;
}

/** Normalizes the stored `maxSessions` value: a positive integer is the cap, anything else is off. */
export function resolveApiKeyConcurrencyLimit(maxSessions: unknown): number {
  return typeof maxSessions === "number" && Number.isInteger(maxSessions) && maxSessions > 0
    ? maxSessions
    : 0;
}

export type ApiKeyConcurrencySlot =
  { ok: true } | { ok: false; limit: number; retryAfterSeconds: number };

/** Release functions of the slots held by in-progress requests, keyed by the request object. */
const heldSlots = new WeakMap<object, () => void>();

/**
 * Takes a slot of the key's cap for `request`, waiting up to the configured time. Resolves
 * `{ ok: false }` when the cap stays full (or the key's wait queue is full); the caller answers
 * 429 then. A cap of 0 is unlimited. Abort errors from `signal` propagate.
 */
export async function acquireApiKeyConcurrencySlot(
  request: object | null | undefined,
  apiKeyId: string | null | undefined,
  limit: number,
  signal: AbortSignal | null = null,
  env: Env = process.env
): Promise<ApiKeyConcurrencySlot> {
  if (!request || typeof request !== "object" || !apiKeyId || !(limit > 0)) return { ok: true };
  if (heldSlots.has(request)) return { ok: true };

  const waitMs = getApiKeyConcurrencyWaitMs(env);
  let release: () => void;
  try {
    release = await acquire(apiKeyConcurrencyGateKey(apiKeyId), {
      maxConcurrency: limit,
      timeoutMs: waitMs,
      signal,
      failFast: waitMs <= 0,
    });
  } catch (error) {
    if (isSemaphoreCapacityError(error)) {
      return { ok: false, limit, retryAfterSeconds: getApiKeyConcurrencyRetryAfterSeconds(env) };
    }
    throw error;
  }

  let released = false;
  const safety = setTimeout(() => releaseOnce(), MAX_SLOT_HOLD_MS);
  safety.unref?.();
  function releaseOnce() {
    if (released) return;
    released = true;
    clearTimeout(safety);
    heldSlots.delete(request as object);
    release();
  }
  heldSlots.set(request, releaseOnce);
  return { ok: true };
}

/** Releases the slot held for `request` right away (no-op when none is held). */
export function releaseApiKeyConcurrencySlot(request: object | null | undefined): void {
  if (!request || typeof request !== "object") return;
  heldSlots.get(request)?.();
}

/**
 * Hands the slot held for `request` to `response`: it is released when the body has been fully
 * read, errors or is cancelled (client gone), or at once when there is no body.
 */
export function bindApiKeyConcurrencySlotToResponse(
  request: object | null | undefined,
  response: Response
): Response {
  if (!request || typeof request !== "object") return response;
  const release = heldSlots.get(request);
  if (!release) return response;
  if (!response?.body) {
    release();
    return response;
  }
  return new Response(wrapReadableStreamWithFinalize(response.body, release), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

type ChatHandler<Args extends unknown[]> = (request: any, ...rest: Args) => Promise<Response>;

/**
 * Wraps the chat handler so that whatever slot the handler takes for the request is released
 * with the response body, or immediately if the handler throws.
 */
export function withApiKeyConcurrencyRelease<Args extends unknown[]>(
  handler: ChatHandler<Args>
): ChatHandler<Args> {
  return async (request: any, ...rest: Args) => {
    try {
      const response = await handler(request, ...rest);
      return bindApiKeyConcurrencySlotToResponse(request, response);
    } catch (error) {
      releaseApiKeyConcurrencySlot(request);
      throw error;
    }
  };
}

/** Requests in flight per API key id, for keys whose cap gate exists. */
export function getApiKeyInFlightCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [key, entry] of Object.entries(getSemaphoreStats())) {
    if (!key.startsWith(KEY_PREFIX) || entry.running <= 0) continue;
    counts[key.slice(KEY_PREFIX.length)] = entry.running;
  }
  return counts;
}
