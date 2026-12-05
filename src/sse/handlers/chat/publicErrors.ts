import {
  buildControlledErrorBody,
  buildErrorBody,
  buildModelCooldownBody,
  parseRetryAfterHeader,
  sanitizeErrorMessage,
} from "@omniroute/open-sse/utils/error.ts";
import { resolveIncomingCorrelationId } from "@/shared/utils/correlationPreserve.ts";
import { buildOmniRouteResponseMetaHeaders } from "@/domain/omnirouteResponseMeta";
import { OMNIROUTE_RESPONSE_HEADERS } from "@/shared/constants/headers";
import {
  createModelEchoTransform,
  projectPublicChatModel,
} from "@omniroute/open-sse/services/responseModelEcho.ts";
import { projectStreamFailureEvent } from "@omniroute/open-sse/utils/streamErrorFormat.ts";
import { inheritResponsePolicies } from "./responsePolicies.ts";
import { readPublicRejectionMessage } from "./publicRejection.ts";
import * as log from "../../utils/logger";

type ErrorFields = {
  message?: unknown;
  code?: string;
  type?: string;
  reason?: string;
  retry_after?: string | number;
  reset_at?: string;
  reset_seconds?: number;
};

/** Final HTTP boundary after routing, fallback and internal diagnostics are complete. */
export async function controlChatErrorResponse(response: Response): Promise<Response> {
  if (response.status < 400) return response;

  const payload = (await response.json().catch(() => null)) as { error?: ErrorFields } | null;
  const error = payload?.error;
  const retryHeader = parseRetryAfterHeader(response.headers);
  const retryAt = retryHeader ?? error?.reset_at ?? error?.retry_after;
  const classification = {
    code: error?.code,
    type: error?.type,
    reason: error?.reason,
    retryAfter: retryAt,
  };
  // OmniRoute's own pre-routing refusals keep their wording (quota reset time, key scope);
  // anything else gets a controlled message, except numeric-only client recovery text.
  const ownMessage = readPublicRejectionMessage(response, error?.message);
  const body = ownMessage
    ? buildErrorBody(response.status, ownMessage, undefined, classification)
    : buildControlledErrorBody(response.status, classification, error?.message);
  const headers = new Headers({ "Content-Type": "application/json" });
  if (typeof body.error.retry_after === "number") {
    headers.set("Retry-After", String(body.error.retry_after));
  }
  const correlationId = resolveIncomingCorrelationId(response.headers.get("x-correlation-id"));
  if (correlationId) headers.set("X-Correlation-Id", correlationId);

  if (
    response.status === 429 &&
    body.error.code === "model_cooldown" &&
    response.headers.get("x-omniroute-local-cooldown") === "model"
  ) {
    headers.set("X-OmniRoute-Local-Cooldown", "model");
    return Response.json(
      buildModelCooldownBody({
        retryAfterSec: body.error.retry_after ?? error?.reset_seconds ?? 1,
        retryAfterAt: body.error.reset_at,
      }),
      { status: response.status, headers }
    );
  }

  return Response.json(body, { status: response.status, headers });
}

const publicModels = new WeakMap<Request, string>();

function readPublicModel(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || !("model" in body)) return undefined;
  const model = body.model;
  return typeof model === "string" && /^\P{Cc}{1,256}$/u.test(model) && model.trim()
    ? model
    : undefined;
}

export function rememberPublicChatModel(request: Request, body: unknown): void {
  const model = readPublicModel(body);
  if (model && !publicModels.has(request)) publicModels.set(request, model);
}

function publicModelHeaderValue(model: string): string {
  return buildOmniRouteResponseMetaHeaders({ model })[OMNIROUTE_RESPONSE_HEADERS.model];
}

/** Early SSE headers are committed before the routed response exists. */
export function buildPublicChatModelHeaders(originalBody: unknown): Record<string, string> {
  const model = readPublicModel(originalBody);
  return model ? { [OMNIROUTE_RESPONSE_HEADERS.model]: publicModelHeaderValue(model) } : {};
}

const PUBLIC_SUCCESS_HEADER =
  /^(?:content-type|cache-control|retry-after|vary|access-control-(?:allow-origin|allow-credentials|allow-headers|allow-methods|expose-headers)|x-(?:correlation-id|request-id|codex-turn-state|(?:codex-)?ratelimit-[a-z0-9-]+|omniroute-(?:model|cache|cache-hit|cache-latency|cache-similarity|idempotent|progress|request-id|session-id|latency-ms|ttft-ms|tokens-in|tokens-out|tokens-per-second)))$/;

async function projectChatSuccess(response: Response, model: string): Promise<Response> {
  const headers = new Headers();
  for (const [name, value] of response.headers) {
    if (PUBLIC_SUCCESS_HEADER.test(name)) headers.set(name, value);
  }
  headers.set(OMNIROUTE_RESPONSE_HEADERS.model, publicModelHeaderValue(model));
  const contentType = headers.get("content-type") || "";
  let body: BodyInit | null = response.body;
  if (response.body && contentType.includes("text/event-stream")) {
    body = response.body.pipeThrough(createModelEchoTransform(model, true));
  } else if (response.body && contentType.includes("json")) {
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== "object") {
      return Response.json(buildControlledErrorBody(502), { status: 502 });
    }
    const failure = projectStreamFailureEvent(payload);
    body = JSON.stringify(projectPublicChatModel(failure?.publicPayload ?? payload, model));
  } else if (response.body) {
    await response.body.cancel().catch(() => {});
    return Response.json(buildControlledErrorBody(502), { status: 502 });
  }
  return inheritResponsePolicies(
    response,
    new Response(body, { status: response.status, headers })
  );
}

export function withControlledChatErrors<Args extends [Request, ...unknown[]]>(
  handler: (...args: Args) => Promise<Response>
) {
  return async (...args: Args): Promise<Response> => {
    try {
      const response = await handler(...args);
      if (response.status >= 400) return await controlChatErrorResponse(response);
      const model = publicModels.get(args[0]) ?? readPublicModel(args[2]) ?? "omniroute";
      return await projectChatSuccess(response, model);
    } catch (error) {
      log.error("CHAT", "Unhandled chat request error", { error: sanitizeErrorMessage(error) });
      return Response.json(buildControlledErrorBody(500), { status: 500 });
    }
  };
}
