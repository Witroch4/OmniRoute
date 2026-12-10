import { hasNoRunnableEndpointAdapter } from "@/lib/providerModels/endpointAdapterAvailability";
import { isModelEndpointCapabilityGateEnabled } from "@/lib/providerModels/endpointCapabilityGateFlag";
import { getModelEndpointDecision } from "@omniroute/open-sse/services/modelEndpointPolicy";
import { isModelSelectable } from "@omniroute/open-sse/services/modelLifecycle";
import { findRetiredAntigravityModel } from "@omniroute/open-sse/config/antigravityRetiredModels.ts";

type CatalogModelPolicyInput = {
  id: string;
  supportedEndpoints?: readonly string[];
  endpointCapabilitySource?: string;
};

export function isUnifiedChatSourceModelSelectable(
  provider: string,
  model: CatalogModelPolicyInput
): boolean {
  if (!isModelSelectable(provider, model.id)) return false;
  // A model the chat pipeline refuses (antigravityRetiredModels.ts) must not be listed,
  // even when a stored synced catalog predates its retirement and the live refresh is
  // unavailable. Listing-only on purpose: stored catalogs also drive per-account dispatch.
  if (findRetiredAntigravityModel(provider, model.id)) return false;
  if (
    getModelEndpointDecision(provider, model.id, model.supportedEndpoints).reason ===
    "provider-policy"
  )
    return false;

  // #16929 (opt-in, MODEL_ENDPOINT_CAPABILITY_GATE_ENABLED): a discovered tag is a
  // capability statement, not evidence of an executable provider handler. With the
  // flag on, known-unrunnable models are not advertised in /v1/models. Legacy and
  // defaulted tags preserve the existing fallback. Flag off = tip listing.
  if (
    model.supportedEndpoints?.length &&
    isModelEndpointCapabilityGateEnabled() &&
    hasNoRunnableEndpointAdapter(provider, model)
  ) {
    return false;
  }
  return true;
}
