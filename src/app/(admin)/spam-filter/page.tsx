"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Trash2 } from "@/components/icons";
import { Alert, Button, confirmDestructive, Field, Input, PageHeader, Panel, PanelSection, Skeleton, Switch, Table, TableAction, TableDate, Textarea } from "@/design-system";
import { authFetch } from "@/lib/auth/client";
import type { SpamList, SpamListStatus } from "@/lib/spam/lists-utils";

type SpamListsResponse = { lists: Array<SpamList & { status: SpamListStatus | null }>; own: string[] };
type Change = { method?: "PUT" | "POST"; body: Record<string, unknown> };

const KEY = ["spam-lists"];

async function send(method: "GET" | "PUT" | "POST", body?: unknown): Promise<SpamListsResponse> {
	const response = await authFetch("/api/admin/spam-lists", { method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
	const data = await response.json() as SpamListsResponse & { error?: string };
	if (!response.ok) throw new Error(data.error || "The spam lists could not be saved");
	return data;
}

/** Admin > Spam lists. Our own words stay in English: new keys would touch all 34 language files at every update. */
export default function SpamListsPage() {
	const client = useQueryClient();
	const { data, error: loadError } = useQuery({ queryKey: KEY, queryFn: () => send("GET") });
	const change = useMutation({
		mutationFn: ({ method = "PUT", body }: Change) => send(method, body),
		onSuccess: (next) => client.setQueryData(KEY, next),
	});
	const [name, setName] = useState("");
	const [url, setUrl] = useState("");
	const [own, setOwn] = useState<string | null>(null);
	const error = change.error ?? loadError;
	const busy = change.isPending;

	return <div className="space-y-6">
		<PageHeader title="Spam lists" description="Mail from a listed sender, or with a listed link, goes to Spam, unless it is proven to come from someone you know. The lists are downloaded once a day. Your mail never leaves this server." />
		{error && <Alert tone="danger" role="alert">{error.message}</Alert>}

		<Table aria-label="Spam lists" className="min-w-[640px]">
			<thead><tr><th scope="col">On</th><th scope="col">List</th><th scope="col">Entries</th><th scope="col">Last update</th><th scope="col" aria-label="Actions" /></tr></thead>
			<tbody>
				{!data && !loadError && <tr><td colSpan={5}><Skeleton className="h-6 w-full" /></td></tr>}
				{data && !data.lists.length && <tr><td colSpan={5} className="text-fg-muted">No lists yet. Add one below.</td></tr>}
				{data?.lists.map((list) => <tr key={list.id}>
					<td><Switch checked={list.enabled} disabled={busy} aria-label={`Use ${list.name}`} onCheckedChange={(enabled) => change.mutate({ body: { id: list.id, enabled } })} /></td>
					<td>
						<div className="font-medium">{list.name}</div>
						<div className="max-w-80 truncate text-xs text-fg-muted" title={list.url}>{list.url}</div>
						{list.status?.error && <div className="text-xs text-danger">{list.status.error}{list.status.updatedAt && ". The last good copy stays in use."}</div>}
					</td>
					<td>
						{list.status ? list.status.entries.toLocaleString() : "–"}
						{!!list.status?.skipped && <div className="text-xs text-fg-muted">{list.status.skipped.toLocaleString()} lines not usable</div>}
					</td>
					<td>{list.status?.updatedAt ? <TableDate value={list.status.updatedAt} /> : list.status?.error ? "Never" : list.enabled ? "In a few minutes" : "–"}</td>
					<td>
						<div className="flex justify-end">
							<TableAction label="Update now" name={list.name} disabled={busy} onClick={() => change.mutate({ method: "POST", body: { id: list.id } })}><RefreshCw className="h-4 w-4" /></TableAction>
							<TableAction label="Remove" name={list.name} disabled={busy} onClick={async () => { if (await confirmDestructive(`Remove the list "${list.name}"?`)) change.mutate({ body: { remove: list.id } }); }}><Trash2 className="h-4 w-4" /></TableAction>
						</div>
					</td>
				</tr>)}
			</tbody>
		</Table>

		<Panel className="divide-y divide-line-subtle">
			<PanelSection title="Add a list" description="A public list with one domain or email address per line, a hosts file, or ||domain^ lines. Check that its terms allow your use.">
				<form className="space-y-4" onSubmit={(event) => { event.preventDefault(); change.mutate({ body: { add: { name, url } } }, { onSuccess: () => { setName(""); setUrl(""); } }); }}>
					<Field label="Name" htmlFor="spam-list-name"><Input id="spam-list-name" value={name} onChange={(event) => setName(event.target.value)} maxLength={60} required /></Field>
					<Field label="Address" htmlFor="spam-list-url"><Input id="spam-list-url" type="url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://" maxLength={500} required /></Field>
					<Button type="submit" disabled={busy}>{busy ? "Working…" : "Add list"}</Button>
				</form>
			</PanelSection>
			<PanelSection title="Your own list" description="One domain or email address per line. Mail from them, or with a link to them, always goes to Spam.">
				<form className="space-y-4" onSubmit={(event) => { event.preventDefault(); change.mutate({ body: { own: own ?? "" } }, { onSuccess: () => setOwn(null) }); }}>
					<Textarea aria-label="Your own list" rows={8} value={own ?? data?.own.join("\n") ?? ""} onChange={(event) => setOwn(event.target.value)} disabled={!data} placeholder={"spam-shop.example\nsomeone@example.com"} className="font-mono" />
					<Button type="submit" disabled={busy || own === null}>Save</Button>
				</form>
			</PanelSection>
		</Panel>
	</div>;
}
