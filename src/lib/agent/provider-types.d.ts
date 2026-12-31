export type AgentProviderPreset = "openai" | "anthropic" | "openrouter" | "groq" | "custom";
export type AgentModelRates = { input: number | null; output: number | null };

export type AgentProviderConfig = {
	preset: AgentProviderPreset;
	baseUrl: string;
	apiKey: string;
	model: string;
	models: string[];
	rates: Record<string, AgentModelRates>;
};

/** A provider as it is stored; `token` is ciphertext, or empty when the provider needs none. */
export type StoredAgentProvider = {
	id: string;
	name: string;
	preset: AgentProviderPreset;
	baseUrl: string;
	token: string;
	models: string[];
	rates: Record<string, AgentModelRates>;
};

export type AgentProviderStore = { activeId: string | null; providers: StoredAgentProvider[] };

/** What the admin's browser gets: never the token. */
export type AgentProviderSummary = Omit<StoredAgentProvider, "token"> & { hasToken: boolean };

export type AgentProviderInput = Omit<StoredAgentProvider, "id" | "token"> & { id?: string; apiKey?: string };

export type AgentProviderPublicConfig = { configured: boolean; preset: AgentProviderPreset | null; models: string[] };

// rates are USD per 1M tokens, present only when the provider's own model catalog publishes pricing.
export type AgentModelOption = { id: string; name: string; rates?: AgentModelRates };
