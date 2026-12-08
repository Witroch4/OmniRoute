/**
 * Watches the Codex accounts that opted into automatic reset-credit redemption.
 *
 * The 429 path in markAccountUnavailable reacts at once (through the trigger registered here);
 * the timer covers the rest (WebSocket traffic, a quota cutoff that stops requests before the
 * upstream refuses them). It reads each account every 5 minutes, every minute once 5% is left.
 */
import { logger } from "@omniroute/open-sse/utils/logger.ts";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error.ts";
import { getProviderConnections } from "@/lib/db/providers";
import { isCodexAutoResetEnabled, runCodexAutoReset } from "@/lib/usage/codexAutoReset";
import { setCodexAutoResetTrigger } from "@/lib/usage/codexAutoResetTrigger";

const log = logger("CodexAutoReset");

export const CODEX_AUTO_RESET_TICK_MS = 60_000;
const IDLE_INTERVAL_MS = 5 * 60_000;
const LOW_REMAINING_PERCENT = 5;

const nextCheckAt = new Map<string, number>();
let timer: ReturnType<typeof setInterval> | null = null;
let ticking = false;

export async function runCodexAutoResetTick(
  deps = {
    listConnections: async () =>
      (await getProviderConnections({ provider: "codex", isActive: true })) as Array<
        Record<string, unknown>
      >,
    check: (id: string) => runCodexAutoReset(id, "watch"),
    now: () => Date.now(),
  }
): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    for (const connection of await deps.listConnections()) {
      const id = String(connection.id ?? "");
      if (!id || !isCodexAutoResetEnabled(connection)) continue;
      // Half a tick of slack, so timer drift does not turn "every minute" into every two.
      if (deps.now() + CODEX_AUTO_RESET_TICK_MS / 2 < (nextCheckAt.get(id) ?? 0)) continue;
      const result = await deps.check(id);
      const low = result.remaining !== undefined && result.remaining <= LOW_REMAINING_PERCENT;
      nextCheckAt.set(id, deps.now() + (low ? CODEX_AUTO_RESET_TICK_MS : IDLE_INTERVAL_MS));
    }
  } catch (error) {
    log.warn(`tick failed: ${sanitizeErrorMessage(error)}`);
  } finally {
    ticking = false;
  }
}

export function startCodexAutoResetWatcher(): void {
  if (timer) return;
  setCodexAutoResetTrigger((id) => void runCodexAutoReset(id, "429"));
  timer = setInterval(() => void runCodexAutoResetTick(), CODEX_AUTO_RESET_TICK_MS);
  timer.unref?.();
}

export function stopCodexAutoResetWatcher(): void {
  if (timer) clearInterval(timer);
  timer = null;
  setCodexAutoResetTrigger(undefined);
  nextCheckAt.clear();
}
