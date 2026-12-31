import { publicFetch } from "@/lib/security/public-fetch";
import { readLimitedBody } from "./fetch";

/** AdGuard Mail Tracking Protection. GPL-3.0, so the server downloads it; it is never part of this repository. */
const LIST_URL = "https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_25_Mail_Tracking_Protection/filter.txt";
const STORED_LIST = "tracker-list/adguard-mail.txt";
const MAX_LIST_BYTES = 2 * 1024 * 1024;
/** Fewer rules than this is an error page or a broken list, not an update. */
const MIN_RULES = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;

/** The parts between a rule's wildcards, which must follow one another in the address. */
export type TrackerRule = RegExp[];

/** Reads the address rules of an AdGuard list; every other kind of rule is counted and left out. */
export function parseTrackerRules(text: string): { rules: TrackerRule[]; skipped: number } {
	const rules: TrackerRule[] = [];
	let skipped = 0;
	for (const line of text.split(/\r?\n/).map((value) => value.trim())) {
		if (!line || line.startsWith("!") || line.startsWith("[")) continue;
		const [, pattern, options = "image"] = /^(.*?)(?:\$([\w,~=|.-]+))?$/.exec(line)!;
		const host = pattern.startsWith("||");
		const body = host ? pattern.slice(2) : pattern;
		// A picture in a mail is always an image from somewhere else, so these two options always hold.
		const supported = options.split(",").every((option) => option === "image" || option === "third-party")
			&& !/^@@|^\/.*\/$|#[@$?%]*#|[|$\s]/.test(body)
			&& body.replace(/[*^]/g, "").length >= 4;
		if (!supported) { skipped += 1; continue; }
		rules.push(body.split("*").map((part, index) => new RegExp(
			(host && index === 0 ? "^[a-z]+://(?:[^/?#]*\\.)?" : "") + part.replace(/[.+?${}()|[\]\\]/g, "\\$&").replaceAll("^", "(?:[^\\w.%-]|$)"),
			"gi",
		)));
	}
	return { rules, skipped };
}

export function isTracker(rules: TrackerRule[], url: string): boolean {
	return rules.some((parts) => {
		let position = 0;
		// One pass from left to right: a hostile address cannot make this slow, as `.*` between the parts could.
		return parts.every((part) => {
			part.lastIndex = position;
			if (!part.test(url)) return false;
			position = part.lastIndex;
			return true;
		});
	});
}

let loaded: { rules: TrackerRule[]; refreshAt: number } | undefined;
let loading: Promise<TrackerRule[]> | undefined;

async function download(): Promise<{ text: string; rules: TrackerRule[] }> {
	const response = await publicFetch(LIST_URL, { redirect: "manual", signal: AbortSignal.timeout(8_000) });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const text = new TextDecoder().decode(await readLimitedBody(response, MAX_LIST_BYTES));
	const { rules, skipped } = parseTrackerRules(text);
	if (rules.length < MIN_RULES) throw new Error(`Only ${rules.length} rules`);
	console.log(`Tracker list updated: ${rules.length} rules, ${skipped} not supported`);
	return { text, rules };
}

async function load(env: CloudflareEnv, now: number): Promise<TrackerRule[]> {
	const stored = await env.BUCKET.get(STORED_LIST).catch(() => null);
	const kept = stored ? parseTrackerRules(await stored.text()).rules : loaded?.rules ?? [];
	const refreshAt = stored ? stored.uploaded.getTime() + DAY_MS : 0;
	if (refreshAt > now) {
		loaded = { rules: kept, refreshAt };
		return kept;
	}
	try {
		const { text, rules } = await download();
		loaded = { rules, refreshAt: now + DAY_MS };
		await env.BUCKET.put(STORED_LIST, text).catch((error) => console.error("Saving the tracker list failed", error));
	} catch (error) {
		console.error("Updating the tracker list failed; the last copy stays in use", error);
		loaded = { rules: kept, refreshAt: now + RETRY_MS };
	}
	return loaded.rules;
}

/** The rules, at most a day old, refreshed when a mail picture is asked for. Empty only when no download ever worked. */
export async function getTrackerRules(env: CloudflareEnv, now = Date.now()): Promise<TrackerRule[]> {
	if (loaded && loaded.refreshAt > now) return loaded.rules;
	return (loading ??= load(env, now).finally(() => { loading = undefined; }));
}
