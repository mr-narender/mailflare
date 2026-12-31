import { AUTH_SESSION_CHANGED_EVENT, authFetch } from "@/lib/auth/client";
import { parseSpamSignals } from "./spam-score-details-utils";

export type RemoteContentMode = "ask" | "new_sender" | "allow";

export type RemoteContentPolicy = {
	mode: RemoteContentMode;
	/** Only reported when a sender was asked about, and never for `allow`. */
	senderAllowed?: boolean;
};

export const REMOTE_CONTENT_CHANGE_EVENT = "mailflare:remote-content-changed";

const ENDPOINT = "/api/settings/remote-content";
const MAX_POLICIES = 64;
const POLICY_TTL_MS = 30_000;
let modeForSession: { mode: RemoteContentMode; expires: number } | undefined;
let generation = 0;
const policies = new Map<string, { policy: RemoteContentPolicy; expires: number }>();
const requests = new Map<string, Promise<RemoteContentPolicy>>();

function clearRemoteContentPolicies() {
	generation += 1;
	modeForSession = undefined;
	policies.clear();
	requests.clear();
}

if (typeof window !== "undefined") window.addEventListener(AUTH_SESSION_CHANGED_EVENT, clearRemoteContentPolicies);

/** False when this mail was checked and did not prove its sender (DMARC): anyone can write an allowed address into From. Copied old mail was never checked. */
export function isProvenSender(spamSignals: string | null | undefined): boolean {
	return !spamSignals || parseSpamSignals(spamSignals).some((signal) => signal.id === "dmarc_passed");
}

/** Spam never loads remote content on its own, whatever the setting. */
export function shouldAutoLoadRemote(policy: RemoteContentPolicy | null, spam: boolean, proven = true): boolean {
	if (!policy || spam) return false;
	if (policy.mode === "allow") return true;
	return policy.senderAllowed === true && (policy.mode === "new_sender" || proven);
}

async function readPolicy(response: Response, fallback: string): Promise<RemoteContentPolicy> {
	const data = (await response.json()) as Partial<RemoteContentPolicy> & { error?: string };
	if (!response.ok || !data.mode) throw new Error(typeof data.error === "string" ? data.error : fallback);
	return { mode: data.mode, senderAllowed: data.senderAllowed };
}

export function loadRemoteContentPolicy(sender?: string): Promise<RemoteContentPolicy> {
	if (modeForSession && modeForSession.expires > Date.now() && (!sender || modeForSession.mode === "allow")) {
		return Promise.resolve({ mode: modeForSession.mode });
	}
	const key = sender?.trim().toLowerCase() ?? "";
	const cached = policies.get(key);
	if (cached && cached.expires > Date.now()) return Promise.resolve(cached.policy);
	const pending = requests.get(key);
	if (pending) return pending;
	const version = generation;
	const query = key ? `?sender=${encodeURIComponent(key)}` : "";
	const request = authFetch(`${ENDPOINT}${query}`)
		.then((response) => readPolicy(response, "Failed to load remote content settings"))
		.then((policy) => {
			if (version !== generation || requests.get(key) !== request) throw new Error("Remote content settings changed");
			const expires = Date.now() + POLICY_TTL_MS;
			modeForSession = { mode: policy.mode, expires };
			policies.set(key, { policy, expires });
			if (policies.size > MAX_POLICIES) {
				const oldest = policies.keys().next().value;
				if (oldest !== undefined) policies.delete(oldest);
			}
			return policy;
		}).finally(() => {
			if (requests.get(key) === request) requests.delete(key);
		});
	requests.set(key, request);
	return request;
}

export async function updateRemoteContentMode(mode: RemoteContentMode): Promise<RemoteContentMode> {
	const version = generation;
	const response = await authFetch(ENDPOINT, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mode }),
	});
	const updated = await readPolicy(response, "Failed to update remote content settings");
	if (version === generation) {
		clearRemoteContentPolicies();
		modeForSession = { mode: updated.mode, expires: Date.now() + POLICY_TTL_MS };
		window.dispatchEvent(new Event(REMOTE_CONTENT_CHANGE_EVENT));
	}
	return updated.mode;
}

/** The addresses whose remote content always loads. */
export async function loadAllowedSenders(): Promise<string[]> {
	const response = await authFetch(`${ENDPOINT}?list`);
	const data = (await response.json()) as { senders?: string[] };
	if (!response.ok || !data.senders) throw new Error("Failed to load the allowed senders");
	return data.senders;
}

export async function allowRemoteContentFromSender(sender: string, allowed = true): Promise<void> {
	const version = generation;
	const response = await authFetch(ENDPOINT, {
		method: allowed ? "POST" : "DELETE",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ sender }),
	});
	if (!response.ok) throw new Error("Failed to remember sender");
	if (version !== generation) return;
	const key = sender.trim().toLowerCase();
	policies.delete(key);
	requests.delete(key);
	window.dispatchEvent(new Event(REMOTE_CONTENT_CHANGE_EVENT));
}
