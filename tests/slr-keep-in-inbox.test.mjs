import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-keep-inbox-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		routing: join(root, "src/lib/email/routing.ts"),
		db: join(root, "src/db/index.ts"),
		database: join(root, "server/runtime/sqlite-database.ts"),
		migrate: join(root, "server/runtime/migrate.ts"),
	},
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	external: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*"],
	logLevel: "silent",
});

const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const { resolveInboxRuleDestination } = await load("routing");
const { createDb } = await load("db");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

test("a rule without a folder keeps mail in the Inbox before a wider rule files it", async (t) => {
	const database = new SqliteDatabase(join(outDir, "rules.sqlite"));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const run = (sql) => database.db.prepare(sql).run();
	run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', 1)");
	run("INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 1)");
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', 1)");
	run("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('f1', 'u1', 'mb1', 'Google', 1)");
	const rule = (id, field, value, folder, priority) => database.db.prepare("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, folder_id, action, priority, created_at) VALUES (?, 'u1', 'd1', 'mailbox', ?, ?, 'contains', ?, 'mb1', ?, 'store', ?, 1)").run(id, value, field, value, folder, priority);
	rule("wide", "email", "@google.com", "f1", 0);
	rule("keep", "title", "security alert", null, 1);
	const to = (subject, from = "x@google.com") => resolveInboxRuleDestination(createDb(database), { mailboxId: "mb1", toAddress: "kevin@example.com", fromAddress: from, subject });
	assert.deepEqual(await to("Your receipt"), { status: "received", folderId: "f1" });
	assert.deepEqual(await to("Security alert"), { status: "received", folderId: null });
	assert.deepEqual(await to("Hello", "a@example.org"), { status: "received", folderId: null });
});
