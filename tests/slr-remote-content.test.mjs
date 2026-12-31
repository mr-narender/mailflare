import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

const project = new URL("..", import.meta.url).pathname;
const { outputFiles } = await build({
	stdin: {
		contents: `
			export * from "./src/lib/remote-images/trackers";
			export { fetchRemoteImage } from "./src/lib/remote-images/fetch";
			export { shouldAutoLoadRemote, isProvenSender } from "./src/components/messages/use-remote-content-utils";
		`,
		resolveDir: project,
		loader: "ts",
	},
	bundle: true, write: false, platform: "node", format: "esm", alias: { "@": `${project}src` },
});
const { parseTrackerRules, isTracker, getTrackerRules, shouldAutoLoadRemote, isProvenSender, fetchRemoteImage } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

test("tracker rules match the way the list means them, and other rules are left out", () => {
	const { rules, skipped } = parseTrackerRules([
		"! comment", "/pix.gif?$image", "||mkto-*.com^$third-party", "/oo/*/e.gif$image", "com.example.plain",
		"@@||good.test^", "/banner[0-9]+/", "||x.test^$script", "shop.test##.ad", "||a^", "/$image",
	].join("\r\n"));
	assert.deepEqual([rules.length, skipped], [4, 6]);
	const hit = (url) => isTracker(rules, url);
	assert.ok(hit("https://a.test/PIX.gif?id=1"));
	assert.ok(hit("https://mkto-ab12.com/open") && hit("https://www.mkto-ab12.com/open"));
	assert.ok(!hit("https://a.test/?u=mkto-ab12.com/") && !hit("https://notmkto-a.com/"));
	assert.ok(hit("https://a.test/oo/1/2/e.gif") && !hit("https://a.test/e.gif/oo/"));
	assert.ok(hit("https://com.example.plain/x") && !hit("https://comXexample.plain/x"));
	assert.ok(!hit("https://a.test/logo.png"));
	const started = Date.now();
	isTracker(parseTrackerRules("aaaa*a*a*a*a*b$image").rules, `https://a.test/${"a".repeat(4000)}`);
	assert.ok(Date.now() - started < 200);
});

test("a failed or broken download keeps the last good copy", async () => {
	const good = Array.from({ length: 120 }, (_, index) => `track${index}.test$image`).join("\n");
	const files = new Map();
	const store = { BUCKET: { get: async (key) => files.get(key) ?? null, put: async (key, text) => { files.set(key, { uploaded: new Date(), text: async () => text }); } } };
	const day = 24 * 60 * 60 * 1000;
	let answer = () => new Response(good);
	let asked = 0;
	globalThis.__mailflarePublicFetch = async () => { asked += 1; return answer(); };
	assert.equal((await getTrackerRules(store)).length, 120);
	await getTrackerRules(store);
	assert.equal(asked, 1);
	answer = () => new Response("<html>oops</html>");
	assert.equal((await getTrackerRules(store, Date.now() + 2 * day)).length, 120);
	assert.equal(await [...files.values()][0].text(), good);
	assert.equal(asked, 2);
	delete globalThis.__mailflarePublicFetch;
});

test("a tracker behind a redirect is not asked either", async () => {
	const asked = [];
	const fetch = async (url) => { asked.push(url); return new Response(null, { status: 302, headers: { location: "https://track.example.com/pix.gif?u=1" } }); };
	const { rules } = parseTrackerRules("/pix.gif?$image");
	await assert.rejects(fetchRemoteImage("https://cdn.example.com/logo.png", { fetch, resolveHost: async () => ["93.184.216.34"], isTracker: (url) => isTracker(rules, url) }), { code: "tracker" });
	assert.deepEqual(asked, ["https://cdn.example.com/logo.png"]);
});

test("in ask mode only an allowed sender that proved itself loads pictures, and spam never does", () => {
	const allowed = { mode: "ask", senderAllowed: true };
	assert.equal(shouldAutoLoadRemote(allowed, false, true), true);
	assert.equal(shouldAutoLoadRemote(allowed, true, true), false);
	assert.equal(shouldAutoLoadRemote(allowed, false, false), false);
	assert.equal(shouldAutoLoadRemote({ mode: "ask", senderAllowed: false }, false, true), false);
	assert.equal(shouldAutoLoadRemote({ mode: "ask" }, false, true), false);
	const signals = (id) => JSON.stringify([{ id, score: 0, reason: "x" }]);
	assert.equal(isProvenSender(signals("dmarc_passed")), true);
	assert.equal(isProvenSender(signals("spf_passed")), false);
	assert.equal(isProvenSender("[]"), false);
	assert.equal(isProvenSender(null), true);
});
