import type { AgentModelOption, AgentModelRates, AgentProviderPreset, AgentProviderSummary } from "@/lib/agent/provider-types";

export type AgentAdminSettingsResponse = { providers: AgentProviderSummary[]; activeId: string | null; serverProvider: string | null; assistantEnabled: boolean; error?: string };
export type AgentTestResponse = { model: string; seconds: number; error?: string };
export type AgentEnabledResponse = { assistantEnabled: boolean; error?: string };
export type AgentAdminModelsResponse = { models: AgentModelOption[]; error?: string };
/** `savedBaseUrl` is the address the saved token belongs to; empty when none is saved. */
export type AgentAdminForm = { id?: string; name: string; preset: AgentProviderPreset; baseUrl: string; apiKey: string; model: string; rates: Record<string, AgentModelRates>; savedBaseUrl: string };
