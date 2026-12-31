import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { build } from "esbuild";

const entry = new URL("../src/lib/plugins/plugin-index-utils.ts", import.meta.url).pathname;
const { outputFiles } = await build({ entryPoints: [entry], bundle: true, write: false, platform: "node", format: "esm" });
const { parsePluginIndex } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

test("SpamLite is neither in the build, nor in its plugin list, nor offered for install", () => {
	const catalog = JSON.parse(readFileSync(new URL("../src/plugins/catalog.json", import.meta.url), "utf8"));
	const filters = (ids) => ids.filter((id) => id.startsWith("email-spam"));
	assert.deepEqual(filters(catalog.available.map(({ id }) => id)), ["email-spamml"]);
	assert.deepEqual(filters(catalog.included), ["email-spamml"]);
	const plugins = ["email-spamlite", "email-spamml"].map((id) => ({ id, repository: `coworkinc/plugin-${id}`, version: "v1.0.0" }));
	assert.deepEqual([...parsePluginIndex({ format: 1, plugins }).keys()], ["email-spamml"]);
});
