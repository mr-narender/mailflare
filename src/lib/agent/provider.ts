import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { appSettings } from "@/db/schema";
import { canSealSecrets, isSealedSecret, openSecret, sealSecret } from "@/lib/plugins/secrets";
import { createPluginStorage } from "@/lib/plugins/storage";
import type { AgentProviderConfig, AgentProviderInput, AgentProviderPreset, AgentProviderPublicConfig, AgentProviderStore, AgentProviderSummary, StoredAgentProvider } from "./provider-types";
import { AGENT_SETTINGS_ID, PROVIDER_BASE_URLS, PROVIDER_PRESETS } from "./provider-constants";
import { assertAgentEndpoint, isOperatorAgentEndpoint } from "./endpoint-guard";
import { parseAgentModelIds } from "./model-ids";
import { parseAgentModelRates } from "./pricing";

const MAX_PROVIDERS = 20;
export const TOKEN_KEY_MESSAGE = "API tokens are only saved encrypted. Set PLUGIN_ENCRYPTION_KEY (at least 16 characters) on the server first.";

export function resolveAgentBaseUrl(preset: AgentProviderPreset, customUrl: string) {
	if (preset !== "custom") return PROVIDER_BASE_URLS[preset];
	const url = new URL(customUrl.trim());
	if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Enter an http:// or https:// address without a login or query parameters");
	return url.toString().replace(/\/+$/, "");
}

export async function getAgentEnabled(env: CloudflareEnv): Promise<boolean> {
	const [saved] = await getDb(env).select({ enabled: appSettings.agentEnabled }).from(appSettings).where(eq(appSettings.id, AGENT_SETTINGS_ID)).limit(1);
	return saved?.enabled ?? true;
}

// `$core` cannot be a plugin id, so no plugin can read this record.
const storage = (env: CloudflareEnv) => createPluginStorage(env, "$core");
/** Ties a token to its provider and address, so it can never be sent anywhere else. */
const tokenContext = (provider: { id: string; baseUrl: string }) => `agent-provider:${provider.id}:${provider.baseUrl}`;

/** The saved providers; before the first save, the single provider older versions kept in `app_settings`. */
async function readStore(env: CloudflareEnv): Promise<AgentProviderStore> {
	const record = await storage(env).get<AgentProviderStore>("agent", "providers");
	if (record) return record.data;
	const [old] = await getDb(env).select().from(appSettings).where(eq(appSettings.id, AGENT_SETTINGS_ID)).limit(1);
	if (old?.agentProvider !== "compatible") return { activeId: null, providers: [] };
	const preset = old.agentPreset || "custom";
	return { activeId: "default", providers: [{ id: "default", name: PROVIDER_PRESETS.find((item) => item.id === preset)!.label, preset, baseUrl: resolveAgentBaseUrl(preset, old.agentBaseUrl || ""), token: old.agentApiKey || "", models: parseAgentModelIds(old.agentModel || ""), rates: parseAgentModelRates(old.agentModelRates) }] };
}

// shortcut: read, change, write without a lock; only the one primary admin edits this list.
async function writeStore(env: CloudflareEnv, store: AgentProviderStore): Promise<void> {
	// A token from an older version is still readable text; it is encrypted here on the first save.
	const providers = await Promise.all(store.providers.map(async (provider) => provider.token && !isSealedSecret(provider.token) ? { ...provider, token: await sealSecret(env, provider.token, tokenContext(provider)) } : provider));
	await storage(env).put("agent", "providers", { ...store, providers } satisfies AgentProviderStore);
	await getDb(env).update(appSettings).set({ agentProvider: null, agentApiKey: null }).where(eq(appSettings.id, AGENT_SETTINGS_ID));
}

async function toConfig(env: CloudflareEnv, provider: StoredAgentProvider): Promise<AgentProviderConfig> {
	const { preset, baseUrl, models, rates, token } = provider;
	const apiKey = token && await openSecret(env, token, tokenContext(provider)).catch(() => { throw new Error(`The saved API token of "${provider.name}" cannot be read. Enter it again in Admin → Agent.`); });
	return { preset, baseUrl, apiKey, model: models[0], models, rates };
}

const activeOf = (store: AgentProviderStore) => store.providers.find((provider) => provider.id === store.activeId);

function environmentConfig(env: CloudflareEnv): AgentProviderConfig | null {
	if (!env.AI_BASE_URL || !env.AI_API_KEY) return null;
	const model = env.AI_MODEL || "gpt-4o-mini";
	return { preset: "custom", baseUrl: env.AI_BASE_URL, apiKey: env.AI_API_KEY, model, models: [model], rates: {} };
}

/** The active provider, else the one in the server's environment, else null. */
export async function getAgentProviderConfig(env: CloudflareEnv): Promise<AgentProviderConfig | null> {
	const active = activeOf(await readStore(env));
	return active ? toConfig(env, active) : environmentConfig(env);
}

export async function getSavedAgentProviderConfig(env: CloudflareEnv, id: string): Promise<AgentProviderConfig | null> {
	const provider = (await readStore(env)).providers.find((item) => item.id === id);
	return provider ? toConfig(env, provider) : null;
}

export async function getAgentProviderPublicConfig(env: CloudflareEnv): Promise<AgentProviderPublicConfig> {
	const config = activeOf(await readStore(env)) ?? environmentConfig(env);
	return config ? { configured: true, preset: config.preset, models: config.models } : { configured: false, preset: null, models: [] };
}

export async function listAgentProviders(env: CloudflareEnv) {
	const store = await readStore(env);
	const providers: AgentProviderSummary[] = store.providers.map(({ token, ...provider }) => ({ ...provider, hasToken: !!token }));
	return { providers, activeId: activeOf(store)?.id ?? null, serverProvider: environmentConfig(env)?.baseUrl ?? null };
}

/** Adds or changes a provider. The first one becomes the active one. Throws with a text for the admin. */
export async function saveAgentProvider(env: CloudflareEnv, input: AgentProviderInput): Promise<void> {
	const store = await readStore(env);
	const old = input.id ? store.providers.find((provider) => provider.id === input.id) : undefined;
	if (input.id && !old) throw new Error("This provider no longer exists");
	if (!old && store.providers.length >= MAX_PROVIDERS) throw new Error(`At most ${MAX_PROVIDERS} providers can be saved`);
	const baseUrl = resolveAgentBaseUrl(input.preset, input.baseUrl);
	if (input.preset === "custom" && !isOperatorAgentEndpoint(env, baseUrl)) await assertAgentEndpoint(baseUrl);
	const apiKey = input.apiKey?.trim();
	if (apiKey && !canSealSecrets(env)) throw new Error(TOKEN_KEY_MESSAGE);
	const id = old?.id ?? crypto.randomUUID();
	const token = apiKey ? await sealSecret(env, apiKey, tokenContext({ id, baseUrl })) : old?.baseUrl === baseUrl ? old.token : "";
	if (!token && old?.token) throw new Error("The address changed. Enter the API token for the new address.");
	if (!token && input.preset !== "custom") throw new Error("Enter an API token for this provider");
	const provider: StoredAgentProvider = { id, name: input.name, preset: input.preset, baseUrl, token, models: input.models, rates: input.rates };
	await writeStore(env, { activeId: activeOf(store)?.id ?? (store.providers.length ? null : id), providers: old ? store.providers.map((item) => item.id === id ? provider : item) : [...store.providers, provider] });
}

export async function activateAgentProvider(env: CloudflareEnv, id: string): Promise<void> {
	const store = await readStore(env);
	if (!store.providers.some((provider) => provider.id === id)) throw new Error("This provider no longer exists");
	await writeStore(env, { ...store, activeId: id });
}

export async function deleteAgentProvider(env: CloudflareEnv, id: string): Promise<void> {
	const store = await readStore(env);
	await writeStore(env, { activeId: store.activeId === id ? null : store.activeId, providers: store.providers.filter((provider) => provider.id !== id) });
}
