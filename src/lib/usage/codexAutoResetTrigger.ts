/**
 * Import-free hook between the request path and codexAutoReset.ts. The watcher registers the
 * handler at boot; it sits on globalThis because Next may load instrumentation and the route
 * handlers as separate module instances. Without background services nothing is registered.
 */
const HANDLER = Symbol.for("omniroute.codexAutoReset.trigger");

type Handler = (connectionId: string) => void;
type Holder = { [HANDLER]?: Handler };

export function setCodexAutoResetTrigger(handler: Handler | undefined): void {
  (globalThis as Holder)[HANDLER] = handler;
}

export function requestCodexAutoReset(connectionId: string): void {
  (globalThis as Holder)[HANDLER]?.(connectionId);
}
