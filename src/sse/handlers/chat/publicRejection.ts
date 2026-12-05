/**
 * Pre-routing rejections that OmniRoute writes itself (payload validation, API-key policy,
 * usage limits, client gates) describe only the caller's own request, so their wording may
 * reach the client: "reached its weekly usage quota ... Resets in 2d", "this key is Claude
 * Code only". Without it every such refusal would read "Bad request".
 *
 * The mark is the Response's identity. A response rebuilt anywhere downstream loses it and
 * falls back to the controlled message, so a missed case fails closed. The pattern below is
 * a second guard against route names reaching the wire even from a marked response.
 */
const publicRejections = new WeakSet<Response>();

const ROUTING_DETAIL = /siwc|contingen|openai-compatible|litellm|witdev/i;
const MAX_PUBLIC_REJECTION_CHARS = 600;

export function markPublicRejection(response: Response): Response {
  publicRejections.add(response);
  return response;
}

/** The rejection's own message when it may be shown to the client, else null. */
export function readPublicRejectionMessage(response: Response, message: unknown): string | null {
  if (!publicRejections.has(response) || typeof message !== "string") return null;
  const text = message.trim();
  if (!text || text.length > MAX_PUBLIC_REJECTION_CHARS || ROUTING_DETAIL.test(text)) return null;
  return text;
}
