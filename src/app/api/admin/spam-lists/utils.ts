import { z } from "zod";
import { recordAccessDenied, recordActivity } from "@/lib/activity/record";
import { requireSessionUser } from "@/lib/api/auth";
import { isPrimaryAdmin } from "@/lib/auth/admin";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { getEnv } from "@/lib/cloudflare";
import { isPublicHttpsUrl } from "@/lib/security/public-url";
import { getOwnSpamEntries, getSpamLists, getSpamListStatuses, saveOwnSpamEntries, saveSpamLists, updateSpamList } from "@/lib/spam/lists";
import { MAX_OWN_ENTRIES, MAX_SPAM_LISTS, parseOwnEntries } from "@/lib/spam/lists-utils";

const schema = z.union([
	z.object({ own: z.string().max(1_000_000) }).strict(),
	z.object({ add: z.object({ name: z.string().trim().min(1).max(60), url: z.string().trim().max(500).refine(isPublicHttpsUrl) }) }).strict(),
	z.object({ id: z.string(), enabled: z.boolean() }).strict(),
	z.object({ remove: z.string() }).strict(),
]);

const refuse = (error: string, status = 400) => Response.json({ error }, { status });

async function authorize(request: Request, mutation: boolean) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return { env, error: auth.error };
	if (!isPrimaryAdmin(auth.user)) {
		await recordAccessDenied(env, auth.user.id, "spam", request);
		return { env, error: refuse("Forbidden", 403) };
	}
	if (mutation && !hasValidSessionMutationOrigin(request)) return { env, error: refuse("Invalid origin", 403) };
	return { env, error: null, userId: auth.user.id };
}

async function currentState(env: CloudflareEnv) {
	const [lists, own, statuses] = await Promise.all([getSpamLists(env), getOwnSpamEntries(env), getSpamListStatuses(env)]);
	return Response.json({ lists: lists.map((list) => ({ ...list, status: statuses.get(list.id) ?? null })), own }, { headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
	const access = await authorize(request, false);
	return access.error ?? currentState(access.env);
}

/** One change per request: the own list, a new list, a switch or a removal. */
export async function PUT(request: Request) {
	const access = await authorize(request, true);
	if (access.error) return access.error;
	const parsed = schema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return refuse("Enter a name and a public address that starts with https://");
	const input = parsed.data;
	const { env } = access;
	if ("own" in input) {
		const { own, invalid } = parseOwnEntries(input.own);
		if (invalid.length) return refuse(`Not saved. Enter a domain or a full email address instead of: ${invalid.slice(0, 5).join(", ")}`);
		if (own.length > MAX_OWN_ENTRIES) return refuse(`Your own list can hold ${MAX_OWN_ENTRIES} entries`);
		await saveOwnSpamEntries(env, own);
	} else {
		const lists = await getSpamLists(env);
		if ("add" in input) {
			if (lists.length >= MAX_SPAM_LISTS) return refuse(`You can subscribe to ${MAX_SPAM_LISTS} lists`);
			if (lists.some((list) => list.url === input.add.url)) return refuse("You already have this list", 409);
			const list = { id: crypto.randomUUID(), enabled: true, ...input.add };
			await saveSpamLists(env, [...lists, list]);
			await updateSpamList(env, list);
		} else if ("remove" in input) {
			await saveSpamLists(env, lists.filter((list) => list.id !== input.remove));
		} else {
			await saveSpamLists(env, lists.map((list) => (list.id === input.id ? { ...list, enabled: input.enabled } : list)));
		}
	}
	await recordActivity(env, { type: "workspace.security_changed", actorUserId: access.userId, metadata: { names: ["spamLists"] }, request });
	return currentState(env);
}

/** Update now: `{ "id": "…" }`. */
export async function POST(request: Request) {
	const access = await authorize(request, true);
	if (access.error) return access.error;
	const body = await request.json().catch(() => null) as { id?: unknown } | null;
	const list = (await getSpamLists(access.env)).find((item) => item.id === body?.id);
	if (!list) return refuse("This list no longer exists", 404);
	await updateSpamList(access.env, list);
	return currentState(access.env);
}
