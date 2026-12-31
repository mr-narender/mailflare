import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-slr-spam-lists-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { analyzeSpam } from "./src/lib/spam/service.ts";
			export * from "./src/lib/spam/lists.ts";
			export * from "./src/lib/spam/lists-utils.ts";
		`,
		resolveDir: root,
		sourcefile: "slr-spam-lists-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const m = await import(pathToFileURL(join(directory, "entry.mjs")).href);

test("a list is read as domains, addresses, hosts lines or ||domain^ lines; the rest is counted", () => {
	const { entries, skipped } = m.parseSpamList("# title\n! note\n\nBad.example\r\n0.0.0.0 host.example\n||ads.example^\n*.wild.example # why\nme@mail.example\n||x.example^$third-party\n10.0.0.1\n<html>\n");
	assert.deepEqual([...entries], ["bad.example", "host.example", "ads.example", "wild.example", "me@mail.example"]);
	assert.equal(skipped, 3);
});

test("the own list refuses names that millions share, but takes one address there", () => {
	const { own, invalid } = m.parseOwnEntries("Shop.example\nshop.example\nsomeone@gmail.com\ngmail.com\ngithub.io\nco.uk\nnot a domain\n");
	assert.deepEqual(own, ["shop.example", "someone@gmail.com"]);
	assert.deepEqual(invalid, ["gmail.com", "github.io", "co.uk", "not a domain"]);
});

const list = (id, ...entries) => ({ id, name: id.toUpperCase(), entries: new Set(entries) });
const match = (mail, lists, { own = [], trusted = false } = {}) => m.matchSpamLists({ sender: "ann@good.example", ...mail }, new Set(own), lists, trusted);

test("a sender or a link counts on the listed domain and under it, never above it", () => {
	const lists = [list("a", "bad.example")];
	assert.deepEqual(match({ sender: "x@mail.bad.example" }, lists).signals, [{ id: "spam_list_a", score: 45, reason: 'Sender bad.example is on the spam list "A"' }]);
	assert.match(match({ html: '<a href="https://user@www.bad.example:8443/x">x</a>' }, lists).signals[0].reason, /^A link to bad\.example is on/);
	assert.match(match({ text: "see HTTP://BAD.example/x" }, lists).signals[0].reason, /link to bad\.example/);
	assert.deepEqual(match({ sender: "x@notbad.example", text: "https://bad.example.good.example" }, lists).signals, []);
	assert.deepEqual(match({ sender: "x@bad.example" }, [list("a", "mail.bad.example")]).signals, []);
});

test("a shared host or a big platform on a list never hits everybody who uses it", () => {
	const lists = [list("a", "github.io", "co.uk", "gmail.com", "docs.google.com", "bit.ly")];
	assert.deepEqual(match({ sender: "ann@gmail.com", text: "https://ann.github.io https://shop.co.uk https://docs.google.com/x https://bit.ly/1" }, lists).signals, []);
	assert.equal(match({ text: "https://evil.github.io" }, [list("a", "evil.github.io")]).signals.length, 1);
	assert.equal(match({ sender: "evil@gmail.com" }, [list("a", "evil@gmail.com")]).signals.length, 1);
});

test("a proven known sender only gets a hint from the lists and the own list always wins", () => {
	const lists = [list("a", "bad.example"), list("b", "bad.example"), list("c", "bad.example")];
	const total = (result) => result.signals.reduce((sum, signal) => sum + signal.score, 0);
	assert.equal(total(match({ sender: "x@bad.example" }, lists.slice(0, 1))), 45);
	assert.equal(total(match({ sender: "x@bad.example" }, lists.slice(0, 2))), 80);
	assert.equal(total(match({ sender: "x@bad.example" }, lists, { trusted: true })), 15);
	assert.match(match({ sender: "x@bad.example" }, lists, { trusted: true, own: ["bad.example"] }).own, /your own spam list/);
});

async function fixture(t) {
	const database = new m.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await m.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec("INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('admin', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1)");
	const files = new Map();
	const env = { DB: database, MAILFLARE_RUNTIME: "node", BUCKET: {
		get: async (key) => (files.has(key) ? { text: async () => files.get(key) } : null),
		put: async (key, value) => { files.set(key, value); },
		delete: async (key) => { files.delete(key); },
	} };
	const answers = {};
	const asked = [];
	globalThis.__mailflarePublicFetch = async (url) => { asked.push(url); return answers[url]?.() ?? new Response("gone", { status: 404 }); };
	const quiet = console.error; console.error = () => {};
	t.after(() => { delete globalThis.__mailflarePublicFetch; console.error = quiet; });
	const score = (fromAddr, text = "hello", more = {}) => m.analyzeSpam(env, { mailboxId: "box", userId: "admin", envelopeFrom: fromAddr, strictness: "normal", ...more, message: { fromAddr, text, attachments: [] } });
	return { env, files, answers, asked, score };
}

test("lists update once a day, keep the last good copy on any failure and are gone after removal", async (t) => {
	const { env, files, answers, asked, score } = await fixture(t);
	const url = "https://lists.example/a.txt";
	await m.saveSpamLists(env, [{ id: "a", name: "A", url, enabled: true }, { id: "off", name: "Off", url: "https://lists.example/off.txt", enabled: false }]);
	answers[url] = () => new Response("bad.example\nworse.example\n");
	const start = new Date("2026-12-31T00:00:00Z");
	const after = (hours) => m.updateDueSpamLists(env, new Date(start.getTime() + hours * 3_600_000));
	await after(0);
	await after(23);
	assert.deepEqual(asked, [url]);
	assert.equal((await score("x@bad.example")).signals.find((signal) => signal.id === "spam_list_a").score, 45);

	const failures = [
		[() => new Response("", { status: 302, headers: { location: "https://other.example" } }), /forwards to another/],
		[() => new Response("<html>\n<body>\nsorry\n"), /does not look like a list/],
		[() => new Response("x", { headers: { "content-length": "99999999" } }), /larger than 32 MB/],
		[() => { throw new Error("connection refused"); }, /connection refused/],
		[() => new Response("no", { status: 500 }), /error 500/],
	];
	for (const [index, [answer, reason]] of failures.entries()) {
		answers[url] = answer;
		await after(24 + index);
		const status = (await m.getSpamListStatuses(env)).get("a");
		assert.match(status.error, reason);
		assert.deepEqual([status.entries, status.updatedAt], [2, start.toISOString()]);
	}
	assert.equal((await score("x@bad.example")).signals.some((signal) => signal.id === "spam_list_a"), true);

	answers[url] = () => new Response("other.example\n");
	await after(48);
	assert.equal((await score("x@bad.example")).signals.some((signal) => signal.id === "spam_list_a"), false);
	assert.equal((await score("x@other.example")).signals.some((signal) => signal.id === "spam_list_a"), true);
	const verdicts = { spf: "pass", dkim: "pass", dmarc: "pass" };
	for (const strictness of ["relaxed", "normal", "strict"]) assert.equal((await score("x@other.example", "hello", { strictness, verdicts })).verdict, "spam");
	assert.equal((await score("x@fine.example", "https://other.example/a", { verdicts })).signals.at(-1).id, "list_policy");
	// A saved contact is only safe when the mail is proven to come from them.
	env.DB.db.exec("INSERT INTO contacts (id, user_id, email, source, created_at) VALUES ('c', 'admin', 'x@other.example', 'manual', 1)");
	assert.deepEqual([(await score("x@other.example", "hello", { verdicts })).verdict, (await score("x@other.example")).verdict], ["inbox", "spam"]);
	await m.saveSpamLists(env, []);
	assert.equal(files.size, 0);
	assert.equal((await m.getSpamListStatuses(env)).size, 0);
	assert.deepEqual((await score("y@other.example")).signals, []);
});

test("an own entry means Spam, and mail is scored without the lists when they cannot be read or are too slow", async (t) => {
	const { env, score } = await fixture(t);
	await m.saveOwnSpamEntries(env, ["mine.example"]);
	assert.deepEqual([(await score("x@mine.example")).verdict, (await score("x@fine.example", "https://mine.example/a")).verdict, (await score("x@fine.example")).verdict], ["spam", "spam", "inbox"]);

	await m.saveSpamLists(env, [{ id: "slow", name: "Slow", url: "https://lists.example/slow.txt", enabled: true }]);
	globalThis.__mailflarePublicFetch = async () => new Response("bad.example\n");
	await m.updateDueSpamLists(env, new Date());
	env.BUCKET.get = () => new Promise(() => {});
	const started = Date.now();
	assert.equal((await score("x@bad.example")).verdict, "inbox");
	assert.ok(Date.now() - started < 4_000);
	env.BUCKET.get = async () => { throw new Error("disk"); };
	assert.equal((await score("x@bad.example")).verdict, "inbox");
});
