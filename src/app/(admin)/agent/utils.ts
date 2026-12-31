import { authFetch } from "@/lib/auth/client";
import { PROVIDER_BASE_URLS } from "@/lib/agent/provider-constants";
import type { AgentProviderPreset, AgentProviderSummary } from "@/lib/agent/provider-types";
import type { AgentAdminForm, AgentAdminModelsResponse, AgentAdminSettingsResponse, AgentEnabledResponse, AgentTestResponse } from "./types";
import { parseAgentModelIds } from "@/lib/agent/model-ids";

export function baseUrlForPreset(preset: AgentProviderPreset, current = "") {
	return preset === "custom" ? current : PROVIDER_BASE_URLS[preset];
}

export function updateAgentModelRate(form: AgentAdminForm, model: string, kind: "input" | "output", value: string): AgentAdminForm {
	const current = form.rates[model] ?? { input: null, output: null };
	return { ...form, rates: { ...form.rates, [model]: { ...current, [kind]: value === "" ? null : Number(value) } } };
}

export function formFor(provider?: AgentProviderSummary): AgentAdminForm {
	if (!provider) return { name: "", preset: "custom", baseUrl: "", apiKey: "", model: "", rates: {}, savedBaseUrl: "" };
	const { id, name, preset, baseUrl, models, rates, hasToken } = provider;
	return { id, name, preset, baseUrl, apiKey: "", model: models.join(", "), rates, savedBaseUrl: hasToken ? baseUrl : "" };
}

async function send<T extends { error?: string }>(method: "GET" | "PUT" | "POST" | "DELETE", body?: unknown): Promise<T> {
	const response = await authFetch("/api/admin/agent", body === undefined ? { method } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
	const data = await response.json() as T;
	if (!response.ok) throw new Error(data.error || "The request failed");
	return data;
}

export const loadAgentAdminSettings = () => send<AgentAdminSettingsResponse>("GET");
export const saveAgentProvider = ({ model, savedBaseUrl: _, ...form }: AgentAdminForm) => send<AgentAdminSettingsResponse>("PUT", { ...form, models: parseAgentModelIds(model) });
export const activateAgentProvider = (activeId: string) => send<AgentAdminSettingsResponse>("PUT", { activeId });
export const deleteAgentProvider = (id: string) => send<AgentAdminSettingsResponse>("DELETE", { id });
export const testAgentProvider = (id: string) => send<AgentTestResponse>("POST", { id });
export const saveAgentEnabled = (enabled: boolean) => send<AgentEnabledResponse>("PUT", { enabled });

export async function loadAgentModels(form: AgentAdminForm, signal?: AbortSignal): Promise<AgentAdminModelsResponse> {
	const response = await authFetch("/api/admin/agent/models", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form), signal });
	const data = await response.json() as AgentAdminModelsResponse;
	if (!response.ok) throw new Error(data.error || "Could not load models");
	return data;
}
