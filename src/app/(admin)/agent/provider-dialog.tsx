"use client";

import { useEffect, useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { parseAgentModelIds, toggleAgentModelId } from "@/lib/agent/model-ids";
import { PROVIDER_PRESETS } from "@/lib/agent/provider-constants";
import type { AgentModelOption, AgentProviderPreset } from "@/lib/agent/provider-types";
import { Alert, Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Field, Input, Select } from "@/design-system";
import type { AgentAdminForm, AgentAdminSettingsResponse } from "./types";
import { baseUrlForPreset, loadAgentModels, saveAgentProvider, updateAgentModelRate } from "./utils";

/** Adds or edits one provider. */
export function ProviderDialog({ initial, onClose, onSaved }: { initial: AgentAdminForm; onClose: () => void; onSaved: (data: AgentAdminSettingsResponse) => void }) {
	const { t } = useLanguage();
	const [form, setForm] = useState(initial);
	const [loadedModels, setLoadedModels] = useState<{ key: string; models: AgentModelOption[]; error: string | null } | null>(null);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const custom = form.preset === "custom";
	const canUseSavedToken = !!form.savedBaseUrl && form.savedBaseUrl === form.baseUrl;
	const selectedModelIds = parseAgentModelIds(form.model);
	const ready = !!form.baseUrl && (custom || !!form.apiKey.trim() || canUseSavedToken);
	// Results belong to the endpoint they were loaded for; changing it hides them until the next load.
	const modelsKey = `${form.preset}|${form.baseUrl}|${form.apiKey}`;
	const current = ready && loadedModels?.key === modelsKey ? loadedModels : null;
	const models = current?.models ?? [];

	useEffect(() => {
		if (!ready) return;
		const controller = new AbortController();
		const timer = window.setTimeout(() => {
			void loadAgentModels(form, controller.signal).then((data) => {
				setLoadedModels({ key: modelsKey, models: data.models, error: null });
				const published = Object.fromEntries(data.models.flatMap((item) => item.rates ? [[item.id, item.rates]] : []));
				if (Object.keys(published).length) setForm((now) => ({ ...now, rates: { ...now.rates, ...published } }));
			}).catch((reason) => {
				if (!controller.signal.aborted) setLoadedModels({ key: modelsKey, models: [], error: reason instanceof Error ? reason.message : t("agentAdmin.modelsFailed") });
			});
		}, 700);
		return () => { window.clearTimeout(timer); controller.abort(); };
	}, [ready, modelsKey, t]);

	async function submit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setSaving(true);
		setError(null);
		try {
			onSaved(await saveAgentProvider({ ...form, rates: Object.fromEntries(selectedModelIds.map((model) => [model, form.rates[model] ?? { input: null, output: null }])) }));
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : t("agentAdmin.saveFailed"));
			setSaving(false);
		}
	}

	return <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
		<DialogContent>
			<DialogHeader><DialogTitle>{form.id ? "Edit provider" : "Add provider"}</DialogTitle><DialogDescription>A cloud provider, or a model that runs in your own network.</DialogDescription></DialogHeader>
			<form onSubmit={submit} className="space-y-5">
				<Field label="Provider" htmlFor="agent-preset"><Select id="agent-preset" containerClassName="w-full" className="h-10 text-sm" value={form.preset} onChange={(event) => { const preset = event.target.value as AgentProviderPreset; setForm((now) => ({ ...now, preset, baseUrl: baseUrlForPreset(preset), apiKey: "", model: "" })); }}>{PROVIDER_PRESETS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</Select></Field>
				<Field label="Name" htmlFor="agent-name"><Input id="agent-name" value={form.name} maxLength={80} required placeholder="For example: Local model" onChange={(event) => setForm((now) => ({ ...now, name: event.target.value }))} /></Field>
				{custom && <Field label="Address" htmlFor="agent-url" hint="The address of an OpenAI-compatible API, usually ending in /v1. http:// works only inside your own network."><Input id="agent-url" type="url" value={form.baseUrl} required placeholder="http://192.168.1.20:8080/v1" onChange={(event) => setForm((now) => ({ ...now, baseUrl: event.target.value }))} /></Field>}
				<Field label={custom ? "API token (optional)" : "API token"} htmlFor="agent-key" hint={canUseSavedToken ? "A token is saved. Enter a new one to replace it." : "Stored encrypted on the server and never shown again."}><Input id="agent-key" type="password" value={form.apiKey} autoComplete="new-password" placeholder={canUseSavedToken ? "Saved (leave empty to keep it)" : ""} onChange={(event) => setForm((now) => ({ ...now, apiKey: event.target.value }))} /></Field>
				<Field label={t("agentAdmin.models")} htmlFor="agent-model-id" hint={t("agentAdmin.toolCalling")}>
					{ready && !current && <p className="text-sm text-fg-muted">{t("agentAdmin.loadingModels")}</p>}
					{current?.error && <p className="break-words text-sm text-warning">{current.error.replace(/\.$/, "")}. You can still type the model name.</p>}
					{!!models.length && <div className="max-h-48 space-y-2 overflow-y-auto rounded-md border border-line-subtle p-3">{models.map((item) => <label key={item.id} className="flex items-start gap-2 text-sm"><Checkbox checked={selectedModelIds.includes(item.id)} onChange={(event) => setForm((now) => ({ ...now, model: toggleAgentModelId(now.model, item.id, event.target.checked) }))} /><span className="min-w-0 break-all">{item.name === item.id ? item.id : `${item.name} · ${item.id}`}</span></label>)}</div>}
					<Input id="agent-model-id" value={form.model} required placeholder="Model names, separated by commas" onChange={(event) => setForm((now) => ({ ...now, model: event.target.value }))} />
				</Field>
				{!!selectedModelIds.length && <details><summary className="cursor-pointer text-sm font-medium">{t("agentAdmin.rates")}</summary>
				<div className="space-y-3 pt-3"><p className="text-xs text-fg-muted">{t("agentAdmin.ratesHint")}</p>{selectedModelIds.map((model) => models.find((item) => item.id === model)?.rates ? <div key={model} className="grid gap-2 rounded-xl border border-line-subtle p-3 text-sm sm:grid-cols-[minmax(0,1fr)_auto]"><span className="min-w-0 break-all">{model}</span><span className="text-fg-muted">{t("agentAdmin.rateLine", { input: form.rates[model]?.input, output: form.rates[model]?.output })} <span className="text-xs">{t("agentAdmin.fromProvider")}</span></span></div> : <div key={model} className="grid gap-2 rounded-xl border border-line-subtle p-3 sm:grid-cols-[minmax(0,1fr)_6rem_6rem]"><span className="min-w-0 break-all text-sm">{model}</span><label className="text-xs text-fg-muted">{t("agentAdmin.input")} <Input type="number" min="0" step="any" value={form.rates[model]?.input ?? ""} onChange={(event) => setForm((current) => updateAgentModelRate(current, model, "input", event.target.value))} placeholder={t("agentAdmin.usdPerM")} /></label><label className="text-xs text-fg-muted">{t("agentAdmin.output")} <Input type="number" min="0" step="any" value={form.rates[model]?.output ?? ""} onChange={(event) => setForm((current) => updateAgentModelRate(current, model, "output", event.target.value))} placeholder={t("agentAdmin.usdPerM")} /></label></div>)}</div>
				</details>}
				{error && <Alert tone="danger" role="alert">{error}</Alert>}
				<div className="flex justify-end gap-2"><Button type="button" variant="outline" disabled={saving} onClick={onClose}>{t("common.cancel")}</Button><Button type="submit" disabled={saving || !ready || !selectedModelIds.length}>{saving ? t("common.saving") : t("common.save")}</Button></div>
			</form>
		</DialogContent>
	</Dialog>;
}
