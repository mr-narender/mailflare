import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(root, "tests", ".tmp-login-guessing-"));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({
	entryPoints: { limit: join(root, "src/lib/auth/rate-limit.ts"), pass: join(root, "src/lib/auth/password.ts"), misc: join(root, "server/runtime/misc.ts") },
	outdir: dir, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", logLevel: "silent",
	alias: { "@": join(root, "src") },
});
const load = (name) => import(pathToFileURL(join(dir, `${name}.mjs`)).href);
const { allowAccountPasswordGuess, allowLoginAttempt } = await load("limit");
const { hashPassword, verifyLoginPassword } = await load("pass");
const { openRateLimiter } = await load("misc");
const from = (ip) => new Request("https://mail.example/api/auth/login", { method: "POST", headers: { "cf-connecting-ip": ip } });

test("one IPv6 network shares one budget, another network has its own", async () => {
	const env = { LOGIN_RATE_LIMIT: openRateLimiter(2, 60) };
	assert.equal(await allowLoginAttempt(env, from("2001:db8:1:1::1")), true);
	assert.equal(await allowLoginAttempt(env, from("2001:db8:1:1::2")), true);
	assert.equal(await allowLoginAttempt(env, from("2001:db8:1:1:ffff::3")), false);
	assert.equal(await allowLoginAttempt(env, from("2001:db8:1:2::1")), true);
});

test("guesses at one account are counted together, however the address is written", async () => {
	const env = { LOGIN_RATE_LIMIT: openRateLimiter(2, 60) };
	assert.equal(await allowAccountPasswordGuess(env, "me@mail.example"), true);
	assert.equal(await allowAccountPasswordGuess(env, "ME@mail.example "), true);
	assert.equal(await allowAccountPasswordGuess(env, "me@mail.example"), false);
	assert.equal(await allowAccountPasswordGuess(env, "you@mail.example"), true);
});

test("only the right password of an account that has one is accepted", async () => {
	const phrase = crypto.randomUUID();
	const hash = hashPassword(phrase);
	assert.equal(await verifyLoginPassword(phrase, hash), true);
	assert.equal(await verifyLoginPassword("wrong", hash), false);
	for (const none of [undefined, null, "", "!passkey-only"]) assert.equal(await verifyLoginPassword(phrase, none), false);
});

test("an unknown account does the same work as a wrong password", async () => {
	const time = async (hash) => { const start = performance.now(); await verifyLoginPassword("wrong", hash); return performance.now() - start; };
	const hash = hashPassword(crypto.randomUUID());
	await time(undefined);
	const [known, unknown] = [await time(hash), await time(undefined)];
	assert.ok(unknown > known / 3, `${unknown} ms for an unknown account, ${known} ms for a known one`);
});
