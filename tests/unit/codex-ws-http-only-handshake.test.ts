/**
 * Keys whose policy only the HTTP /v1/responses pipeline applies are refused at the
 * Responses WebSocket UPGRADE (relay "authenticate" action) with 426
 * `responses_websocket_http_fallback`, before the 101.
 *
 * Why at the upgrade: Codex CLI 0.171 switches to HTTP after one attempt (and keeps HTTP for
 * the rest of the session) on an HTTP 426 to the upgrade, but treats a refusal sent after the
 * 101 as a dropped connection and retries ~7 times with "Reconnecting... n/5" on screen first.
 * Production 2026-12-03..07: two Codex keys (a `codex/*` allowlist, and Codex budget rules)
 * spent 503 refused WebSocket attempts and up to 64 s per session before reaching HTTP.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-codex-ws-http-only-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "codex-ws-http-only-secret";
process.env.OMNIROUTE_WS_BRIDGE_SECRET = "codex-ws-http-only-bridge-secret";

const coreDb = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const budgetRulesDb = await import("../../src/lib/db/apiKeyModelBudgetRules.ts");
const route = await import("../../src/app/api/internal/codex-responses-ws/route.ts");

test.beforeEach(() => {
  apiKeysDb.resetApiKeyState();
  coreDb.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(() => {
  apiKeysDb.resetApiKeyState();
  coreDb.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

function authenticateRequest(apiKey: string, via: "header" | "query" = "header"): Request {
  return new Request("http://localhost/api/internal/codex-responses-ws", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-omniroute-ws-bridge-secret": process.env.OMNIROUTE_WS_BRIDGE_SECRET as string,
    },
    body: JSON.stringify({
      action: "authenticate",
      requestUrl:
        via === "query"
          ? `/api/v1/responses?api_key=${encodeURIComponent(apiKey)}`
          : "/api/v1/responses",
      headers: via === "header" ? { authorization: `Bearer ${apiKey}` } : {},
    }),
  });
}

async function authenticate(
  apiKey: string,
  via: "header" | "query" = "header"
): Promise<AuthResult> {
  const response = await route.POST(authenticateRequest(apiKey, via));
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as AuthResult["body"] };
}

type AuthResult = {
  status: number;
  text: string;
  body: { ok?: boolean; error?: { code?: string } };
};

function assertHttpOnly(result: AuthResult) {
  assert.equal(
    result.status,
    426,
    `expected 426 at the upgrade, got ${result.status}: ${result.text}`
  );
  assert.equal(result.body.error?.code, "responses_websocket_http_fallback");
  // Public text: no model, provider or route name.
  assert.doesNotMatch(result.text, /gpt|codex\/|sol|terra|luna|astra|claude|siwc/i);
}

const CODEX_BUDGET_RULES = [
  {
    sourceProvider: "codex",
    sourceFamily: "gpt-*-astra*",
    weeklyLimitUsd: 30,
    targetProvider: "codex",
    targetFamily: "gpt-*-sol*",
  },
];

test("unrestricted key keeps the WebSocket transport (authenticate stays 200)", async () => {
  const key = await apiKeysDb.createApiKey("Plain Codex Key", "machine-ws-plain");
  const result = await authenticate(key.key);
  assert.equal(result.status, 200, result.text);
  assert.equal(result.body.ok, true);
  assert.equal(
    route.getResponsesWsHttpOnlyReason(await apiKeysDb.getApiKeyMetadata(key.key)),
    null
  );
});

test("a codex/* allowlist key is sent to HTTP at the upgrade (header and query credential)", async () => {
  const key = await apiKeysDb.createApiKey("Allowlist Codex Key", "machine-ws-allow");
  await apiKeysDb.updateApiKeyPermissions(key.id, { allowedModels: ["codex/*", "cx/*"] });
  assertHttpOnly(await authenticate(key.key, "header"));
  assertHttpOnly(await authenticate(key.key, "query"));
});

test("Codex budget rules alone send the key to HTTP at the upgrade", async () => {
  const key = await apiKeysDb.createApiKey("Budget Codex Key", "machine-ws-budget");
  budgetRulesDb.replaceModelBudgetRules(key.id, CODEX_BUDGET_RULES);
  assertHttpOnly(await authenticate(key.key));
  assert.equal(
    route.getResponsesWsHttpOnlyReason(await apiKeysDb.getApiKeyMetadata(key.key)),
    "codex_budget_rules"
  );
});

test("budget rules on another provider family do not close the WebSocket transport", async () => {
  const key = await apiKeysDb.createApiKey("Claude Budget Key", "machine-ws-claude-budget");
  budgetRulesDb.replaceModelBudgetRules(key.id, [
    {
      sourceProvider: "claude",
      sourceFamily: "claude-opus-*",
      weeklyLimitUsd: 80,
      targetProvider: "claude",
      targetFamily: "claude-sonnet-*",
    },
  ]);
  const result = await authenticate(key.key);
  assert.equal(result.status, 200, result.text);
});

test("a disabled Codex budget rule does not close the WebSocket transport", async () => {
  const key = await apiKeysDb.createApiKey("Disabled Budget Key", "machine-ws-disabled");
  budgetRulesDb.replaceModelBudgetRules(key.id, [{ ...CODEX_BUDGET_RULES[0], enabled: false }]);
  const result = await authenticate(key.key);
  assert.equal(result.status, 200, result.text);
});

test("other model policies are HTTP-only too: blocked list, forced model, quotas", () => {
  const base = { id: "k", name: "k" };
  const reason = route.getResponsesWsHttpOnlyReason;
  assert.equal(reason({ ...base, blockedModels: ["codex/gpt-6.2-astra"] }), "model_policy");
  assert.equal(reason({ ...base, modelAccessMode: "restricted" }), "model_policy");
  assert.equal(reason({ ...base, disableNonPublicModels: true }), "model_policy");
  assert.equal(reason({ ...base, forcedModel: "codex/gpt-6-luna" }), "model_policy");
  assert.equal(reason({ ...base, forcedModel: "   " }), null);
  // Every new key carries `combo/*`; combo access is enforced the same way on both transports.
  assert.equal(reason({ ...base, allowedCombos: ["combo/*"] }), null);
  assert.equal(reason({ ...base, allowedQuotas: ["qtSd/g"] }), "model_policy");
  assert.equal(reason({ ...base, scopes: ["lease:exclusive"] }), "managed_lease");
  assert.equal(reason(null), null);
});

test("an unknown key keeps today's handshake (no HTTP-only decision without metadata)", async () => {
  const result = await authenticate("sk-not-a-real-key");
  assert.notEqual(result.status, 426, result.text);
  assert.notEqual(result.body.error?.code, "responses_websocket_http_fallback");
});
