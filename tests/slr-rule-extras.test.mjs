import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-rule-extras-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		routing: join(root, "src/lib/email/routing.ts"),
		extras: join(root, "src/lib/email/rule-extras.ts"),
		existing: join(root, "src/lib/email/rule-existing.ts"),
		validators: join(root, "src/lib/validators.ts"),
		proof: join(root, "src/lib/routing/forward-proof.ts"),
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
const { matchesRule, resolveInboxRuleDestination } = await load("routing");
const { writeRulePattern, readRuleExtras } = await load("extras");
const { applyRuleToExisting } = await load("existing");
const { routingRuleSchema } = await load("validators");
const { forwardTargetChanged } = await load("proof");
const { createDb } = await load("db");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const invoice = { matchField: "title", matchOperator: "contains", matchValue: "invoice" };
const first = { matchField: "sender", matchOperator: "exact", matchValue: "shop@example.org" };

test("all conditions must match, or one of them", () => {
	const rule = (extras) => ({ ...first, pattern: writeRulePattern(first.matchValue, extras) });
	const mail = (fromAddress, subject) => ({ toAddress: "me@example.com", fromAddress, subject });
	const all = rule({ conditions: [invoice] });
	assert.equal(matchesRule(all, mail("shop@example.org", "Your Invoice")), true);
	assert.equal(matchesRule(all, mail("shop@example.org", "Hello")), false);
	assert.equal(matchesRule(all, mail("x@example.org", "Invoice")), false);
	const any = rule({ any: true, conditions: [invoice] });
	assert.equal(matchesRule(any, mail("x@example.org", "Invoice")), true);
	assert.equal(matchesRule(any, mail("x@example.org", "Hello")), false);
});

test("a plain rule is stored as before, and broken extras are ignored", () => {
	assert.equal(writeRulePattern("a@b.c", { conditions: [] }), "a@b.c");
	assert.equal(readRuleExtras("a@b.c"), null);
	assert.equal(readRuleExtras("slr-extras:{"), null);
});

test("further conditions are checked like the first", () => {
	const input = { mailboxId: "mb1", ...first, destination: "forward", forwardTo: "a@b.test" };
	const bulk = { matchField: "mail_type", matchOperator: "contains", matchValue: "bulk" };
	assert.equal(routingRuleSchema.safeParse({ ...input, extras: { conditions: [bulk] } }).success, false);
	assert.equal(routingRuleSchema.safeParse({ ...input, keepCopy: true, extras: { conditions: [bulk] } }).success, true);
	assert.equal(routingRuleSchema.safeParse({ ...input, extras: { conditions: [{ ...invoice, matchOperator: "regex" }] } }).success, false);
	// Dropping a condition widens a forward, so it needs fresh proof.
	const saved = { ...first, action: "forward", forwardTo: "a@b.test", pattern: writeRulePattern(first.matchValue, { conditions: [invoice] }) };
	assert.equal(forwardTargetChanged(saved, { ...saved }), false);
	assert.equal(forwardTargetChanged(saved, { ...saved, pattern: first.matchValue }), true);
});

test("a rule files, stars and marks new mail, and can run over old mail", async (t) => {
	const database = new SqliteDatabase(join(outDir, "rules.sqlite"));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const run = (sql, ...values) => database.db.prepare(sql).run(...values);
	run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', 1)");
	run("INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 1)");
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', 1), ('mb2', 'u1', 'd1', 'other', 1)");
	run("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('f1', 'u1', 'mb1', 'Shop', 1)");
	const pattern = writeRulePattern(first.matchValue, { conditions: [invoice], star: true, read: true, neverSpam: true });
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, folder_id, action, priority, created_at) VALUES ('r1', 'u1', 'd1', 'mailbox', ?, 'sender', 'exact', ?, 'mb1', 'f1', 'store', 1, 1)", pattern, first.matchValue);
	const db = createDb(database);
	assert.deepEqual(
		await resolveInboxRuleDestination(db, { mailboxId: "mb1", toAddress: "kevin@example.com", fromAddress: "Shop <shop@example.org>", subject: "Invoice 7" }),
		{ status: "received", folderId: "f1", star: true, read: true, neverSpam: true },
	);

	const mail = (id, mailbox, subject, status = "received", direction = "inbound") =>
		run("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, thread_id, created_at) VALUES (?, 'u1', ?, ?, 'shop@example.org', 'kevin@example.com', ?, ?, ?, 1)", id, mailbox, direction, subject, status, `t-${id}`);
	// More than one page, so the paging is covered too.
	for (let index = 0; index < 200; index += 1) mail(`m${index}`, "mb1", index % 2 ? "Invoice" : "Hello");
	mail("spam", "mb1", "Invoice", "spam");
	mail("sent", "mb1", "Invoice", "sent", "outbound");
	mail("foreign", "mb2", "Invoice");
	assert.equal(await applyRuleToExisting(db, "r1"), 100);
	const changed = database.db.prepare("SELECT count(*) AS n FROM messages WHERE status = 'archived' AND starred = 1 AND read = 1 AND subject = 'Invoice' AND mailbox_id = 'mb1'").get();
	assert.equal(changed.n, 100);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM conversation_labels WHERE folder_id = 'f1'").get().n, 100);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM messages WHERE read = 1 OR starred = 1").get().n, 100);
});
