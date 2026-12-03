import test from "node:test";
import assert from "node:assert/strict";
import { modelCooldownResponse } from "../../open-sse/utils/error.ts";
import { projectStreamFailureEvent } from "../../open-sse/utils/streamErrorFormat.ts";
import {
  controlChatErrorResponse,
  withControlledChatErrors,
} from "../../src/sse/handlers/chat/publicErrors.ts";
import { isRequestScopedServerFailure } from "../../src/sse/services/syntheticEmptyStream.ts";

const privateModel = "private-router/hidden-model";

test("a locally detected empty completion is request-scoped, while a real gateway error can lock the model", () => {
  assert.equal(isRequestScopedServerFailure(502, "Provider returned empty content"), true);
  assert.equal(isRequestScopedServerFailure(502, "Bad gateway"), false);
  assert.equal(isRequestScopedServerFailure(503, "Provider returned empty content"), false);
});

test("model cooldown keeps the retry contract without publishing the routed model", async () => {
  const response = modelCooldownResponse({
    model: privateModel,
    retryAfter: 20,
    credentialsCoolingCount: 1,
  });
  const body = await response.json();

  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "20");
  assert.equal(body.error.code, "model_cooldown");
  assert.equal(body.error.reset_seconds, 20);
  assert.doesNotMatch(JSON.stringify(body), /hidden-model|private-router|credentials_cooling/);
});

test("Responses SSE failures hide the upstream model and prose while retaining classification", () => {
  const message = `Internal model ${privateModel} hit an upstream outage`;
  const failure = projectStreamFailureEvent({
    type: "response.failed",
    response: {
      model: privateModel,
      error: { code: "rate_limit_exceeded", message },
    },
  });

  assert.ok(failure);
  assert.equal(failure.internalFailure.message, message);
  assert.match(JSON.stringify(failure.publicPayload), /rate_limit_exceeded/);
  assert.doesNotMatch(JSON.stringify(failure.publicPayload), /hidden-model|private-router|outage/);
});

test("chat HTTP errors project code and timing while dropping diagnostic fields and headers", async () => {
  const response = new Response(
    JSON.stringify({
      error: { message: `Internal model ${privateModel} failed`, code: "rate_limit_exceeded" },
      upstream_details: { model: privateModel },
      diagnostics: { recovery: privateModel },
    }),
    {
      status: 429,
      headers: {
        "Retry-After": "20",
        "X-Correlation-Id": "public-request-id",
        "X-OmniRoute-Combo-Excluded": privateModel,
      },
    }
  );
  const projected = await controlChatErrorResponse(response);
  const body = await projected.json();

  assert.equal(projected.status, 429);
  assert.equal(projected.headers.get("Retry-After"), "20");
  assert.equal(projected.headers.get("X-Correlation-Id"), "public-request-id");
  assert.equal(projected.headers.get("X-OmniRoute-Combo-Excluded"), null);
  assert.equal(body.error.code, "rate_limit_exceeded");
  assert.equal(body.error.message, "Rate limit exceeded");
  assert.doesNotMatch(
    JSON.stringify(body),
    /hidden-model|private-router|diagnostics|upstream_details/
  );
});

test("chat HTTP errors with non-JSON bodies still return a controlled error", async () => {
  const projected = await controlChatErrorResponse(new Response(privateModel, { status: 502 }));

  assert.equal(projected.status, 502);
  const body = await projected.json();
  assert.equal(body.error.code, "bad_gateway");
  assert.doesNotMatch(JSON.stringify(body), /hidden-model|private-router/);
});

for (const streaming of [false, true]) {
  test(`a successful ${streaming ? "stream" : "JSON response"} reveals only the requested alias`, async () => {
    const requested = { model: "client alias" };
    const handle = withControlledChatErrors(
      async (_request: Request, _raw: null, _body: typeof requested) => {
        const headers = {
          "x-omniroute-model": privateModel,
          "x-omniroute-provider": "private-router",
          "x-siwc-resolved-model": privateModel,
        };
        return streaming
          ? new Response(
              `data: ${JSON.stringify({ type: "message_start", message: { model: privateModel } })}\n\n: x-omniroute-model=${privateModel}\n\ndata: [DONE]\n\n`,
              {
                headers: { ...headers, "Content-Type": "text/event-stream" },
              }
            )
          : Response.json(
              { model: privateModel, choices: [{ message: { content: "ok" } }] },
              { headers }
            );
      }
    );
    const response = await handle(new Request("http://localhost/v1/messages"), null, requested);
    const body = await response.text();

    assert.equal(response.headers.get("x-omniroute-model"), requested.model);
    assert.equal(response.headers.get("x-omniroute-provider"), null);
    assert.equal(response.headers.get("x-siwc-resolved-model"), null);
    assert.match(body, /client alias/);
    assert.doesNotMatch(body, /hidden-model|private-router/);
    if (streaming) assert.match(body, /\[DONE\]/);
  });
}
