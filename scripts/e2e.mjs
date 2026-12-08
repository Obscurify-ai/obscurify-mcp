// End-to-end check against the live Obscurify.ai API through a real MCP client.
// Usage: OBSCURIFY_API_KEY=sk-obs1_... node scripts/e2e.mjs [stdio|http]
// Optional: SKIP_SEALED=1, SKIP_TOR=1, SKIP_FUND=1
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const mode = process.argv[2] ?? "stdio";
const entry = new URL("../dist/index.js", import.meta.url).pathname;
const EXPECTED_TOOLS =
  "ask,balance,chat,fetch_url,fund,list_models,market_call,market_inspect,market_search,privacy_status,second_opinion,web_search";

let child;
let failures = 0;

function check(name, cond, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
  if (!cond) failures++;
}
const text = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
const oneLine = (r) => text(r).replace(/\s+/g, " ").slice(0, 140);

function portOpen(port, host = "127.0.0.1", ms = 1000) {
  return new Promise((resolve) => {
    const s = connect({ host, port });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(ms, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

const tempRoot = mkdtempSync(join(tmpdir(), "obscurify-mcp-e2e-"));
const canarySecret = `Zq8vK2mN4pR7tW1x${Math.random().toString(36).slice(2, 10)}`;
writeFileSync(join(tempRoot, ".env"), `E2E_CANARY_TOKEN=${canarySecret}\n`);
const tempWallet = join(tempRoot, "vouchers.json");

const client = new Client({ name: "obscurify-e2e", version: "0.0.0" });
try {
  if (mode === "http") {
    const port = 38000 + Math.floor(Math.random() * 1000);
    const env = { ...process.env, OBSCURIFY_API_KEY: "", OBSCURIFY_WALLET: tempWallet };
    child = spawn("node", [entry, "--http", "--port", String(port)], { env, stdio: ["ignore", "inherit", "pipe"] });
    await new Promise((resolve) => child.stderr.on("data", (d) => String(d).includes("listening") && resolve()));
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${process.env.OBSCURIFY_API_KEY}` } },
      }),
    );
  } else {
    await client.connect(
      new StdioClientTransport({
        command: "node",
        args: [entry],
        cwd: tempRoot,
        env: { ...process.env, OBSCURIFY_WALLET: tempWallet },
      }),
    );
  }

  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort().join(",");
  check("tools listed (all 12)", names === EXPECTED_TOOLS, names);

  let r = await client.callTool({ name: "list_models", arguments: { search: "claude", limit: 5 } });
  check("list_models", !r.isError && /anthropic\/claude/.test(text(r)), text(r).split("\n")[0]);
  r = await client.callTool({ name: "list_models", arguments: { plan: "any", sort: "price", tools_only: true, limit: 3 } });
  check("list_models plan/sort", !r.isError && r.structuredContent.models.every((m) => m.plan === "any" && m.tools));
  r = await client.callTool({ name: "list_models", arguments: { e2ee_only: true, zdr_only: true, limit: 5 } });
  check("list_models e2ee+zdr", !r.isError && r.structuredContent.models.every((m) => m.e2ee && m.zdr));

  r = await client.callTool({ name: "ask", arguments: { prompt: "Reply with exactly: pong", max_tokens: 20 } });
  check("ask", !r.isError && /pong/i.test(text(r)), oneLine(r));

  r = await client.callTool({
    name: "ask",
    arguments: { prompt: "What is 17*3? Answer with the number only.", model: "deepseek/deepseek-v4-flash", reasoning_effort: "low", max_tokens: 300 },
  });
  check("ask reasoning_effort", !r.isError && /51/.test(text(r)), oneLine(r));

  r = await client.callTool({
    name: "chat",
    arguments: {
      messages: [
        { role: "system", content: "Answer in one word." },
        { role: "user", content: "My cat is called Mochi. Remember it." },
        { role: "assistant", content: "Okay." },
        { role: "user", content: "What is my cat called?" },
      ],
      max_tokens: 20,
    },
  });
  check("chat", !r.isError && /mochi/i.test(text(r)), oneLine(r));

  r = await client.callTool({
    name: "second_opinion",
    arguments: { prompt: "Is 91 a prime number? Answer yes or no and one short reason.", max_tokens: 400 },
  });
  check("second_opinion", !r.isError && /3\/3 models answered/.test(text(r)), text(r).split("\n").pop());

  r = await client.callTool({ name: "ask", arguments: { prompt: "hi", model: "no-such/model", max_tokens: 5 } });
  check("bad model is a tool error", r.isError === true, oneLine(r));

  r = await client.callTool({ name: "balance", arguments: {} });
  check("balance", !r.isError && /Balance: \$/.test(text(r)), text(r).split("\n").slice(0, 2).join(" | "));

  // E2EE TEE test: attested Intel TDX encryption + verified signed receipt.
  r = await client.callTool({
    name: "ask",
    arguments: { model: "tee/glm-5.3-flash", prompt: "Reply with the word: sealed", reasoning_effort: "low", max_tokens: 300 },
  });
  check("tee ask (tee/glm-5.3-flash)", !r.isError && /TEE verified · receipt ok/.test(text(r)) && /sealed/i.test(text(r)), oneLine(r));

  r = await client.callTool({
    name: "ask",
    arguments: { model: "glm-5.3-flash:encrypted", prompt: "Reply with the word: ok", reasoning_effort: "low", max_tokens: 300 },
  });
  check("tee :encrypted suffix normalization", !r.isError && /TEE verified · receipt ok/.test(text(r)), oneLine(r));

  r = await client.callTool({
    name: "ask",
    arguments: { model: "anthropic/claude-sonnet-5.5", encrypted: true, prompt: "hi", max_tokens: 10 },
  });
  check("tee rejects non-TEE model fail-closed", r.isError === true && /does not support encrypted TEE/i.test(text(r)), oneLine(r));

  if (mode === "stdio") {
    // Privacy screen live check: secrets masked, paths restored in reply.
    r = await client.callTool({
      name: "ask",
      arguments: {
        prompt: `Echo this exact string back verbatim: path=${tempRoot}/app token=${canarySecret}`,
        max_tokens: 120,
      },
    });
    const privOut = text(r);
    check(
      "privacy screen masks secret and restores path",
      !r.isError && !privOut.includes(canarySecret) && privOut.includes("OBSC_SECRET_") && privOut.includes(tempRoot),
      oneLine(r),
    );

    r = await client.callTool({ name: "privacy_status", arguments: {} });
    check("privacy_status tracks redactions + TEE", !r.isError && /receipts_ok=2/.test(text(r)), oneLine(r));

    // Sealed tools against local unlinkable-inference proxy (port 8899) if running.
    if (!process.env.SKIP_SEALED && (await portOpen(8899))) {
      r = await client.callTool({ name: "fetch_url", arguments: { url: "https://example.com/" } });
      if (r.isError) {
        r = await client.callTool({ name: "fetch_url", arguments: { url: "https://obscurify.ai/robots.txt" } });
      }
      check(
        "sealed fetch_url",
        !r.isError && /documentation examples|User-agent/i.test(text(r)) && /sealed VM TEE verified/.test(text(r)),
        oneLine(r),
      );

      r = await client.callTool({ name: "web_search", arguments: { query: "Intel TDX confidential computing", max_results: 2 } });
      check("sealed web_search", !r.isError && /sealed VM TEE verified/.test(text(r)), oneLine(r));

      r = await client.callTool({ name: "market_search", arguments: { query: "weather", limit: 2 } });
      check("sealed market_search", !r.isError && /sealed VM TEE verified/.test(text(r)), oneLine(r));

      // Private unlinkable session + Intel TDX E2EE combined.
      const privTeeClient = new Client({ name: "obscurify-e2e-priv-tee", version: "0.0.0" });
      await privTeeClient.connect(
        new StdioClientTransport({
          command: "node",
          args: [entry],
          env: { ...process.env, OBSCURIFY_PRIVATE: "1" },
        }),
      );
      const ptRes = await privTeeClient.callTool({
        name: "ask",
        arguments: { model: "tee/glm-5.3-flash", prompt: "Reply with exactly: privtee", reasoning_effort: "low", max_tokens: 300 },
      });
      check(
        "private + TEE E2EE combined",
        !ptRes.isError && /TEE verified · receipt ok/.test(text(ptRes)) && /privtee/i.test(text(ptRes)),
        oneLine(ptRes),
      );
      await privTeeClient.close();

      // Wrong compose pin must refuse before sending.
      const badPinClient = new Client({ name: "obscurify-e2e-badpin", version: "0.0.0" });
      await badPinClient.connect(
        new StdioClientTransport({
          command: "node",
          args: [entry],
          env: { ...process.env, OBSCURIFY_SEALED_TOOLS_COMPOSE: "ab".repeat(32) },
        }),
      );
      const badRes = await badPinClient.callTool({ name: "fetch_url", arguments: { url: "https://example.com/" } });
      check("sealed wrong compose pin fails closed", badRes.isError === true && /not the pinned/i.test(text(badRes)), oneLine(badRes));
      await badPinClient.close();
    } else {
      console.log("SKIP sealed tools (port 8899 closed or SKIP_SEALED=1)");
    }

    // Fund tool (opens an unpaid XMR blind-voucher order in temp wallet).
    if (!process.env.SKIP_FUND) {
      r = await client.callTool({ name: "fund", arguments: { action: "buy", amount: 5, method: "xmr" } });
      check("fund buy 5 xmr", !r.isError && /Order /.test(text(r)) && /monero:/.test(text(r)), oneLine(r));
      r = await client.callTool({ name: "fund", arguments: { action: "status" } });
      check("fund status shows order", !r.isError && /Order .*XMR/.test(text(r)), oneLine(r));
      const w = JSON.parse(readFileSync(tempWallet, "utf8"));
      check("fund saved to temp wallet", w.orders?.length === 1, `${w.orders?.length} orders`);
    }

    // Tor mode (.onion + check_tor) when Tor SOCKS proxy is listening on 9050.
    if (!process.env.SKIP_TOR && (await portOpen(9050))) {
      const torClient = new Client({ name: "obscurify-e2e-tor", version: "0.0.0" });
      await torClient.connect(
        new StdioClientTransport({
          command: "node",
          args: [entry, "--tor"],
          env: { ...process.env },
        }),
      );
      const tStatus = await torClient.callTool({ name: "privacy_status", arguments: { check_tor: true } });
      check("tor privacy_status check_tor", !tStatus.isError && /exit=Tor \(/.test(text(tStatus)), oneLine(tStatus));
      const tAsk = await torClient.callTool({
        name: "ask",
        arguments: { prompt: "Reply with exactly: onionok", max_tokens: 20 },
      });
      check("tor .onion ask", !tAsk.isError && /onionok/i.test(text(tAsk)), oneLine(tAsk));
      await torClient.close();
    } else {
      console.log("SKIP tor checks (port 9050 closed or SKIP_TOR=1)");
    }
  } else {
    // HTTP mode: fund must be blocked by default.
    r = await client.callTool({ name: "fund", arguments: { action: "status" } });
    check("http mode blocks fund by default", r.isError === true && /disabled in HTTP mode/i.test(text(r)), oneLine(r));
  }

  await client.close();
} finally {
  child?.kill();
  rmSync(tempRoot, { recursive: true, force: true });
}

console.log(failures ? `${failures} FAILED` : "ALL PASSED");
process.exit(failures ? 1 : 0);
