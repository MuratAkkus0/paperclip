/**
 * One answer to "may an agent on this runtime use this model?", shared by every governed model decision:
 * agent_set_model, experiment_start and worker_hire. A runtime is a native adapter or one provider inside the
 * Paperclip Runner adapter (governanceModelRuntime). The rules, in a fixed order so the reason is deterministic:
 *
 * 1. Owner catalog: policy.experiments.allowedModels lists the model for the runtime.
 * 2. Native model list: the runtime's native adapter offers the model. An empty list is a refusal, not a guess.
 * 3. Runner profile: the native provider profile accepts the resulting configuration.
 * 4. AI connection: a connection pool ignores the configured model, so it is refused; any other binding must be
 *    compatible with the model (the native isAiConnectionCompatible rule). Native execution still resolves and
 *    checks the credential on every run.
 *
 * Pure apart from the model list read, which callers do before their transaction (prepare) whenever they can.
 * Switching an agent's provider or adapter is never a model decision: governance hires a worker on the other
 * runtime instead.
 */
import {
  aiRuntimeConnectionBindingSchema, governanceCatalogAllowsModel, isAiConnectionCompatible,
  type GovernanceModelRuntime, type GovernancePolicy,
} from "@paperclipai/shared";
import { listAdapterModels } from "../../adapters/registry.js";
import { PaperclipRunnerProviderProfileError, resolvePaperclipRunnerProviderProfile } from "../native-runtime/provider-profile.js";
import type { KindPrepared } from "./prepared.js";

export type ModelRefusal =
  | { reason: "catalog" | "list_unavailable" | "not_offered" | "connection_pool" | "connection"; message: string }
  | { reason: "profile"; message: string; code: string };

/** The runtime's native model list: the prepared read when there is one, else read now. A failed read is empty. */
export async function runtimeOfferedModels(runtime: GovernanceModelRuntime, prepared: KindPrepared | undefined) {
  let models: ReadonlyArray<{ id: string }>;
  if (prepared) models = prepared.adapterModels.get(runtime.modelAdapterType) ?? [];
  else {
    try {
      models = await listAdapterModels(runtime.modelAdapterType);
    } catch {
      models = [];
    }
  }
  // The Legacy default marker is not an explicit native ACP model id (native models route).
  return models.filter(model => !(runtime.adapterType === "paperclip_runner" && runtime.modelAdapterType === "grok_local" && model.id === "grok-build"));
}

/**
 * Why this model is refused for this runtime, or null. `adapterConfig` is the configuration the agent would run
 * with (the model already set); `aiConnection` is its runtimeConfig.aiConnection, or nothing when it has none.
 */
export async function modelRefusal(input: {
  companyId: string; runtime: GovernanceModelRuntime; model: string; catalog: NonNullable<GovernancePolicy["experiments"]>;
  adapterConfig: Record<string, unknown>; aiConnection?: unknown; prepared: KindPrepared | undefined;
  /** The native list was checked just before in the same transaction (resolveTarget before apply): do not read it again under the lock. */
  listVerified?: boolean;
}): Promise<ModelRefusal | null> {
  const { runtime, model } = input;
  if (!governanceCatalogAllowsModel(input.catalog.allowedModels, runtime, model))
    return { reason: "catalog", message: "The model is not in the owner's catalog for this runtime." };
  if (!input.listVerified) {
    const offered = await runtimeOfferedModels(runtime, input.prepared);
    if (!offered.length)
      return { reason: "list_unavailable", message: "The native adapter model list is empty, so the model cannot be verified." };
    if (!offered.some(item => item.id === model))
      return { reason: "not_offered", message: "The native adapter does not offer this model." };
  }
  if (runtime.adapterType === "paperclip_runner") {
    try {
      resolvePaperclipRunnerProviderProfile({ ...input.adapterConfig, model }, { companyId: input.companyId });
    } catch (error) {
      if (error instanceof PaperclipRunnerProviderProfileError) return { reason: "profile", message: error.message, code: error.code };
      throw error;
    }
  }
  const binding = aiRuntimeConnectionBindingSchema.safeParse(input.aiConnection).data;
  if (binding?.mode === "router")
    return { reason: "connection_pool", message: "This agent routes through an AI connection pool, which ignores the configured model." };
  if (binding && !isAiConnectionCompatible(binding, runtime.adapterType, model, runtime.provider ?? undefined, runtime.acpxAgent ?? undefined))
    return { reason: "connection", message: "The agent's AI connection is not compatible with this model." };
  return null;
}
