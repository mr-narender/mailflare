import { requireSessionUser } from "@/lib/api/auth";
import { getEnv } from "@/lib/cloudflare";
import { fetchRemoteImage, RemoteImageError } from "@/lib/remote-images/fetch";
import { allowRemoteImageRequest } from "@/lib/remote-images/rate-limit";
import { getTrackerRules, isTracker } from "@/lib/remote-images/trackers";

const IMAGE_HEADERS = {
	"Cache-Control": "private, no-store",
	"Content-Security-Policy": "default-src 'none'; sandbox",
	"Cross-Origin-Resource-Policy": "same-origin",
	"X-Content-Type-Options": "nosniff",
};

/** An invisible 1x1 GIF: a blocked tracker leaves no broken picture in the mail. */
const EMPTY_IMAGE = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), (char) => char.charCodeAt(0));

export async function GET(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	if (!allowRemoteImageRequest(auth.user.id)) {
		return Response.json({ error: "Too many remote image requests" }, { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "60" } });
	}

	const requestUrl = new URL(request.url);
	const remoteUrl = requestUrl.searchParams.get("url") ?? "";
	try {
		const trackers = await getTrackerRules(env);
		const image = await fetchRemoteImage(remoteUrl, { blockedOrigins: [requestUrl.origin], isTracker: (url) => isTracker(trackers, url) });
		const body = new ArrayBuffer(image.body.byteLength);
		new Uint8Array(body).set(image.body);
		return new Response(body, {
			headers: { ...IMAGE_HEADERS, "Content-Type": image.contentType },
		});
	} catch (error) {
		if (error instanceof RemoteImageError) {
			if (error.code === "tracker") return new Response(EMPTY_IMAGE, { headers: { ...IMAGE_HEADERS, "Content-Type": "image/gif" } });
			return Response.json({ error: error.message }, { status: error.status, headers: { "Cache-Control": "no-store" } });
		}
		return Response.json({ error: "Could not fetch remote image" }, { status: 502, headers: { "Cache-Control": "no-store" } });
	}
}
