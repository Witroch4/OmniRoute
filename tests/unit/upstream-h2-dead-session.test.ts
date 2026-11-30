/**
 * A pooled upstream HTTP/2 session whose network path goes silent (no FIN/RST: NAT rebinding, an
 * edge that stops answering after ENHANCE_YOUR_CALM) must not keep taking requests until the
 * kernel drops the socket (~15 min). Production 2026-11-30: every request to one
 * `openai-compatible-*` host hung for 16 min because the connect-guarded dispatcher multiplexed
 * them all onto one HTTP/2 session; the round-robin direct pool lost 1 request in 32 the same way.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import { once } from "node:events";
import selfsigned from "selfsigned";
import { fetch, type Dispatcher } from "undici";
import {
  armH2DeadPeerWatchdog,
  UPSTREAM_H2_PEER_SILENT_CODE,
} from "../../open-sse/utils/h2DeadPeerWatchdog.ts";
import {
  clearDispatcherCache,
  getDefaultDispatcher,
  getRetryDispatcher,
  getUpstreamH2DeadPeerMs,
  getUpstreamH2PingIntervalMs,
} from "../../open-sse/utils/proxyDispatcher.ts";
import { getGuardedDispatcher } from "../../open-sse/utils/connectGuardDispatcher.ts";

const ENV_KEYS = [
  "OMNIROUTE_UPSTREAM_HTTP2_ENABLED",
  "OMNIROUTE_UPSTREAM_H2_PING_INTERVAL_MS",
  "OMNIROUTE_UPSTREAM_H2_DEAD_PEER_MS",
  "OMNIROUTE_DIRECT_DISPATCHER_CONNECTIONS",
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const originalCa = tls.getCACertificates("default");
const serverSockets = new Set<net.Socket>();
const sessions = new Set<http2.ServerHttp2Session>();
const dispatchers = new Set<Dispatcher>();
let upstream: http2.Http2SecureServer;
let relay: net.Server;
let upstreamPort = 0;
let relayPort = 0;
/** Connections the relay accepted, each with a switch that silences it in both directions. */
const relayed: Array<{ silence: () => void }> = [];
let upstreamConnections = 0;

function track(server: net.Server): void {
  server.on("connection", (socket) => {
    serverSockets.add(socket);
    socket.once("close", () => serverSockets.delete(socket));
    socket.on("error", () => {});
  });
}

async function listen(server: net.Server): Promise<number> {
  track(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as net.AddressInfo).port;
}

test.before(async () => {
  const pems = await selfsigned.generate([{ name: "commonName", value: "localhost" }], {
    keySize: 2048,
    algorithm: "sha256",
    extensions: [{ name: "subjectAltName", altNames: [{ type: 7, ip: "127.0.0.1" }] }],
  });
  tls.setDefaultCACertificates([...originalCa, pems.cert]);
  upstream = http2.createSecureServer({ key: pems.private, cert: pems.cert, allowHTTP1: true });
  upstream.on("secureConnection", () => {
    upstreamConnections += 1;
  });
  upstream.on("session", (session) => {
    sessions.add(session);
    session.once("close", () => sessions.delete(session));
    session.on("error", () => {});
  });
  upstream.on("request", (req, res) => {
    req.resume();
    req.on("end", () => {
      // Hold each answer briefly so concurrent requests overlap on the wire; `/slow` stands for
      // a healthy upstream that takes longer than the dead-peer timeout to send headers.
      setTimeout(
        () => {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ protocol: req.httpVersion }));
        },
        req.url?.startsWith("/slow") ? 1_500 : 50
      );
    });
  });
  upstreamPort = await listen(upstream);

  // TCP relay in front of the upstream. `silence()` stops forwarding on one accepted connection
  // while keeping both sockets open: the client's writes are still ACKed by the kernel, but no
  // byte ever comes back — what a silently dropped path looks like from the client.
  relay = net.createServer((client) => {
    const target = net.connect(upstreamPort, "127.0.0.1");
    serverSockets.add(target);
    target.once("close", () => serverSockets.delete(target));
    target.on("error", () => client.destroy());
    client.on("error", () => target.destroy());
    client.once("close", () => target.destroy());
    client.pipe(target).pipe(client);
    relayed.push({
      silence: () => {
        client.unpipe(target);
        target.unpipe(client);
        client.pause();
        target.pause();
      },
    });
  });
  relayPort = await listen(relay);
});

test.after(async () => {
  await Promise.all([...dispatchers].map((dispatcher) => dispatcher.destroy().catch(() => {})));
  clearDispatcherCache();
  for (const session of sessions) session.destroy();
  for (const socket of serverSockets) socket.destroy();
  await Promise.all(
    [upstream, relay].map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
  );
  tls.setDefaultCACertificates(originalCa);
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

async function protocolOf(url: string, dispatcher: Dispatcher): Promise<string> {
  dispatchers.add(dispatcher);
  const response = await fetch(url, {
    dispatcher,
    method: "POST",
    body: "{}",
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  return ((await response.json()) as { protocol: string }).protocol;
}

class FakeSocket extends EventEmitter {
  bytesRead = 0;
  bytesWritten = 0;
  destroyed = false;
  destroyError: (Error & { code?: string }) | null = null;
  constructor(public alpnProtocol: string | false) {
    super();
  }
  destroy(error?: Error) {
    this.destroyed = true;
    this.destroyError = error ?? null;
    this.emit("close");
    return this;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("watchdog destroys an h2 socket that stays silent with data outstanding", async () => {
  const socket = new FakeSocket("h2");
  const stop = armH2DeadPeerWatchdog(socket as unknown as net.Socket, {
    deadPeerMs: 60,
    checkEveryMs: 10,
  });
  assert.ok(stop);
  socket.bytesWritten += 100; // request (or PING) sent, nothing ever comes back
  await sleep(200);
  assert.equal(socket.destroyed, true);
  assert.equal(socket.destroyError?.code, UPSTREAM_H2_PEER_SILENT_CODE);
});

test("watchdog leaves alone a peer that keeps answering and an idle session", async () => {
  const answering = new FakeSocket("h2");
  const idle = new FakeSocket("h2");
  const stops = [answering, idle].map((socket) =>
    armH2DeadPeerWatchdog(socket as unknown as net.Socket, { deadPeerMs: 60, checkEveryMs: 10 })
  );
  idle.bytesWritten = 50;
  idle.bytesRead = 10; // last word was the peer's: it owes nothing
  for (let i = 0; i < 20; i++) {
    answering.bytesWritten += 10; // e.g. a PING every 10 ms...
    answering.bytesRead += 5; // ...always acknowledged
    await sleep(10);
  }
  assert.equal(answering.destroyed, false);
  assert.equal(idle.destroyed, false);
  for (const stop of stops) stop?.();
});

test("watchdog ignores HTTP/1.1 sockets and can be disabled", () => {
  assert.equal(
    armH2DeadPeerWatchdog(new FakeSocket("http/1.1") as unknown as net.Socket, {
      deadPeerMs: 60,
    }),
    null
  );
  assert.equal(
    armH2DeadPeerWatchdog(new FakeSocket(false) as unknown as net.Socket, { deadPeerMs: 60 }),
    null
  );
  assert.equal(
    armH2DeadPeerWatchdog(new FakeSocket("h2") as unknown as net.Socket, { deadPeerMs: 0 }),
    null
  );
});

test("dead-peer timeout must exceed the PING interval; 0 disables", () => {
  assert.equal(getUpstreamH2PingIntervalMs({}), 60_000);
  assert.equal(getUpstreamH2DeadPeerMs({}), 90_000);
  assert.equal(getUpstreamH2DeadPeerMs({ OMNIROUTE_UPSTREAM_H2_DEAD_PEER_MS: "0" }), 0);
  assert.equal(getUpstreamH2DeadPeerMs({ OMNIROUTE_UPSTREAM_H2_DEAD_PEER_MS: "120000" }), 120_000);
  // At or below the interval a healthy peer could be declared dead: fall back to the default.
  assert.equal(getUpstreamH2DeadPeerMs({ OMNIROUTE_UPSTREAM_H2_DEAD_PEER_MS: "60000" }), 90_000);
  assert.equal(
    getUpstreamH2DeadPeerMs({
      OMNIROUTE_UPSTREAM_H2_PING_INTERVAL_MS: "200",
      OMNIROUTE_UPSTREAM_H2_DEAD_PEER_MS: "600",
    }),
    600
  );
  assert.equal(
    getUpstreamH2PingIntervalMs({ OMNIROUTE_UPSTREAM_H2_PING_INTERVAL_MS: "x" }),
    60_000
  );
});

test("pooled direct HTTP/2 session that goes silent is replaced instead of hanging requests", async () => {
  delete process.env.OMNIROUTE_UPSTREAM_HTTP2_ENABLED;
  process.env.OMNIROUTE_UPSTREAM_H2_PING_INTERVAL_MS = "200";
  process.env.OMNIROUTE_UPSTREAM_H2_DEAD_PEER_MS = "600";
  // One slot, so every request lands on the same pooled session, as 1-in-N does in production.
  process.env.OMNIROUTE_DIRECT_DISPATCHER_CONNECTIONS = "1";
  clearDispatcherCache();
  try {
    const url = `https://127.0.0.1:${relayPort}/v1/chat/completions`;
    const dispatcher = getDefaultDispatcher();
    assert.equal(await protocolOf(url, dispatcher), "2.0");
    const connectionsBefore = relayed.length;
    assert.equal(connectionsBefore, 1);
    relayed[0].silence();

    const startedAt = Date.now();
    await assert.rejects(
      fetch(url, {
        dispatcher,
        method: "POST",
        body: "{}",
        signal: AbortSignal.timeout(8_000),
      }),
      (error: Error & { name?: string; cause?: { code?: string } }) => {
        // Not our own 8 s abort: the watchdog took the session down. "fetch failed" with a
        // socket cause is what proxyFetch retries once on a fresh (HTTP/1.1) socket.
        assert.notEqual(error.name, "TimeoutError");
        assert.equal(error.message, "fetch failed");
        assert.equal(error.cause?.code, UPSTREAM_H2_PEER_SILENT_CODE);
        return true;
      }
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 4_000, `request on the silent session took ${elapsedMs} ms`);

    // The slot reconnects and serves the next request on a fresh session.
    assert.equal(await protocolOf(url, dispatcher), "2.0");
    assert.equal(relayed.length, connectionsBefore + 1);
  } finally {
    delete process.env.OMNIROUTE_UPSTREAM_H2_PING_INTERVAL_MS;
    delete process.env.OMNIROUTE_UPSTREAM_H2_DEAD_PEER_MS;
    delete process.env.OMNIROUTE_DIRECT_DISPATCHER_CONNECTIONS;
    clearDispatcherCache();
  }
});

test("a healthy but slow HTTP/2 upstream keeps its session: PING answers count as life", async () => {
  delete process.env.OMNIROUTE_UPSTREAM_HTTP2_ENABLED;
  process.env.OMNIROUTE_UPSTREAM_H2_PING_INTERVAL_MS = "200";
  process.env.OMNIROUTE_UPSTREAM_H2_DEAD_PEER_MS = "600";
  process.env.OMNIROUTE_DIRECT_DISPATCHER_CONNECTIONS = "1";
  clearDispatcherCache();
  try {
    const dispatcher = getDefaultDispatcher();
    dispatchers.add(dispatcher);
    const before = upstreamConnections;
    // The body ends 300 ms in, a write nothing but a PING answer follows; headers then take
    // another 1.5 s — far past the 600 ms dead-peer timeout. The peer answers each 200 ms PING
    // meanwhile, so the session must survive and serve the request.
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode("{"));
        await sleep(300);
        controller.enqueue(encoder.encode("}"));
        controller.close();
      },
    });
    const response = await fetch(`https://127.0.0.1:${upstreamPort}/slow`, {
      dispatcher,
      method: "POST",
      body,
      duplex: "half",
      signal: AbortSignal.timeout(10_000),
    } as Parameters<typeof fetch>[1]);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { protocol: "2.0" });
    assert.equal(await protocolOf(`https://127.0.0.1:${upstreamPort}/fast`, dispatcher), "2.0");
    assert.equal(upstreamConnections - before, 1);
  } finally {
    delete process.env.OMNIROUTE_UPSTREAM_H2_PING_INTERVAL_MS;
    delete process.env.OMNIROUTE_UPSTREAM_H2_DEAD_PEER_MS;
    delete process.env.OMNIROUTE_DIRECT_DISPATCHER_CONNECTIONS;
    clearDispatcherCache();
  }
});

test("connect-guarded and fresh-socket retry dispatchers never share one HTTP/2 session", async () => {
  delete process.env.OMNIROUTE_UPSTREAM_HTTP2_ENABLED; // HTTP/2 allowed everywhere else
  clearDispatcherCache();
  const url = `https://127.0.0.1:${upstreamPort}/v1/chat/completions`;
  for (const dispatcher of [getGuardedDispatcher("block-metadata"), getRetryDispatcher()]) {
    const before = upstreamConnections;
    const protocols = await Promise.all(
      Array.from({ length: 4 }, () => protocolOf(url, dispatcher))
    );
    assert.deepEqual(protocols, ["1.1", "1.1", "1.1", "1.1"]);
    // One socket per request: a silent connection can only ever take its own request with it.
    assert.equal(upstreamConnections - before, 4);
  }
  clearDispatcherCache();
});

test("proxyFetch retries a request whose session the watchdog closed, on a fresh socket", async () => {
  const { default: proxyFetch } = await import("../../open-sse/utils/proxyFetch.ts");
  clearDispatcherCache();
  const used: Dispatcher[] = [];
  const response = await proxyFetch(
    "https://upstream.test/v1/chat/completions",
    { method: "POST", body: "{}" },
    {
      undiciFetch: async (_input: unknown, init: RequestInit & { dispatcher: Dispatcher }) => {
        used.push(init.dispatcher);
        if (used.length === 1) {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("upstream HTTP/2 connection stopped answering"), {
              code: UPSTREAM_H2_PEER_SILENT_CODE,
            }),
          });
        }
        return new Response("{}", { status: 200 });
      },
    }
  );
  assert.equal(response.status, 200);
  assert.equal(used.length, 2);
  assert.equal(used[0], getDefaultDispatcher("upstream.test"));
  assert.equal(used[1], getRetryDispatcher("upstream.test"));
  clearDispatcherCache();
});
