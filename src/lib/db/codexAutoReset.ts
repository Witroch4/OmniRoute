/**
 * Persisted guard state for the automatic redemption of Codex reset credits
 * (src/lib/usage/codexAutoReset.ts). Kept in key_value so a restart in the middle of a
 * redemption cannot spend a second credit.
 */
import { getDbInstance, isBuildPhase, isCloud } from "./core";

const NAMESPACE = "codexAutoReset";

export interface CodexAutoResetState {
  /** Exhausted window the current attempt belongs to, e.g. "session:497000". */
  window: string;
  /** Redeem request id, reused while it is unknown whether the credit was spent. */
  idempotencyKey?: string;
  redeemedAt?: number;
  retryAt?: number;
}

interface DbLike {
  prepare: (sql: string) => {
    get: (...params: unknown[]) => unknown;
    run: (...params: unknown[]) => unknown;
  };
}

export function getCodexAutoResetState(connectionId: string): CodexAutoResetState | null {
  if (isBuildPhase || isCloud) return null;
  const row = (getDbInstance() as unknown as DbLike)
    .prepare("SELECT value FROM key_value WHERE namespace = ? AND key = ?")
    .get(NAMESPACE, connectionId) as { value?: string } | undefined;
  if (!row?.value) return null;
  try {
    const parsed = JSON.parse(row.value) as CodexAutoResetState;
    return parsed && typeof parsed.window === "string" ? parsed : null;
  } catch {
    return null;
  }
}

export function setCodexAutoResetState(connectionId: string, state: CodexAutoResetState): void {
  if (isBuildPhase || isCloud) return;
  (getDbInstance() as unknown as DbLike)
    .prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)")
    .run(NAMESPACE, connectionId, JSON.stringify(state));
}
