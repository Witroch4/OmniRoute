// The relay answers the WebSocket upgrade itself with the 426 that the internal
// "authenticate" action returns for HTTP-only keys: no 101, no prepare, no upstream
// connect. Codex CLI reads a 426 on the upgrade as "use HTTP" and switches after one
// attempt (see tests/unit/codex-ws-http-only-handshake.test.ts).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";

const { createResponsesWsProxy } = await import("../../scripts/dev/responses-ws-proxy.mjs");

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

test("responses ws proxy answers the upgrade with the 426 HTTP fallback from authenticate", async () => {
  const internalActions = [];
  let upstreamConnects = 0;
  const fallbackBody = JSON.stringify({
    error: {
      code: "responses_websocket_http_fallback",
      message: "Retry this request over HTTP/SSE Responses",
    },
  });

  const server = http.createServer(async (req, res) => {
    const body = JSON.parse((await readRequestBody(req)) || "{}");
    internalActions.push(body.action);
    if (body.action === "authenticate") {
      res.writeHead(426, { "content-type": "application/json" });
      res.end(fallbackBody);
      return;
    }
    res.writeHead(500, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const proxy = createResponsesWsProxy({
    baseUrl: `http://127.0.0.1:${port}`,
    bridgeSecret: "bridge-secret",
    wsFactory: async () => {
      upstreamConnects += 1;
      throw new Error("must not connect upstream");
    },
  });
  server.on("upgrade", async (req, socket, head) => {
    const handled = await proxy.handleUpgrade(req, socket, head);
    if (!handled && !socket.destroyed) socket.destroy();
  });

  const raw = await new Promise((resolve, reject) => {
    const client = net.connect(port, "127.0.0.1", () => {
      client.write(
        [
          "GET /api/v1/responses HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version: 13",
          "Authorization: Bearer sk-restricted",
          "",
          "",
        ].join("\r\n")
      );
    });
    let data = "";
    client.on("data", (chunk) => (data += chunk.toString("utf8")));
    client.on("end", () => resolve(data));
    client.on("close", () => resolve(data));
    client.on("error", reject);
  });

  assert.match(raw, /^HTTP\/1\.1 426 Upgrade Required\r\n/);
  assert.doesNotMatch(raw, /101 Switching Protocols/);
  assert.ok(raw.endsWith(fallbackBody), raw);
  assert.deepEqual(internalActions, ["authenticate"]);
  assert.equal(upstreamConnects, 0);

  await new Promise((resolve) => server.close(resolve));
});
