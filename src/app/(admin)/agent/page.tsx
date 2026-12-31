"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Bot, Plus } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { saveAssistantAvailability } from "@/lib/agent/availability-client";
import { PROVIDER_PRESETS } from "@/lib/agent/provider-constants";
import type { AgentProviderSummary } from "@/lib/agent/provider-types";
import { Alert, Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, confirmDestructive, EmptyState, PageHeader, Skeleton, Switch } from "@/design-system";
import { ProviderDialog } from "./provider-dialog";
import type { AgentAdminForm, AgentAdminSettingsResponse } from "./types";
import { activateAgentProvider, deleteAgentProvider, formFor, loadAgentAdminSettings, saveAgentEnabled, testAgentProvider } from "./utils";

export default function AdminAgentPage() {
	const { t } = useLanguage();
	const [data, setData] = useState<AgentAdminSettingsResponse | null>(null);
	const [enabledSaving, setEnabledSaving] = useState(false);
	const [enabledStatus, setEnabledStatus] = useState<string | null>(null);
	const [form, setForm] = useState<AgentAdminForm | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [tests, setTests] = useState<Record<string, { ok: boolean; text: string }>>({});

	useEffect(() => {
		let active = true;
		void loadAgentAdminSettings().then((loaded) => { if (active) setData(loaded); }).catch((reason) => { if (active) setError(messageOf(reason, t("agentAdmin.loadFailed"))); });
		return () => { active = false; };
	}, [t]);

	async function change(id: string, run: () => Promise<AgentAdminSettingsResponse>) {
		setBusy(id);
		setError(null);
		try { setData(await run()); } catch (reason) { setError(messageOf(reason, t("agentAdmin.saveFailed"))); } finally { setBusy(null); }
	}

	async function test(id: string) {
		setBusy(id);
		setTests(({ [id]: _, ...others }) => others);
		try {
			const result = await testAgentProvider(id);
			setTests((current) => ({ ...current, [id]: { ok: true, text: `Works: ${result.model} answered in ${result.seconds} s` } }));
		} catch (reason) {
			setTests((current) => ({ ...current, [id]: { ok: false, text: messageOf(reason, "The test failed") } }));
		} finally { setBusy(null); }
	}

	async function remove(provider: AgentProviderSummary) {
		if (await confirmDestructive(`Delete "${provider.name}" and its saved token?`)) await change(provider.id, () => deleteAgentProvider(provider.id));
	}

	return <div className="space-y-6">
		<PageHeader title={t("agentAdmin.title")} description={t("agentAdmin.description")} actions={<Button asChild variant="outline"><Link href="/ai-usage">{t("agentAdmin.viewUsage")}</Link></Button>} />
		<Card className="rounded-3xl border-0 bg-surface p-6">
			<CardContent className="flex items-center justify-between gap-4 p-0">
				<div><p className="font-medium text-fg">{t("agentAdmin.enable")}</p><p className="mt-1 text-sm text-fg-muted">{t("agentAdmin.enableHint")}</p></div>
				{!data && !error ? <Skeleton className="h-6 w-10 shrink-0 rounded-full" /> : <Switch checked={data?.assistantEnabled ?? true} disabled={!data || enabledSaving} onCheckedChange={(checked) => {
					setEnabledSaving(true);
					setEnabledStatus(null);
					void saveAgentEnabled(checked).then((saved) => { setData((current) => current && { ...current, assistantEnabled: saved.assistantEnabled }); saveAssistantAvailability(saved.assistantEnabled); }).catch((error) => setEnabledStatus(error instanceof Error ? error.message : t("agentAdmin.availabilityFailed"))).finally(() => setEnabledSaving(false));
				}} aria-label={t("agentAdmin.enable")} />}
			</CardContent>
			{enabledStatus && <p role="status" className="mt-3 text-sm text-danger">{enabledStatus}</p>}
		</Card>
		<Card className="rounded-3xl border-0 bg-surface p-6">
			<CardHeader className="flex-row flex-wrap items-start justify-between gap-3 py-0">
				<div className="min-w-0 flex-1 space-y-1"><CardTitle className="flex items-center gap-2"><Bot className="h-5 w-5" />AI providers</CardTitle><CardDescription>{t("agentAdmin.providerWarning")}</CardDescription></div>
				<Button type="button" disabled={!data} onClick={() => setForm(formFor())}><Plus className="h-4 w-4" />Add provider</Button>
			</CardHeader>
			<CardContent className="space-y-4 pt-6">
				{error && <Alert tone="danger" role="alert">{error}</Alert>}
				{!data && !error && <Skeleton className="h-16 w-full" />}
				{data && !data.activeId && <Alert tone="warning">{data.serverProvider ? `In use: ${data.serverProvider}, set on the server. Activate a provider here to use that instead.` : data.providers.length ? "No provider is active. Choose one to use the assistant." : "The assistant needs a provider. Add a cloud provider or a model in your own network."}</Alert>}
				{data && !data.providers.length && <EmptyState>No providers yet.</EmptyState>}
				{!!data?.providers.length && <ul className="divide-y divide-line-subtle">
					{data.providers.map((provider) => {
						const active = provider.id === data.activeId;
						const result = tests[provider.id];
						return <li key={provider.id} className="space-y-3 py-4 first:pt-0 last:pb-0">
							<div className="flex flex-wrap items-center justify-between gap-3">
								<div className="min-w-0 space-y-1">
									<p className="flex items-center gap-2 font-medium"><span className="break-words">{provider.name}</span>{active && <Badge variant="success">Active</Badge>}</p>
									<p className="break-words text-sm text-fg-muted">{provider.preset === "custom" ? provider.baseUrl : PROVIDER_PRESETS.find((item) => item.id === provider.preset)?.label} · {provider.models.join(", ")} · {provider.hasToken ? "token saved" : "no token"}</p>
								</div>
								<div className="flex flex-wrap gap-2">
									{!active && <Button type="button" size="sm" disabled={!!busy} onClick={() => void change(provider.id, () => activateAgentProvider(provider.id))}>Use this</Button>}
									<Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={() => void test(provider.id)}>{busy === provider.id ? "Working…" : "Test"}</Button>
									<Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={() => setForm(formFor(provider))}>Edit</Button>
									<Button type="button" size="sm" variant="ghost" disabled={!!busy} onClick={() => void remove(provider)}>Delete</Button>
								</div>
							</div>
							{result && <Alert tone={result.ok ? "success" : "danger"} role="status">{result.text}</Alert>}
						</li>;
					})}
				</ul>}
			</CardContent>
		</Card>
		{form && <ProviderDialog initial={form} onClose={() => setForm(null)} onSaved={(saved) => { setData(saved); setTests({}); setForm(null); }} />}
	</div>;
}

function messageOf(reason: unknown, fallback: string) {
	return reason instanceof Error ? reason.message : fallback;
}
