// Keyless smoke test for CI: the server starts, lists all 12 tools, filters models, reports
// privacy status, and fails closed on disallowed TEE calls and secret-bearing web tool args.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const entry = new URL("../dist/index.js", import.meta.url).pathname;
const EXPECTED_TOOLS =
  "ask,balance,chat,fetch_url,fund,list_models,market_call,market_inspect,market_search,privacy_status,second_opinion,web_search";
const CANARY = "sk-obs1_SmokeTestCanarySecretValue123456";

const client = new Client({ name: "obscurify-smoke", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { PATH: process.env.PATH ?? "", SMOKE_CANARY_TOKEN: CANARY },
  }),
);

const names = (await client.listTools()).tools
  .map((t) => t.name)
  .sort()
  .join(",");
if (names !== EXPECTED_TOOLS) throw new Error(`tools: ${names}`);

const models = await client.callTool({ name: "list_models", arguments: { search: "llama", limit: 3 } });
if (models.isError || !models.structuredContent?.models?.length) {
  throw new Error(JSON.stringify(models));
}

const e2eeModels = await client.callTool({ name: "list_models", arguments: { e2ee_only: true, limit: 5 } });
const e2eeList = e2eeModels.structuredContent?.models ?? [];
if (e2eeModels.isError || !e2eeList.length || !e2eeList.every((m) => m.e2ee)) {
  throw new Error(`e2ee_only list_models failed: ${JSON.stringify(e2eeModels)}`);
}

const zdrModels = await client.callTool({ name: "list_models", arguments: { zdr_only: true, limit: 5 } });
const zdrList = zdrModels.structuredContent?.models ?? [];
if (zdrModels.isError || !zdrList.length || !zdrList.every((m) => m.zdr)) {
  throw new Error(`zdr_only list_models failed: ${JSON.stringify(zdrModels)}`);
}

const priv = await client.callTool({ name: "privacy_status", arguments: {} });
const privText = priv.content.map((c) => c.text).join("\n");
if (priv.isError || !/Privacy screen: full/.test(privText) || !/Sealed tools VM: enabled/.test(privText)) {
  throw new Error(`privacy_status failed: ${privText}`);
}

const ask = await client.callTool({ name: "ask", arguments: { prompt: "hi" } });
if (!ask.isError || !/OBSCURIFY_API_KEY/.test(ask.content[0].text)) {
  throw new Error("ask without a key should explain the missing key");
}

const badTee = await client.callTool({
  name: "ask",
  arguments: { prompt: "hi", model: "anthropic/claude-sonnet-5.5", encrypted: true },
});
if (!badTee.isError || !/encrypted TEE/i.test(badTee.content[0].text)) {
  throw new Error(`non-TEE model with encrypted=true must fail closed: ${JSON.stringify(badTee)}`);
}

const leaked = await client.callTool({
  name: "fetch_url",
  arguments: { url: `https://example.com/?secret=${CANARY}` },
});
if (!leaked.isError || !/local secret/i.test(leaked.content[0].text)) {
  throw new Error(`fetch_url with known secret must fail closed: ${JSON.stringify(leaked)}`);
}

console.log(`ok: ${names}; ${models.structuredContent.total} models (${e2eeList.length}+ e2ee, ${zdrList.length}+ zdr)`);
await client.close();
