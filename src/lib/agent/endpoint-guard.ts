import { isForbiddenHostname, isIpLiteral, isLocalNetworkAddress, isPublicAddress } from "@/lib/remote-images/fetch";
import { checksConnectedAddress, publicFetch, type AddressRule } from "@/lib/security/public-fetch";
import { assertResolvesPublic } from "@/lib/security/public-url";

export const AGENT_ENDPOINT_MESSAGE = "This address is not allowed. Use https://, or http:// for a server in your own network. This server itself (localhost) and link-local addresses are refused.";

/** Mail content is sent here: encrypted to the internet, and unencrypted only inside the own network. */
export const AGENT_ADDRESS_RULE: AddressRule = {
	allows: (address, protocol) => isLocalNetworkAddress(address) || (protocol === "https:" && isPublicAddress(address)),
	message: AGENT_ENDPOINT_MESSAGE,
	connectTimeoutMs: 10_000,
};

/** Whether the operator set this endpoint in the server's environment, which may name any host. */
export function isOperatorAgentEndpoint(env: CloudflareEnv, baseUrl: string): boolean {
	return !!env.AI_BASE_URL && env.AI_BASE_URL.replace(/\/+$/, "") === baseUrl.replace(/\/+$/, "");
}

/** Checks an endpoint saved in the app. The self-hosted server checks a name again when it connects. */
export async function assertAgentEndpoint(baseUrl: string): Promise<void> {
	const url = new URL(baseUrl);
	if (isIpLiteral(url.hostname)) {
		if (!AGENT_ADDRESS_RULE.allows(url.hostname.replace(/^\[|\]$/g, ""), url.protocol)) throw new Error(AGENT_ENDPOINT_MESSAGE);
	} else if (!checksConnectedAddress()) {
		// Without that second check (Workers, Vercel) only public names are safe, and a local network is out of reach anyway.
		if (url.protocol !== "https:" || isForbiddenHostname(url.hostname)) throw new Error(AGENT_ENDPOINT_MESSAGE);
		await assertResolvesPublic(url.hostname).catch(() => { throw new Error(AGENT_ENDPOINT_MESSAGE); });
	}
}

/** `fetch` for a provider address. A redirect could point the request, and the mail in it, at another host, so none is followed. */
export async function agentFetch(env: CloudflareEnv, baseUrl: string, custom: boolean, input: string | URL, init?: RequestInit): Promise<Response> {
	if (!custom || isOperatorAgentEndpoint(env, baseUrl)) return fetch(input, { ...init, redirect: "manual" });
	await assertAgentEndpoint(baseUrl);
	return publicFetch(input, { ...init, redirect: "manual" }, AGENT_ADDRESS_RULE);
}
