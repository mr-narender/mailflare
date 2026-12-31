import { recordAccessDenied, recordActivity } from "@/lib/activity/record";
import { eq } from "drizzle-orm";
import { generateText } from "ai";
import { z } from "zod";
import { getDb } from "@/db";
import { agentJobs, agentSendApprovals, appSettings } from "@/db/schema";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { isPrimaryAdmin } from "@/lib/auth/admin";
import { activateAgentProvider, deleteAgentProvider, getAgentEnabled, getSavedAgentProviderConfig, listAgentProviders, saveAgentProvider } from "@/lib/agent/provider";
import { agentModelFor } from "@/lib/agent/model";
import { AGENT_SETTINGS_ID } from "@/lib/agent/provider-constants";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";

const providerSchema = z.object({
	id: z.string().max(100).optional(),
	name: z.string().trim().min(1, "Enter a name").max(80),
	preset: z.enum(["openai", "anthropic", "openrouter", "groq", "custom"]),
	baseUrl: z.string().max(500),
	apiKey: z.string().max(2_000).optional(),
	models: z.array(z.string().trim().min(1).max(200)).min(1, "Choose at least one model").max(20, "Choose at most 20 models"),
	rates: z.record(z.string(), z.object({ input: z.number().min(0).max(1_000_000).nullable(), output: z.number().min(0).max(1_000_000).nullable() })),
});
const idSchema = z.object({ id: z.string().min(1).max(100) });
const enabledSchema = z.object({ enabled: z.boolean() });

async function authorize(request: Request) {
	const env = getEnv();
	const session = await requireSessionUser(env, request);
	if (session.error) return { env, error: session.error };
	if (!isPrimaryAdmin(session.user)) {
		await recordAccessDenied(env, session.user.id, "assistant", request);
		return { env, error: Response.json({ error: "Forbidden" }, { status: 403 }) };
	}
	return { env, error: null, userId: session.user.id };
}

const answer = async (env: CloudflareEnv) => Response.json({ ...await listAgentProviders(env), assistantEnabled: await getAgentEnabled(env) }, { headers: { "Cache-Control": "no-store" } });
const failure = (error: unknown) => Response.json({ error: (error instanceof Error ? error.message : "Something went wrong").slice(0, 400) }, { status: 400 });

/** Runs a change of the provider list, logs it and answers with the new list. */
async function change(request: Request, access: { env: CloudflareEnv; userId?: string }, run: () => Promise<void>) {
	try { await run(); } catch (error) { return failure(error); }
	await recordActivity(access.env, { type: "workspace.settings_changed", actorUserId: access.userId, metadata: { names: ["assistantProvider"] }, request });
	return answer(access.env);
}

export async function GET(request: Request) {
	const access = await authorize(request);
	return access.error ?? answer(access.env);
}

export async function PUT(request: Request) {
	const access = await authorize(request);
	if (access.error) return access.error;
	if (!hasValidSessionMutationOrigin(request)) return Response.json({ error: "Invalid origin" }, { status: 403 });
	const body = await request.json().catch(() => null);
	const enabled = enabledSchema.safeParse(body);
	if (enabled.success && Object.keys(body as object).length === 1) {
		const db = getDb(access.env);
		await db.insert(appSettings).values({ id: AGENT_SETTINGS_ID, agentEnabled: enabled.data.enabled }).onConflictDoUpdate({ target: appSettings.id, set: { agentEnabled: enabled.data.enabled, updatedAt: new Date() } });
		if (!enabled.data.enabled) {
			await db.update(agentJobs).set({ status: "skipped", reason: "Assistant disabled" }).where(eq(agentJobs.status, "pending"));
			await db.update(agentSendApprovals).set({ status: "cancelled" }).where(eq(agentSendApprovals.status, "pending"));
		}
		await recordActivity(access.env, { type: "workspace.settings_changed", actorUserId: access.userId, metadata: { names: ["assistantEnabled"] }, request });
		return Response.json({ assistantEnabled: enabled.data.enabled }, { headers: { "Cache-Control": "no-store" } });
	}
	const active = z.object({ activeId: z.string().min(1).max(100) }).safeParse(body);
	if (active.success) return change(request, access, () => activateAgentProvider(access.env, active.data.activeId));
	const parsed = providerSchema.safeParse(body);
	if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "Invalid provider settings" }, { status: 400 });
	return change(request, access, () => saveAgentProvider(access.env, parsed.data));
}

export async function DELETE(request: Request) {
	const access = await authorize(request);
	if (access.error) return access.error;
	if (!hasValidSessionMutationOrigin(request)) return Response.json({ error: "Invalid origin" }, { status: 403 });
	const parsed = idSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return Response.json({ error: "Invalid provider" }, { status: 400 });
	return change(request, access, () => deleteAgentProvider(access.env, parsed.data.id));
}

/** Test button: one tiny real request to a saved provider. A local model may first have to load, so it gets time. */
export async function POST(request: Request) {
	const access = await authorize(request);
	if (access.error) return access.error;
	if (!hasValidSessionMutationOrigin(request)) return Response.json({ error: "Invalid origin" }, { status: 403 });
	const parsed = idSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return Response.json({ error: "Invalid provider" }, { status: 400 });
	try {
		const config = await getSavedAgentProviderConfig(access.env, parsed.data.id);
		const selection = config && agentModelFor(access.env, config);
		if (!selection) throw new Error("This provider no longer exists");
		const started = Date.now();
		await generateText({ model: selection.model, prompt: "Reply with OK.", maxOutputTokens: 64, maxRetries: 0, abortSignal: AbortSignal.timeout(90_000) });
		return Response.json({ model: selection.modelId, seconds: Math.round((Date.now() - started) / 100) / 10 });
	} catch (error) {
		return failure(error instanceof Error && error.name === "TimeoutError" ? new Error("No answer within 90 seconds") : error);
	}
}
