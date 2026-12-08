/**
 * Automatic redemption of a banked Codex reset credit the moment an account runs out.
 *
 * Opt-in per connection (`providerSpecificData.codexAutoReset`). It spends the same credit the
 * dashboard button spends (consumeCodexResetCredit, soonest-expiring first), which also
 * releases the local quota cooldown so the account re-enters rotation.
 *
 * A credit cannot be given back, so every path below needs positive evidence:
 *   - a FRESH upstream reading (never a stale cache) shows a main weekly/monthly window spent;
 *   - that window does not renew by itself within the next hour;
 *   - at most one redemption per account per hour, with a persisted request id reused while
 *     the outcome is unknown.
 * Short (5h) windows, Spark and code-review limits never spend a credit.
 */
import { randomUUID } from "node:crypto";
import { logger } from "@omniroute/open-sse/utils/logger.ts";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error.ts";
import { logAuditEvent } from "@/lib/compliance";
import {
  getCodexAutoResetState,
  setCodexAutoResetState,
  type CodexAutoResetState,
} from "@/lib/db/codexAutoReset";
import { getProviderConnectionById } from "@/lib/db/providers";
import { isConnectionUnavailableToAuxiliaryActivity } from "@/lib/exclusiveLeaseIsolation";
import { consumeCodexResetCredit } from "@/lib/usage/codexResetCredits";
import { fetchAndPersistProviderLimits } from "@/lib/usage/providerLimits";

const log = logger("CodexAutoReset");

const HOUR_MS = 3_600_000;
export const MIN_TIME_TO_NATURAL_RESET_MS = HOUR_MS;
export const MIN_BETWEEN_REDEMPTIONS_MS = HOUR_MS;
const RETRY_AFTER_REFUSAL_MS = 10 * 60_000;
const RETRY_AFTER_UNKNOWN_MS = 2 * 60_000;
const LONG_WINDOW_MIN_SECONDS = 24 * 3600;
const MAIN_WINDOWS = ["session", "weekly"] as const;
/** Upstream said no without spending anything, so the next attempt gets a new request id. */
const REFUSED_CODES = new Set(["no_credit", "nothing_to_reset"]);

type JsonRecord = Record<string, unknown>;

export type CodexAutoResetSkip =
  | "disabled"
  | "leased"
  | "reading_unavailable"
  | "quota_available"
  | "renews_soon"
  | "no_credit"
  | "recently_redeemed"
  | "backoff";

export interface CodexAutoResetResult {
  status: "redeemed" | "failed" | "skipped";
  reason?: CodexAutoResetSkip | string;
  /** Lowest remaining percent among the main windows, when a fresh reading exists. */
  remaining?: number;
}

export interface CodexAutoResetDeps {
  isLeased: (id: string) => Promise<boolean>;
  getConnection: (id: string) => Promise<JsonRecord | null>;
  readUsage: (id: string) => Promise<JsonRecord>;
  redeem: (id: string, idempotencyKey: string) => Promise<unknown>;
  getState: (id: string) => CodexAutoResetState | null;
  setState: (id: string, state: CodexAutoResetState) => void;
  audit: (id: string, details: JsonRecord) => void;
  now: () => number;
}

const defaultDeps: CodexAutoResetDeps = {
  isLeased: isConnectionUnavailableToAuxiliaryActivity,
  getConnection: async (id) => (await getProviderConnectionById(id)) as JsonRecord | null,
  readUsage: async (id) => (await fetchAndPersistProviderLimits(id, "scheduled")).usage,
  redeem: (id, key) => consumeCodexResetCredit(id, key),
  getState: getCodexAutoResetState,
  setState: setCodexAutoResetState,
  audit: (id, details) =>
    logAuditEvent({ action: "provider.codex_reset_credit.auto_redeemed", target: id, details }),
  now: () => Date.now(),
};

function toRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

export function isCodexAutoResetEnabled(connection: unknown): boolean {
  const record = toRecord(connection);
  return (
    record.provider === "codex" &&
    record.authType === "oauth" &&
    record.isActive !== false &&
    toRecord(record.providerSpecificData).codexAutoReset === true
  );
}

interface MainWindow {
  key: string;
  used: number;
  resetAtMs: number | null;
  windowSeconds: number | null;
}

function readMainWindows(usage: JsonRecord): MainWindow[] {
  const quotas = toRecord(usage.quotas);
  return MAIN_WINDOWS.flatMap((key) => {
    const quota = toRecord(quotas[key]);
    const used = Number(quota.used);
    if (quota.used === undefined || quota.used === null || !Number.isFinite(used)) return [];
    const resetAtMs = typeof quota.resetAt === "string" ? Date.parse(quota.resetAt) : NaN;
    const windowSeconds = Number(quota.windowSeconds);
    return [
      {
        key,
        used,
        resetAtMs: Number.isFinite(resetAtMs) ? resetAtMs : null,
        windowSeconds: windowSeconds > 0 ? windowSeconds : null,
      },
    ];
  });
}

function isLongWindow(window: MainWindow, nowMs: number): boolean {
  if (window.windowSeconds !== null) return window.windowSeconds >= LONG_WINDOW_MIN_SECONDS;
  // Without a reported length, only a renewal further out than any 5h window counts.
  return window.resetAtMs !== null && window.resetAtMs - nowMs > 6 * HOUR_MS;
}

function findSpentWindow(usage: JsonRecord, nowMs: number): MainWindow | null {
  const windows = readMainWindows(usage);
  const highest = Math.max(0, ...windows.map((window) => window.used));
  const spent = windows.filter(
    (window) =>
      window.used >= 100 ||
      (usage.limitReached === true && window.used === highest && highest >= 95)
  );
  return spent.find((window) => isLongWindow(window, nowMs)) ?? null;
}

function windowId(window: MainWindow): string {
  return `${window.key}:${window.resetAtMs === null ? "?" : Math.round(window.resetAtMs / HOUR_MS)}`;
}

async function attempt(
  connectionId: string,
  trigger: string,
  deps: CodexAutoResetDeps
): Promise<CodexAutoResetResult> {
  const skip = (reason: CodexAutoResetSkip, remaining?: number): CodexAutoResetResult => ({
    status: "skipped",
    reason,
    remaining,
  });

  if (!isCodexAutoResetEnabled(await deps.getConnection(connectionId))) return skip("disabled");
  if (await deps.isLeased(connectionId)) return skip("leased");

  const usage = await deps.readUsage(connectionId);
  if (usage._stale || usage.message) return skip("reading_unavailable");
  const windows = readMainWindows(usage);
  if (windows.length === 0) return skip("reading_unavailable");
  const remaining = 100 - Math.max(...windows.map((window) => window.used));

  const spent = findSpentWindow(usage, deps.now());
  if (!spent) return skip("quota_available", remaining);
  if (spent.resetAtMs !== null && spent.resetAtMs - deps.now() < MIN_TIME_TO_NATURAL_RESET_MS) {
    return skip("renews_soon", remaining);
  }
  if (usage.bankedResetCredits === 0) return skip("no_credit", remaining);

  const state = deps.getState(connectionId);
  if (state?.redeemedAt && deps.now() - state.redeemedAt < MIN_BETWEEN_REDEMPTIONS_MS) {
    return skip("recently_redeemed", remaining);
  }
  if (state?.retryAt && deps.now() < state.retryAt) return skip("backoff", remaining);

  const window = windowId(spent);
  const idempotencyKey =
    state && !state.redeemedAt && state.window === window && state.idempotencyKey
      ? state.idempotencyKey
      : randomUUID();
  // Written before the call: a crash in between must not produce a second request id.
  deps.setState(connectionId, { window, idempotencyKey });

  try {
    await deps.redeem(connectionId, idempotencyKey);
  } catch (error) {
    const code = String(toRecord(error).code ?? "unknown");
    const refused = REFUSED_CODES.has(code);
    deps.setState(connectionId, {
      window,
      ...(refused ? {} : { idempotencyKey }),
      retryAt: deps.now() + (refused ? RETRY_AFTER_REFUSAL_MS : RETRY_AFTER_UNKNOWN_MS),
    });
    log.warn(
      `${connectionId.slice(0, 8)} redemption failed (${code}): ${sanitizeErrorMessage(error)}`
    );
    return { status: "failed", reason: code, remaining };
  }

  deps.setState(connectionId, { window, idempotencyKey, redeemedAt: deps.now() });
  const details = {
    trigger,
    window: spent.key,
    usedPercent: spent.used,
    naturalResetAt: spent.resetAtMs === null ? null : new Date(spent.resetAtMs).toISOString(),
  };
  log.info(
    `${connectionId.slice(0, 8)} quota spent: reset credit redeemed ${JSON.stringify(details)}`
  );
  deps.audit(connectionId, details);
  return { status: "redeemed" };
}

const inFlight = new Map<string, Promise<CodexAutoResetResult>>();

/** Check one account and redeem if it is spent. Concurrent callers share one attempt. */
export function runCodexAutoReset(
  connectionId: string,
  trigger: string,
  deps: CodexAutoResetDeps = defaultDeps
): Promise<CodexAutoResetResult> {
  const running = inFlight.get(connectionId);
  if (running) return running;

  const run = attempt(connectionId, trigger, deps)
    .catch((error): CodexAutoResetResult => {
      log.warn(`${connectionId.slice(0, 8)} check failed: ${sanitizeErrorMessage(error)}`);
      return { status: "failed", reason: "check_failed" };
    })
    .finally(() => inFlight.delete(connectionId));
  inFlight.set(connectionId, run);
  return run;
}
