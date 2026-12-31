import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateText, streamText } from "ai";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-slr-agent-providers-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { installPublicFetch } from "./server/runtime/public-fetch.ts";
			export { publicFetch } from "./src/lib/security/public-fetch.ts";
			export * from "./src/lib/agent/provider.ts";
			export * from "./src/lib/agent/endpoint-guard.ts";
			export { agentModelFor, getAgentModel } from "./src/lib/agent/model.ts";
			export { modelFetch } from "./src/lib/agent/model-fetch.ts";
			export { agentChatErrorMessage } from "./src/lib/agent/errors.ts";
			export { listCompatibleAgentModels } from "./src/lib/agent/provider-models.ts";
		`,
		resolveDir: root,
		sourcefile: "slr-agent-providers-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const m = await import(pathToFileURL(join(directory, "entry.mjs")).href);
m.installPublicFetch();

const made = randomBytes(12).toString("hex");
const cloud = { name: "Cloud", preset: "openrouter", baseUrl: "", models: ["a/one", "a/two"], rates: {}, apiKey: made };
const local = { name: "Local", preset: "custom", baseUrl: "http://192.168.1.20:8080/v1/", models: ["qwen"], rates: {} };

async function fixture(t, extra = { PLUGIN_ENCRYPTION_KEY: randomBytes(16).toString("hex") }) {
	const DB = new m.SqliteDatabase(":memory:");
	t.after(() => DB.db.close());
	await m.applyMigrations(DB, join(root, "drizzle/migrations"));
	return { DB, MAILFLARE_RUNTIME: "node", ...extra };
}
const everything = (env) => JSON.stringify([env.DB.db.prepare("SELECT * FROM plugin_records").all(), env.DB.db.prepare("SELECT * FROM app_settings").all()]);

test("providers are saved, switched and deleted; a token is stored encrypted and never listed", async (t) => {
	const env = await fixture(t);
	assert.equal(await m.getAgentProviderConfig(env), null);
	assert.deepEqual(await m.getAgentProviderPublicConfig(env), { configured: false, preset: null, models: [] });

	await m.saveAgentProvider(env, cloud);
	await m.saveAgentProvider(env, local);
	const { providers, activeId } = await m.listAgentProviders(env);
	assert.deepEqual(providers.map((item) => [item.name, item.hasToken]), [["Cloud", true], ["Local", false]]);
	assert.equal(activeId, providers[0].id);
	assert.equal(JSON.stringify([providers, await m.getAgentProviderPublicConfig(env)]).includes(made), false);
	assert.equal(everything(env).includes(made), false);
	assert.equal((await m.getAgentProviderConfig(env)).apiKey, made);

	await m.activateAgentProvider(env, providers[1].id);
	assert.equal((await m.getAgentProviderConfig(env)).baseUrl, "http://192.168.1.20:8080/v1");
	await m.saveAgentProvider(env, { ...cloud, id: providers[0].id, apiKey: "", name: "Renamed" });
	assert.equal((await m.getSavedAgentProviderConfig(env, providers[0].id)).apiKey, made);

	await m.deleteAgentProvider(env, providers[1].id);
	assert.equal(await m.getAgentProviderConfig(env), null);
});

test("a saved token never goes to a changed address, and is refused without an encryption key", async (t) => {
	const env = await fixture(t);
	await m.saveAgentProvider(env, { ...local, apiKey: made });
	const [{ id }] = (await m.listAgentProviders(env)).providers;
	await assert.rejects(m.saveAgentProvider(env, { ...local, id, baseUrl: "https://other.example/v1" }), /address changed/);
	await assert.rejects(m.listCompatibleAgentModels(env, { id, preset: "openai", baseUrl: "" }), /Enter an API token/);
	await assert.rejects(m.saveAgentProvider(env, { ...cloud, apiKey: "" }), /Enter an API token/);
	const plain = await fixture(t, {});
	await assert.rejects(m.saveAgentProvider(plain, cloud), /PLUGIN_ENCRYPTION_KEY/);
	await m.saveAgentProvider(plain, local);
});

test("the single provider of an older version keeps working and is encrypted on the first save", async (t) => {
	const env = await fixture(t);
	env.DB.db.prepare("INSERT INTO app_settings (id, agent_provider, agent_preset, agent_api_key, agent_model, updated_at) VALUES ('default', 'compatible', 'groq', ?, 'llama', 1) ON CONFLICT(id) DO UPDATE SET agent_provider = excluded.agent_provider, agent_preset = excluded.agent_preset, agent_api_key = excluded.agent_api_key, agent_model = excluded.agent_model").run(made);
	assert.equal((await m.getAgentProviderConfig(env)).apiKey, made);
	await m.saveAgentProvider(env, local);
	assert.deepEqual((await m.listAgentProviders(env)).providers.map((item) => item.name), ["Groq", "Local"]);
	assert.equal((await m.getAgentProviderConfig(env)).apiKey, made);
	assert.equal(everything(env).includes(made), false);
});

test("addresses: own network yes; this server, link-local and unencrypted internet no", async () => {
	for (const url of ["http://192.168.2.3:8080/v1", "http://10.0.0.5/v1", "http://172.20.1.1/v1", "http://100.90.1.2/v1", "http://[fd12:3456::1]/v1", "https://8.8.8.8/v1", "http://model.lan/v1"]) await m.assertAgentEndpoint(url);
	for (const url of ["http://127.0.0.1/v1", "http://0x7f.1/v1", "http://0.0.0.0/v1", "http://[::1]/v1", "http://[::ffff:127.0.0.1]/v1", "http://169.254.169.254/v1", "https://169.254.169.254/v1", "http://[fe80::1]/v1", "http://[fd00:ec2::254]/v1", "http://100.100.100.200/v1", "http://8.8.8.8/v1"]) await assert.rejects(m.assertAgentEndpoint(url), /not allowed/, url);
	for (const url of ["ftp://192.168.2.3/v1", "http://me@192.168.2.3/v1", "http://192.168.2.3/v1?x=1", "file:///etc/hosts"]) assert.throws(() => m.resolveAgentBaseUrl("custom", url), undefined, url);
	// A name is judged by where it leads.
	await assert.rejects(m.agentFetch({}, "http://localhost:9/v1", true, "http://localhost:9/v1/models"), /not allowed/);
	// Other outside requests keep the strict rule.
	await assert.rejects(m.publicFetch("http://192.168.2.3/"), /non-public/);
});

const lan = Object.values(networkInterfaces()).flat().find((item) => item.family === "IPv4" && m.AGENT_ADDRESS_RULE.allows(item.address, "http:"))?.address;
test("a local model answers through the saved provider and a redirect is not followed", { skip: !lan && "no private network address here" }, async (t) => {
	const seen = [];
	const server = createServer((request, response) => {
		seen.push([request.url, request.headers.authorization]);
		if (request.url === "/moved/models") return response.writeHead(302, { location: "/v1/models" }).end();
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify(request.url.endsWith("/models") ? { data: [{ id: "qwen" }] } : { id: "1", object: "chat.completion", created: 1, model: "qwen", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }));
	});
	await new Promise((resolve) => server.listen(0, lan, resolve));
	t.after(() => server.close());
	const base = `http://${lan}:${server.address().port}`;
	const env = await fixture(t);
	await m.saveAgentProvider(env, { ...local, baseUrl: `${base}/v1`, apiKey: made });
	const [{ id }] = (await m.listAgentProviders(env)).providers;
	assert.deepEqual((await m.listCompatibleAgentModels(env, { id, preset: "custom", baseUrl: `${base}/v1` })).models.map((item) => item.id), ["qwen"]);
	assert.equal((await generateText({ model: (await m.getAgentModel(env)).model, prompt: "hi" })).text, "OK");
	assert.ok(seen.every(([, authorization]) => authorization === `Bearer ${made}`));
	await assert.rejects(m.listCompatibleAgentModels(env, { id, preset: "custom", baseUrl: `${base}/moved` }), /302/);
	assert.deepEqual(seen.at(-1), ["/moved/models", undefined]);
});

test("a provider that fails gives one plain sentence, whatever went wrong", { skip: !lan && "no private network address here" }, async (t) => {
	const chunk = `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "x", choices: [{ index: 0, delta: { content: "Half an" }, finish_reason: null }] })}\n\n`;
	const server = createServer((request, response) => {
		const kind = request.url.split("/")[1];
		request.resume();
		if (kind === "hang") return;
		if (Number(kind)) return response.writeHead(Number(kind), { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "technical detail" } }));
		if (kind === "text") return response.writeHead(200, { "content-type": "application/json" }).end("<html>Loading</html>");
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.write(chunk);
		if (kind === "breaks") setTimeout(() => response.destroy(), 50);
	});
	await new Promise((resolve) => server.listen(0, lan, resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const base = `http://${lan}:${server.address().port}`;
	const env = await fixture(t);
	const model = (baseUrl) => m.agentModelFor(env, { preset: "custom", baseUrl, apiKey: "", model: "x", models: ["x"], rates: {} }).model;
	const say = async (baseUrl) => m.agentChatErrorMessage(await generateText({ model: model(baseUrl), prompt: "hi", maxRetries: 0 }).then(() => null, (error) => error));
	const down = "The assistant is not available right now. Your mail keeps working.";
	assert.match(await say(`${base}/401`), /refused the saved token/);
	assert.match(await say(`${base}/404`), /does not know this model/);
	assert.match(await say(`${base}/429`), /rate-limited/);
	for (const kind of ["500", "503", "text"]) assert.equal(await say(`${base}/${kind}`), down, kind);
	assert.equal(await say(`http://${lan}:1`), down);

	let text = "";
	let failure = null;
	try {
		for await (const part of streamText({ model: model(`${base}/breaks`), prompt: "hi", maxRetries: 0, onError: () => {} }).fullStream) if (part.type === "text-delta") text += part.text;
	} catch (error) { failure = m.agentChatErrorMessage(error); }
	assert.deepEqual([text, failure], ["Half an", down]);

	// Silence before the first answer, and silence after half an answer.
	const limits = { silence: 200, whole: 200 };
	const post = (path) => m.modelFetch(env, base, true, `${base}/${path}`, { method: "POST", body: JSON.stringify({ stream: true }) }, limits);
	await assert.rejects(post("hang"), { name: "AgentProviderUnavailable", message: /did not answer within/ });
	await assert.rejects(post("stops").then((response) => response.text()), { name: "AgentProviderUnavailable" });
});
