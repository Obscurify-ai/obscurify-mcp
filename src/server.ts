import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type Completion, type Config, ObscurifyClient, ObscurifyError, SITE_URL, VERSION } from "./api.js";
import { METHODS } from "./fund.js";

const reasoningEffort = z
  .enum(["low", "medium", "high"])
  .optional()
  .describe("How hard a reasoning model should think. Ignored by models without reasoning. Omit for the model's default.");
const maxTokens = z
  .number()
  .int()
  .min(1)
  .max(200_000)
  .optional()
  .describe("Cap on the reply length in tokens (default 4096). Reasoning models spend some of these thinking.");
const temperature = z.number().min(0).max(2).optional().describe("Sampling temperature, 0-2. Omit for the model's default.");
const encryptedParam = z
  .boolean()
  .optional()
  .describe("Require end-to-end encryption to an attested Intel TDX enclave; fails closed if the model is not a TEE model. Automatically used for tee/* and :encrypted models.");

function fail(e: unknown): CallToolResult {
  const msg = e instanceof ObscurifyError ? e.message : `Unexpected error: ${(e as Error)?.message ?? String(e)}`;
  return { isError: true, content: [{ type: "text", text: msg }] };
}

function usageLine(c: Completion): string {
  const parts = [`model: ${c.model}`];
  if (c.tee) {
    parts.push(c.tee.receiptVerified ? "TEE verified · receipt ok" : "TEE attested · receipt pending");
  }
  if (c.promptTokens !== undefined || c.completionTokens !== undefined) {
    parts.push(`tokens: ${c.promptTokens ?? "?"} in / ${c.completionTokens ?? "?"} out`);
  }
  if (typeof c.cost === "number") parts.push(`cost: $${c.cost.toFixed(c.cost < 0.01 ? 6 : 4)}`);
  if (c.finishReason === "length") parts.push("stopped at max_tokens");
  return `[${parts.join(" · ")}]`;
}

function completionText(c: Completion, showReasoning?: boolean): string {
  let text =
    c.content ||
    (c.finishReason === "length" && c.reasoning
      ? "(No reply: the model spent all of max_tokens reasoning. Raise max_tokens or set reasoning_effort to low.)"
      : "(empty reply)");
  if (showReasoning && c.reasoning) text = `<reasoning>\n${c.reasoning}\n</reasoning>\n\n${text}`;
  return `${text}\n\n${usageLine(c)}`;
}

function fmtCtx(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

const formatOut = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

// Calls that spend from the account balance aren't read-only, though they change nothing else.
const PAID = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

export function createServer(config: Config, client = new ObscurifyClient(config)): McpServer {
  const server = new McpServer(
    { name: "obscurify", title: "Obscurify.ai", version: VERSION, websiteUrl: SITE_URL },
    {
      instructions:
        "Obscurify.ai gives private access to 200+ AI models (Claude, GPT, Gemini, Llama, DeepSeek, Qwen and more) " +
        "from an anonymous 20-character account code with no email. Use `ask` for one prompt, `chat` for multi-turn " +
        "conversations, `second_opinion` to compare 2-5 models side by side, `list_models` to find model IDs, prices, " +
        "ZDR tags and TEE encryption support, `balance` for balance and plan status, and `privacy_status` to inspect " +
        "active privacy controls (Intel TDX E2EE attestations/receipts, privacy screen redaction counts, Tor routing, " +
        "and unlinkable proxy status). TEE models (`tee/*` or `<id>:encrypted`) verify fresh Intel TDX attestation and " +
        "signed receipts end-to-end. Sealed web/marketplace tools (`web_search`, `fetch_url`, `market_search`, " +
        "`market_inspect`, `market_call`) execute inside Obscurify.ai's attested Intel TDX confidential VM over padded " +
        "E2EE. `fund` manages blind-signed crypto voucher deposits.",
    },
  );

  server.registerTool(
    "ask",
    {
      title: "Ask a model",
      description:
        "Send one prompt to any Obscurify.ai model and get its reply. Automatically encrypts end-to-end for TEE models " +
        "(`tee/*` or `*:encrypted`) after verifying Intel TDX attestation and signed receipts. " +
        `Default model: ${config.defaultModel}. Use list_models to find model IDs, ZDR tags and TEE models.`,
      inputSchema: {
        prompt: z.string().min(1).describe("The full prompt. The model sees nothing else, so include any context it needs."),
        model: z
          .string()
          .optional()
          .describe(`Model ID such as "anthropic/claude-sonnet-5.5", "tee/glm-5.3-flash", or "glm-5.3-flash:encrypted". Default: ${config.defaultModel}.`),
        system: z.string().optional().describe("Optional system prompt."),
        encrypted: encryptedParam,
        reasoning_effort: reasoningEffort,
        max_tokens: maxTokens,
        temperature,
        show_reasoning: z.boolean().optional().describe("Include the model's reasoning text, when it returns one (default false)."),
      },
      annotations: PAID,
    },
    async (a) => {
      try {
        const messages = [
          ...(a.system ? [{ role: "system" as const, content: a.system }] : []),
          { role: "user" as const, content: a.prompt },
        ];
        const c = await client.complete({
          model: a.model,
          messages,
          encrypted: a.encrypted,
          reasoningEffort: a.reasoning_effort,
          maxTokens: a.max_tokens ?? 4096,
          temperature: a.temperature,
        });
        const notice = client.lowBalanceNotice();
        return { content: [{ type: "text", text: completionText(c, a.show_reasoning) + (notice ? `\n\n[${notice}]` : "") }] };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "chat",
    {
      title: "Multi-turn chat",
      description:
        "Continue a multi-turn conversation with an Obscurify.ai model. Pass the whole history in `messages` " +
        "(the server keeps no state) and get the next assistant reply. Supports end-to-end encrypted TEE models too. " +
        `Default model: ${config.defaultModel}.`,
      inputSchema: {
        messages: z
          .array(
            z.object({
              role: z.enum(["system", "user", "assistant"]),
              content: z.string(),
            }),
          )
          .min(1)
          .describe("Conversation so far, oldest first. The last message is usually from the user."),
        model: z.string().optional().describe(`Model ID. Default: ${config.defaultModel}.`),
        encrypted: encryptedParam,
        reasoning_effort: reasoningEffort,
        max_tokens: maxTokens,
        temperature,
        show_reasoning: z.boolean().optional().describe("Include the model's reasoning text, when it returns one (default false)."),
      },
      annotations: PAID,
    },
    async (a) => {
      try {
        const c = await client.complete({
          model: a.model,
          messages: a.messages,
          encrypted: a.encrypted,
          reasoningEffort: a.reasoning_effort,
          maxTokens: a.max_tokens ?? 4096,
          temperature: a.temperature,
        });
        const notice = client.lowBalanceNotice();
        return { content: [{ type: "text", text: completionText(c, a.show_reasoning) + (notice ? `\n\n[${notice}]` : "") }] };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "second_opinion",
    {
      title: "Second opinion from several models",
      description:
        "Send the same prompt to 2-5 different models at once and return every answer side by side, so you can compare " +
        "them, check a claim, review code or a plan, or break a tie. " +
        `Default models: ${config.secondOpinionModels.join(", ")}.`,
      inputSchema: {
        prompt: z.string().min(1).describe("The full prompt, with all the context the models need."),
        models: z
          .array(z.string())
          .min(2)
          .max(5)
          .optional()
          .describe("Model IDs to ask (2-5). Pick different families for independent views."),
        system: z.string().optional().describe("Optional system prompt for every model."),
        encrypted: encryptedParam,
        reasoning_effort: reasoningEffort,
        max_tokens: maxTokens,
      },
      annotations: PAID,
    },
    async (a) => {
      const models = [...new Set(a.models?.length ? a.models : config.secondOpinionModels)];
      const messages = [
        ...(a.system ? [{ role: "system" as const, content: a.system }] : []),
        { role: "user" as const, content: a.prompt },
      ];
      const results = await Promise.allSettled(
        models.map((model) =>
          client.complete({
            model,
            messages,
            encrypted: a.encrypted,
            reasoningEffort: a.reasoning_effort,
            maxTokens: a.max_tokens ?? 4096,
            timeoutMs: Math.min(config.timeoutMs, 55_000),
          }),
        ),
      );
      const sections = results.map((r, i) =>
        r.status === "fulfilled"
          ? `## ${models[i]}\n\n${completionText(r.value)}`
          : `## ${models[i]}\n\nFailed: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
      );
      const ok = results.filter((r) => r.status === "fulfilled").length;
      const total = results.reduce((s, r) => s + (r.status === "fulfilled" ? (r.value.cost ?? 0) : 0), 0);
      const footer = `${ok}/${models.length} models answered · total cost: $${total.toFixed(6)}`;
      const notice = client.lowBalanceNotice();
      return {
        isError: ok === 0,
        content: [{ type: "text", text: `${sections.join("\n\n---\n\n")}\n\n---\n${footer}${notice ? `\n[${notice}]` : ""}` }],
      };
    },
  );

  server.registerTool(
    "list_models",
    {
      title: "List models",
      description:
        "List Obscurify.ai chat models with their IDs, hosting providers, context window, price per million input/output tokens (USD), " +
        "tool-calling support, TEE end-to-end encryption (`e2ee`), Zero Data Retention tag (`zdr`), and the plan they need " +
        "(any = Pay As You Go and up; casual = Basic or Pro; pro = Pro and up). Filter by name, provider, plan, price, tool, E2EE or ZDR support. Doesn't need an API key.",
      inputSchema: {
        search: z
          .string()
          .optional()
          .describe('Case-insensitive text to match in the model ID, name, or hosting provider, e.g. "claude", "deepseek", "phala", "tee".'),
        plan: z
          .enum(["any", "casual", "pro"])
          .optional()
          .describe("Only models usable on this plan: any (Pay As You Go and up), casual (Basic+), or pro (Pro+)."),
        max_output_price: z.number().optional().describe("Only models whose output price is at most this many USD per million tokens."),
        tools_only: z.boolean().optional().describe("Only models that support tool/function calling."),
        e2ee_only: z.boolean().optional().describe("Only end-to-end encrypted Intel TDX TEE models."),
        zdr_only: z.boolean().optional().describe("Only models carrying the Zero Data Retention tag."),
        sort: z.enum(["id", "price", "context"]).optional().describe("Sort order (default id). price = cheapest output first."),
        limit: z.number().int().min(1).max(500).optional().describe("Max rows (default 60)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (a) => {
      try {
        let models = await client.models();
        const total = models.length;
        if (a.search) {
          const q = a.search.toLowerCase();
          models = models.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.name.toLowerCase().includes(q) ||
              m.providers.some((p) => p.toLowerCase().includes(q)),
          );
        }
        if (a.plan === "any") models = models.filter((m) => m.plan === "any");
        if (a.plan === "casual") models = models.filter((m) => m.plan !== "pro");
        if (a.max_output_price !== undefined) models = models.filter((m) => m.output_per_million <= a.max_output_price!);
        if (a.tools_only) models = models.filter((m) => m.tools);
        if (a.e2ee_only) models = models.filter((m) => m.e2ee);
        if (a.zdr_only) models = models.filter((m) => m.zdr);
        if (a.sort === "price") models = [...models].sort((x, y) => x.output_per_million - y.output_per_million);
        else if (a.sort === "context") models = [...models].sort((x, y) => y.context_length - x.context_length);
        const matched = models.length;
        models = models.slice(0, a.limit ?? 60);
        const fmtProviders = (ps: string[]) => (ps.length <= 2 ? ps.join(", ") : `${ps[0]}, ${ps[1]} +${ps.length - 2}`);
        const rows = models.map(
          (m) =>
            `${m.id} | ${fmtProviders(m.providers)} | ${fmtCtx(m.context_length)} | $${m.input_per_million} | $${m.output_per_million} | ${m.tools ? "yes" : "no"} | ${m.e2ee ? "yes" : "no"} | ${m.zdr ? "yes" : "no"} | ${m.plan}`,
        );
        const head =
          `${matched} of ${total} models match${matched > models.length ? ` (showing ${models.length}; raise limit or narrow the search)` : ""}.\n` +
          "id | providers | context | $/M in | $/M out | tools | e2ee | zdr | plan\n";
        return {
          content: [{ type: "text", text: head + rows.join("\n") }],
          structuredContent: { total, matched, models },
        };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "balance",
    {
      title: "Account balance and plan",
      description:
        "Show the Obscurify.ai account's balance (USD), plan, included credit used this billing period, token usage, " +
        "and whether it can use frontier and uncensored models. Use it before a large batch of calls, or when a call " +
        "fails with a balance (402) or plan (403) error.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const info = await client.account();
        const text =
          `Balance: $${info.balance_usd.toFixed(2)}\n` +
          `Plan: ${info.plan}\n` +
          (info.included_credit_usd > 0
            ? `Included credit used: $${info.included_credit_used_usd.toFixed(2)} of $${info.included_credit_usd.toFixed(2)}\n`
            : "") +
          `Tokens this period: ${info.input_tokens_this_period} in / ${info.output_tokens_this_period} out\n` +
          `Frontier models: ${info.can_use_frontier_models ? "yes" : "no (Basic or higher)"}\n` +
          `Uncensored models: ${info.can_use_uncensored_models ? "yes" : "no (Pro or higher)"}` +
          (info.next_charge_date ? `\nNext charge: ${info.next_charge_date}` : "") +
          (client.lowBalanceNotice() ? `\nWarning: ${client.lowBalanceNotice()}` : "");
        return { content: [{ type: "text", text }], structuredContent: { ...info } };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "privacy_status",
    {
      title: "Privacy and attestation status",
      description:
        "Inspect active Obscurify.ai privacy protections: direct vs unlinkable proxy route, privacy screen mode and " +
        "redaction counts, Tor SOCKS5 / .onion state (with optional live Tor exit verification), Intel TDX TEE attestation " +
        "and receipt stats, and sealed confidential-VM tool status. Doesn't need an API key.",
      inputSchema: {
        check_tor: z
          .boolean()
          .optional()
          .describe("When true and Tor is enabled, verify the live exit IP against check.torproject.org."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (a) => {
      try {
        const st = await client.privacyStatus(Boolean(a.check_tor));
        const lines = [
          `Route: ${st.route}${st.proxy_url ? ` (${st.proxy_url})` : ""}`,
          `Privacy screen: ${st.privacy_screen.enabled ? `${st.privacy_screen.mode} (hidden: ${st.privacy_screen.hidden.secrets} secrets, ${st.privacy_screen.hidden.paths} paths, ${st.privacy_screen.hidden.identity} identity, ${st.privacy_screen.hidden.remotes} remotes)` : "off"}`,
          `Tor (.onion): ${st.tor.enabled ? `on (${st.tor.proxy}, listening=${st.tor.listening})` : "off"}${st.tor.check ? ` · exit=${st.tor.check.isTor ? `Tor (${st.tor.check.ip})` : `NOT TOR (${st.tor.check.error ?? "failed"})`}` : ""}`,
          `TEE E2EE: attested=${st.tee.attested}, sent=${st.tee.sent}, receipts_ok=${st.tee.receiptsOk}, receipts_failed=${st.tee.receiptsFailed}, receipts_unchecked=${st.tee.receiptsUnchecked}${st.tee.lastTcb ? `, tcb=${st.tee.lastTcb}` : ""}${st.tee.stopped ? ` [STOPPED: ${st.tee.stopped}]` : ""}`,
          st.sealed_tools.enabled
            ? `Sealed tools VM: enabled (attested=${st.sealed_tools.attested}, calls=${st.sealed_tools.ok}/${st.sealed_tools.calls}, compose=${st.sealed_tools.compose?.slice(0, 12) ?? "?"})`
            : "Sealed tools VM: disabled",
        ];
        return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: { ...st } };
      } catch (e) {
        return fail(e);
      }
    },
  );

  if (client.sealedTools) {
    const runSealed = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
      try {
        const r = await client.sealedTools!.call(name, args);
        const footer = `[sealed VM TEE verified · compose ${(r.compose ?? "").slice(0, 12)} · cost: $${r.cost}]`;
        return { content: [{ type: "text", text: `${formatOut(r.output)}\n\n${footer}` }] };
      } catch (e) {
        return fail(e);
      }
    };

    server.registerTool(
      "web_search",
      {
        title: "Web search (sealed TEE VM)",
        description:
          "Search the web privately inside Obscurify.ai's attested Intel TDX confidential VM (free; requires an " +
          "unlinkable session or OBSCURIFY_SEALED_SESSION). Arguments are privacy-screened and padded over E2EE.",
        inputSchema: {
          query: z.string().min(1).describe("Search query."),
          max_results: z.number().int().min(1).max(20).optional().describe("Maximum results to return (default 5)."),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      (a) => runSealed("web_search", a),
    );

    server.registerTool(
      "fetch_url",
      {
        title: "Fetch web page (sealed TEE VM)",
        description:
          "Fetch a public URL inside Obscurify.ai's attested Intel TDX confidential VM (free; requires an unlinkable " +
          "session or OBSCURIFY_SEALED_SESSION). Arguments are privacy-screened and padded over E2EE.",
        inputSchema: {
          url: z.string().min(1).describe("HTTP or HTTPS URL to fetch."),
          max_chars: z.number().int().min(100).max(200_000).optional().describe("Optional max character length of extracted text."),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      (a) => runSealed("fetch_url", a),
    );

    server.registerTool(
      "market_search",
      {
        title: "Search paid tools (sealed TEE VM)",
        description:
          "Search Obscurify.ai's paid third-party tool marketplace inside the attested Intel TDX confidential VM (free).",
        inputSchema: {
          query: z.string().min(1).describe("Capability or data source to search for."),
          limit: z.number().int().min(1).max(50).optional().describe("Maximum matches to return."),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      (a) => runSealed("market_search", a),
    );

    server.registerTool(
      "market_inspect",
      {
        title: "Inspect paid tool (sealed TEE VM)",
        description:
          "Inspect a marketplace tool's schema and price inside Obscurify.ai's attested Intel TDX confidential VM (free) before calling market_call.",
        inputSchema: {
          id: z.string().min(1).describe("Tool ID returned by market_search."),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      (a) => runSealed("market_inspect", a),
    );

    server.registerTool(
      "market_call",
      {
        title: "Run paid tool (sealed TEE VM)",
        description:
          "Run a paid third-party marketplace tool inside Obscurify.ai's attested Intel TDX confidential VM, billed " +
          "from a stateless Ed25519 enclave credit lease.",
        inputSchema: {
          id: z.string().min(1).describe("Tool ID from market_search."),
          input: z.record(z.string(), z.unknown()).optional().describe("Input object matching market_inspect schema."),
          max_cost_usd: z.number().positive().optional().describe("Optional maximum cost ceiling in USD for this call."),
        },
        annotations: PAID,
      },
      (a) => runSealed("market_call", a),
    );
  }

  server.registerTool(
    "fund",
    {
      title: "Private blind-voucher funding",
      description:
        "Manage Obscurify.ai blind-signed crypto voucher funding without linking payments to your account. " +
        "Actions: `buy` (create an anonymous crypto order for xmr, btc, lightning, usdc, usdt or eth), `status` " +
        "(inspect open orders and held vouchers), `collect` (mint blind-signed vouchers once paid), and `redeem` " +
        "(credit ready vouchers to OBSCURIFY_API_KEY after the 5-60 min random delay, or pass `now: true` to redeem immediately).",
      inputSchema: {
        action: z.enum(["buy", "status", "collect", "redeem"]).describe("Funding action to perform."),
        amount: z.number().positive().optional().describe("USD amount for `buy` (required for lightning)."),
        method: z.enum(METHODS).optional().describe("Payment method for `buy`: xmr, btc, lightning, usdc, usdt, or eth."),
        order_id: z.string().optional().describe("Optional order ID filter for `collect`."),
        now: z.boolean().optional().describe("For `redeem`: redeem all held vouchers immediately, skipping the 5-60 min privacy delay."),
      },
      annotations: PAID,
    },
    async (a) => {
      try {
        const res = await client.fund({
          action: a.action,
          amount: a.amount,
          method: a.method,
          orderId: a.order_id,
          now: a.now,
        });
        return {
          content: [{ type: "text", text: res.text }],
          structuredContent: typeof res.data === "object" && res.data !== null ? { ...(res.data as Record<string, unknown>) } : { data: res.data },
        };
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
