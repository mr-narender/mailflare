import { agentFetch } from "./endpoint-guard";
import { AgentProviderUnavailable } from "./errors";

/** A local model may need the better part of a minute before its first word, or to load; silence longer than this is a dead one. */
const SILENCE_MS = 120_000;
/** Without streaming nothing arrives before the whole answer is written. Stays below the 10 minute lease of a draft job. */
const WHOLE_ANSWER_MS = 300_000;

/** `fetch` for model calls: never waits forever, and every network failure is one kind of error. */
export async function modelFetch(env: CloudflareEnv, baseUrl: string, custom: boolean, input: string | URL, init?: RequestInit, limits = { silence: SILENCE_MS, whole: WHOLE_ANSWER_MS }): Promise<Response> {
	const streaming = typeof init?.body === "string" && /"stream":\s*true/.test(init.body);
	const limit = streaming ? limits.silence : limits.whole;
	const stop = new AbortController();
	let timer: ReturnType<typeof setTimeout>;
	const wait = () => {
		clearTimeout(timer);
		timer = setTimeout(() => stop.abort(new AgentProviderUnavailable(`The AI provider did not answer within ${limit / 1000} seconds`)), limit);
	};
	const failed = (error: unknown) => {
		clearTimeout(timer);
		if (stop.signal.aborted) return stop.signal.reason;
		if (init?.signal?.aborted) return error;
		const cause = (error as { cause?: unknown } | null)?.cause ?? error;
		return new AgentProviderUnavailable(`No connection to the AI provider: ${(cause as Error).message || (cause as { code?: string }).code || "unknown error"}`);
	};
	wait();
	const signal = init?.signal ? AbortSignal.any([init.signal, stop.signal]) : stop.signal;
	const response = await agentFetch(env, baseUrl, custom, input, { ...init, signal }).catch((error) => { throw failed(error); });
	const reader = response.body?.getReader();
	const body = reader && new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const { done, value } = await reader.read();
				if (done) {
					clearTimeout(timer);
					return controller.close();
				}
				if (streaming) wait();
				controller.enqueue(value);
			} catch (error) { controller.error(failed(error)); }
		},
		cancel(reason) {
			clearTimeout(timer);
			return reader.cancel(reason);
		},
	});
	if (!body) clearTimeout(timer!);
	return new Response(body ?? null, { status: response.status, statusText: response.statusText, headers: response.headers });
}
