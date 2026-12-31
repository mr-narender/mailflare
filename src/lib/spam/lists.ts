import { createPluginStorage } from "@/lib/plugins/storage";
import { readLimitedBody, RemoteImageError } from "@/lib/remote-images/fetch";
import { publicFetch } from "@/lib/security/public-fetch";
import { DEFAULT_SPAM_LISTS, MAX_LIST_ENTRIES, matchSpamLists, parseSpamList, type LoadedSpamList, type SpamList, type SpamListMail, type SpamListStatus } from "./lists-utils";
import type { SpamSignal } from "./types";

const MAX_LIST_BYTES = 32 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;
/** A mail waits at most this long for lists that are still being read; then it is scored without them. */
const MATCH_TIMEOUT_MS = 2_000;

// `$core` cannot be a plugin id, so no plugin can read or change the lists.
const store = (env: CloudflareEnv) => createPluginStorage(env, "$core");
const fileKey = (id: string) => `spam-lists/${id}.txt`;

export async function getSpamLists(env: CloudflareEnv): Promise<SpamList[]> {
	return (await store(env).get<SpamList[]>("spam-lists", "lists"))?.data ?? DEFAULT_SPAM_LISTS;
}

export async function getOwnSpamEntries(env: CloudflareEnv): Promise<string[]> {
	return (await store(env).get<string[]>("spam-lists", "own"))?.data ?? [];
}

export async function getSpamListStatuses(env: CloudflareEnv): Promise<Map<string, SpamListStatus>> {
	return new Map((await store(env).list<SpamListStatus>("spam-list-status")).map((row) => [row.id, row.data]));
}

export async function saveOwnSpamEntries(env: CloudflareEnv, own: string[]): Promise<void> {
	await store(env).put("spam-lists", "own", own);
}

export async function saveSpamLists(env: CloudflareEnv, lists: SpamList[]): Promise<void> {
	const removed = (await getSpamLists(env)).filter((before) => !lists.some((list) => list.id === before.id));
	await store(env).put("spam-lists", "lists", lists);
	for (const { id } of removed) {
		await store(env).delete("spam-list-status", id);
		await env.BUCKET.delete(fileKey(id));
	}
}

async function download(url: string): Promise<{ entries: Set<string>; skipped: number }> {
	const response = await publicFetch(url, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
	if (response.status >= 300 && response.status < 400) throw new Error("This address forwards to another one. Use the final address.");
	if (!response.ok) throw new Error(`The address answered with error ${response.status}`);
	const body = await readLimitedBody(response, MAX_LIST_BYTES).catch((error) => {
		throw error instanceof RemoteImageError && error.code === "too_large" ? new Error("The list is larger than 32 MB") : error;
	});
	const parsed = parseSpamList(new TextDecoder().decode(body));
	if (!parsed.entries.size || parsed.skipped > parsed.entries.size) throw new Error("This does not look like a list of domains or email addresses");
	return parsed;
}

/** Downloads one list. On any failure the last good copy stays in use and the reason is kept for the admin page. */
export async function updateSpamList(env: CloudflareEnv, list: SpamList, now = new Date()): Promise<void> {
	const statuses = await getSpamListStatuses(env);
	const before = statuses.get(list.id);
	const checkedAt = now.toISOString();
	let status: SpamListStatus;
	try {
		const { entries, skipped } = await download(list.url);
		const lists = await getSpamLists(env);
		// Removed while it was being downloaded.
		if (!lists.some((other) => other.id === list.id)) return;
		const others = lists.reduce((sum, other) => sum + (other.enabled && other.id !== list.id ? statuses.get(other.id)?.entries ?? 0 : 0), 0);
		if (others + entries.size > MAX_LIST_ENTRIES) throw new Error(`All lists together can hold ${MAX_LIST_ENTRIES.toLocaleString("en")} entries`);
		await env.BUCKET.put(fileKey(list.id), [...entries].join("\n"));
		status = { updatedAt: checkedAt, checkedAt, entries: entries.size, skipped, error: null };
	} catch (error) {
		console.error(`Updating the spam list ${list.id} failed`, error);
		const reason = !(error instanceof Error) ? "The download failed" : "syscall" in error ? "The address could not be reached" : error.name === "TimeoutError" ? "The address did not answer in time" : error.message;
		status = { updatedAt: before?.updatedAt ?? null, checkedAt, entries: before?.entries ?? 0, skipped: before?.skipped ?? 0, error: reason.slice(0, 200) };
	}
	await store(env).put("spam-list-status", list.id, status);
}

/** Updates every switched-on list once a day; one that failed is tried again after an hour. */
export async function updateDueSpamLists(env: CloudflareEnv, now: Date): Promise<void> {
	const statuses = await getSpamListStatuses(env);
	for (const list of await getSpamLists(env)) {
		const status = statuses.get(list.id);
		if (list.enabled && (!status || now.getTime() - Date.parse(status.checkedAt) >= (status.error ? RETRY_MS : DAY_MS))) await updateSpamList(env, list, now);
	}
}

/** Lists already read, with the version of each; only a changed list is read again. */
let loaded = new Map<string, { version: string; entries: Set<string> }>();

async function loadSpamLists(env: CloudflareEnv): Promise<LoadedSpamList[]> {
	const [lists, statuses] = await Promise.all([getSpamLists(env), getSpamListStatuses(env)]);
	const next: typeof loaded = new Map();
	for (const { id, enabled } of lists) {
		const version = statuses.get(id)?.updatedAt;
		if (!enabled || !version) continue;
		const kept = loaded.get(id);
		if (kept?.version === version) {
			next.set(id, kept);
			continue;
		}
		const file = await env.BUCKET.get(fileKey(id));
		if (file) next.set(id, { version, entries: new Set((await file.text()).split("\n")) });
	}
	loaded = next;
	return lists.flatMap(({ id, name }) => (next.has(id) ? [{ id, name, entries: next.get(id)!.entries }] : []));
}

/** What the lists say about a mail. Never throws and never holds the mail up: without an answer there is no signal. */
export async function checkSpamLists(env: CloudflareEnv, mail: SpamListMail, trusted: boolean): Promise<{ own: string | null; signals: SpamSignal[] }> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Reading the spam lists took too long")), MATCH_TIMEOUT_MS); });
		const [own, lists] = await Promise.race([Promise.all([getOwnSpamEntries(env), loadSpamLists(env)]), late]);
		return matchSpamLists(mail, new Set(own), lists, trusted);
	} catch (error) {
		console.error("Spam lists were skipped for a mail", error);
		return { own: null, signals: [] };
	} finally {
		clearTimeout(timer);
	}
}
