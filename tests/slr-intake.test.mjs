import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-slr-intake-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { processInboundMessage } from "./extensions/plugin-app-email/src/system/lib/incoming/process.ts";
		`,
		resolveDir: root,
		sourcefile: "slr-intake-entry.ts",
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

function mime(from, extraHeaders = "", body = "hi there") {
	return `From: ${from}\r\nTo: me@one.test\r\nSubject: Hello\r\nMessage-ID: <${Math.random().toString(36).slice(2)}@x.test>\r\nDate: Thu, 19 Nov 2026 10:00:00 +0000\r\n${extraHeaders}Content-Type: text/plain\r\n\r\n${body}\r\n`;
}

async function fixture(t) {
	const database = new m.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await m.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('admin', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('one', 'admin', 'one.test', 'zone-one', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('box', 'admin', 'one', 'me', 1);
	`);
	const objects = new Map();
	const env = {
		DB: database,
		MAILFLARE_RUNTIME: "node",
		BUCKET: { get: async (key) => (objects.has(key) ? { arrayBuffer: async () => objects.get(key) } : null), put: async () => {}, delete: async (key) => { objects.delete(key); } },
	};
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	let n = 0;
	const deliver = async (from, headers = "", payloadHeaders, body) => {
		const key = `raw/${++n}`;
		objects.set(key, new TextEncoder().encode(mime(from, headers, body)).buffer);
		await m.processInboundMessage(env, { from: "bounce@x.test", to: "me@one.test", rawR2Key: key, headers: payloadHeaders });
		return database.db.prepare("SELECT category, sender_address FROM messages WHERE raw_r2_key = ?").get(key);
	};
	// Realtime hub stand-in: every body POSTed to a user's hub, in order.
	const sent = [];
	env.REALTIME = { getByName: (user) => ({ fetch: async (_url, init) => { sent.push({ user, body: JSON.parse(init.body) }); return new Response(null, { status: 204 }); } }) };
	return { deliver, raw: database.db, sent };
}

test("a rule stars and marks new mail as read without an alert, and never-Spam needs a proven sender", async (t) => {
	const { deliver, raw, sent } = await fixture(t);
	const quiet = console.info; console.info = () => {};
	t.after(() => { console.info = quiet; });
	const extras = `slr-extras:${JSON.stringify({ conditions: [], star: true, read: true, neverSpam: true })}`;
	raw.prepare("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, action, priority, created_at) VALUES ('r', 'admin', 'one', 'mailbox', ?, 'sender', 'exact', 'shop@x.test', 'box', 'store', 1, 1)").run(extras);
	const last = () => raw.prepare("SELECT status, read, starred FROM messages ORDER BY rowid DESC LIMIT 1").get();
	await deliver("Shop <shop@x.test>");
	assert.deepEqual({ ...last() }, { status: "received", read: 1, starred: 1 });
	assert.deepEqual(sent.map((entry) => entry.body.type), ["revision"]);
	// A failed DMARC check goes to Spam whatever the rule says.
	await deliver("Shop <shop@x.test>", "", { "authentication-results": "mx.cloudflare.net; dmarc=fail header.from=x.test; spf=fail; dkim=fail" });
	assert.equal(last().status, "spam");
	assert.equal(last().read, 0);
});

test("an answer in a muted conversation is archived without an alert", async (t) => {
	const { deliver, raw, sent } = await fixture(t);
	const quiet = console.info; console.info = () => {};
	t.after(() => { console.info = quiet; });
	await deliver("Ann <ann@x.test>");
	const first = raw.prepare("SELECT thread_id, provider_message_id FROM messages").get();
	raw.exec("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('m', 'admin', 'box', 'Muted', 1)");
	raw.prepare("INSERT INTO conversation_labels (id, folder_id, mailbox_id, thread_key, created_at) VALUES ('l', 'm', 'box', ?, 1)").run(first.thread_id);
	sent.length = 0;
	const last = () => raw.prepare("SELECT status, read FROM messages ORDER BY rowid DESC LIMIT 1").get();
	const answer = `In-Reply-To: ${first.provider_message_id}\r\nReferences: ${first.provider_message_id}\r\n`;
	await deliver("Ann <ann@x.test>", answer);
	assert.deepEqual({ ...last() }, { status: "archived", read: 0 });
	assert.deepEqual(sent.map((entry) => entry.body.type), ["revision"]);
	// Another conversation, and the same one after unmuting, arrive as usual.
	await deliver("Bob <bob@x.test>");
	assert.equal(last().status, "received");
	raw.exec("DELETE FROM conversation_labels");
	await deliver("Ann <ann@x.test>", answer);
	assert.equal(last().status, "received");
});
