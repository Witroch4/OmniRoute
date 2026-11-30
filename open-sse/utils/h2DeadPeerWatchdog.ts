import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { buildConnector } from "undici";

/** `code` of the error a silent HTTP/2 peer's socket is destroyed with. */
export const UPSTREAM_H2_PEER_SILENT_CODE = "UPSTREAM_H2_PEER_SILENT";

export type H2DeadPeerWatchdogOptions = {
  /** Silence (with data outstanding) after which the socket is destroyed. <= 0 disables. */
  deadPeerMs: number;
  /** Sampling period; defaults to a quarter of `deadPeerMs`, clamped to 250 ms..5 s. */
  checkEveryMs?: number;
  /** Clock seam for tests. */
  now?: () => number;
};

function defaultCheckEveryMs(deadPeerMs: number): number {
  return Math.max(250, Math.min(5_000, Math.floor(deadPeerMs / 4)));
}

/**
 * Destroy a pooled HTTP/2 socket whose peer went silent.
 *
 * undici PINGs every HTTP/2 session (`h2Options.pingInterval`) but never times out a PING that
 * is not answered, and Node's http2 has no ping timeout either. A session whose network path was
 * dropped without a FIN/RST (NAT or CGNAT rebinding, an edge that stops answering after
 * `ENHANCE_YOUR_CALM`, ...) therefore stays "connected" until the kernel gives up retransmitting
 * — about 15 minutes with the default `tcp_retries2=15` — and every request the pool hands it in
 * the meantime hangs until the caller's own deadline.
 *
 * Liveness signal: a healthy HTTP/2 peer answers each PING, so it cannot stay completely silent
 * for longer than one ping interval while we have bytes outstanding. When something was written
 * after the last byte was read and nothing has been read for `deadPeerMs` (callers keep it above
 * the ping interval), the socket is destroyed. undici then fails the streams on it with this
 * error and the pool reconnects on the next request.
 *
 * Only sockets that negotiated `h2` are watched: HTTP/1.1 has no PING, so a slow response would
 * look exactly like a dead peer there. Returns a function that stops the watchdog, or `null`
 * when nothing was armed.
 */
export function armH2DeadPeerWatchdog(
  socket: Socket,
  { deadPeerMs, checkEveryMs, now = Date.now }: H2DeadPeerWatchdogOptions
): (() => void) | null {
  if ((socket as TLSSocket).alpnProtocol !== "h2") return null;
  if (!Number.isFinite(deadPeerMs) || deadPeerMs <= 0) return null;

  let lastRead = socket.bytesRead;
  let writtenAtLastRead = socket.bytesWritten;
  let silentSince: number | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
    socket.off("close", stop);
  };

  const check = () => {
    if (socket.destroyed) {
      stop();
      return;
    }
    const read = socket.bytesRead;
    const written = socket.bytesWritten;
    if (read !== lastRead) {
      lastRead = read;
      writtenAtLastRead = written;
      silentSince = null;
      return;
    }
    // Nothing was sent since the peer last spoke, so it owes us nothing yet.
    if (written === writtenAtLastRead) return;
    silentSince ??= now();
    if (now() - silentSince < deadPeerMs) return;
    stop();
    socket.destroy(
      Object.assign(
        new Error(
          `upstream HTTP/2 connection stopped answering: nothing received for ${deadPeerMs}ms with data outstanding`
        ),
        { code: UPSTREAM_H2_PEER_SILENT_CODE }
      )
    );
  };

  timer = setInterval(
    check,
    checkEveryMs && checkEveryMs > 0 ? checkEveryMs : defaultCheckEveryMs(deadPeerMs)
  );
  timer.unref?.();
  socket.once("close", stop);
  return stop;
}

/**
 * undici connector (the `connect` option of an Agent/Pool/Client) that arms
 * {@link armH2DeadPeerWatchdog} on every socket it opens.
 *
 * `connectOptions` takes what the pool would otherwise have passed to undici's own connector —
 * including `allowH2` and `timeout` (the connect timeout): a function-valued `connect` bypasses
 * the pool's merge of those options, so the caller must carry them here.
 */
export function createH2DeadPeerConnector(
  connectOptions: buildConnector.BuildOptions,
  watchdog: H2DeadPeerWatchdogOptions
): buildConnector.connector {
  const connector = buildConnector(connectOptions);
  return (options, callback) =>
    connector(options, (...args) => {
      const [error, socket] = args;
      if (!error && socket) armH2DeadPeerWatchdog(socket, watchdog);
      callback(...args);
    });
}
