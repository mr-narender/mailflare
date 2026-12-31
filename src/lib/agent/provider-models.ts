import type { AgentModelOption, AgentModelRates, AgentProviderPreset } from "./provider-types";
import { getSavedAgentProviderConfig, resolveAgentBaseUrl } from "./provider";
import { agentFetch } from "./endpoint-guard";

function perMillion(value: unknown): number | null {
	const price = typeof value === "string" ? Number(value) : value;
	if (typeof price !== "number" || !Number.isFinite(price) || price < 0) return null;
	return Number((price * 1_000_000).toPrecision(10));
}

// OpenRouter publishes pricing.prompt / pricing.completion as USD per token (strings). Other providers omit pricing.
function openRouterRates(pricing: unknown): AgentModelRates | undefined {
	if (!pricing || typeof pricing !== "object") return undefined;
	const input = perMillion((pricing as { prompt?: unknown }).prompt);
	const output = perMillion((pricing as { completion?: unknown }).completion);
	return input === null || output === null ? undefined : { input, output };
}

export async function listCompatibleAgentModels(env: CloudflareEnv, input: { id?: string; preset: AgentProviderPreset; baseUrl: string; apiKey?: string }): Promise<{ models: AgentModelOption[] }> {
	const baseUrl = resolveAgentBaseUrl(input.preset, input.baseUrl);
	const custom = input.preset === "custom";
	const saved = !input.apiKey?.trim() && input.id ? await getSavedAgentProviderConfig(env, input.id) : null;
	const key = input.apiKey?.trim() || (saved?.baseUrl === baseUrl ? saved.apiKey : "");
	if (!key && !custom) throw new Error("Enter an API token to load models");
	// Anthropic's model list is its native API: it needs a version header and pages at 20 by default.
	const anthropic = new URL(baseUrl).hostname === "api.anthropic.com";
	const headers: Record<string, string> = { Accept: "application/json" };
	if (key) headers.Authorization = `Bearer ${key}`;
	if (anthropic) headers["anthropic-version"] = "2023-06-01";
	const response = await agentFetch(env, baseUrl, custom, `${baseUrl}/models${anthropic ? "?limit=1000" : ""}`, { headers, signal: AbortSignal.timeout(10_000) });
	if (!response.ok) throw new Error(`Model list request failed (${response.status})`);
	const json = await response.json() as { data?: { id?: unknown; name?: unknown; display_name?: unknown; pricing?: unknown }[] };
	const models = (json.data ?? []).filter((item) => typeof item.id === "string" && item.id.length <= 200).map((item) => ({ id: item.id as string, name: typeof item.name === "string" ? item.name : typeof item.display_name === "string" ? item.display_name : item.id as string, rates: input.preset === "openrouter" ? openRouterRates(item.pricing) : undefined })).slice(0, 2_000).sort((a, b) => a.name.localeCompare(b.name));
	if (!models.length) throw new Error("Provider returned no models");
	return { models };
}
