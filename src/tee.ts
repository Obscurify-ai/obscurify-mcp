import { explainStatus, ObscurifyError } from "./errors.js";
import { loadTeeWasm, type AttestationCheck, type E2eeSessionInstance } from "./tee-wasm.js";

const HEX = /^[0-9a-f]+$/;
const MIN_SEALED_HEX = 2 * (65 + 12 + 16); // sender pubkey (65B) + IV (12B) + GCM tag (16B)
const ALLOWED_SEALED_KEYS = new Set(["model", "messages", "stream", "stream_options", "max_tokens", "reasoning_effort", "temperature"]);
const RECEIPT_POLL_DELAYS_MS = [400, 800, 1200, 1600, 2000, 2500, 3000, 3000];

export function isEncryptedModelName(model: string): boolean {
  const m = model.trim();
  return m.endsWith(":encrypted") || m.startsWith("tee/");
}

export function normalizeEncryptedModel(model: string): string {
  const m = model.trim();
  const base = m.endsWith(":encrypted") ? m.slice(0, -":encrypted".length) : m;
  return m.endsWith(":encrypted") && !base.includes("/") ? `tee/${base}` : base;
}

export function assertSealed(bodyText: string): void {
  if (bodyText.includes("\\")) {
    throw new ObscurifyError("TEE: the sealed request has an escaped character; refusing to send it.");
  }
  const b = JSON.parse(bodyText) as Record<string, unknown>;
  if (!b || typeof b !== "object" || Array.isArray(b)) {
    throw new ObscurifyError("TEE: the sealed request is not a JSON object.");
  }
  for (const k of Object.keys(b)) {
    if (!ALLOWED_SEALED_KEYS.has(k)) {
      throw new ObscurifyError(`TEE: the sealed request has unexpected field "${k}"; refusing to send it.`);
    }
  }
  if (!Array.isArray(b.messages) || !b.messages.length) {
    throw new ObscurifyError("TEE: no messages to send.");
  }
  for (const m of b.messages as Record<string, unknown>[]) {
    const keys = Object.keys(m).sort().join(",");
    if (keys !== "content,role") {
      throw new ObscurifyError(`TEE: a sealed message has fields other than role and content (${keys}); refusing to send it.`);
    }
    if (typeof m.content !== "string" || !HEX.test(m.content) || m.content.length < MIN_SEALED_HEX) {
      throw new ObscurifyError("TEE: a message's content isn't encrypted; refusing to send it.");
    }
  }
}

export interface TeeStats {
  attested: number;
  attestationFailed: number;
  sent: number;
  receiptsOk: number;
  receiptsFailed: number;
  receiptsUnchecked: number;
  lastTcb: string | null;
  lastReleaseCheck: string | null;
  stopped: string | null;
}

export interface TeeMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface TeeCompletionResult {
  model: string;
  content: string;
  reasoning?: string;
  finishReason?: string;
  promptTokens?: number;
  completionTokens?: number;
  cost?: number;
  tee: {
    verified: boolean;
    receiptVerified: boolean;
    receiptId: string;
    tcb?: string;
  };
}

function allowUncheckedRelease(): boolean {
  return process.env.OBSCURIFY_TEE_ALLOW_UNCHECKED_RELEASE === "1";
}

function isFailedCheck(c: AttestationCheck): boolean {
  return c.status !== "pass" && !(c.id === "approved_release" && c.status === "unchecked" && allowUncheckedRelease());
}

export class TeeClient {
  readonly stats: TeeStats = {
    attested: 0,
    attestationFailed: 0,
    sent: 0,
    receiptsOk: 0,
    receiptsFailed: 0,
    receiptsUnchecked: 0,
    lastTcb: null,
    lastReleaseCheck: null,
    stopped: null,
  };

  async complete(opts: {
    origin: string;
    token: string;
    model: string;
    messages: TeeMessage[];
    maxTokens: number;
    reasoningEffort?: string;
    temperature?: number;
    timeoutMs: number;
    userAgent: string;
  }): Promise<TeeCompletionResult> {
    if (this.stats.stopped) {
      throw new ObscurifyError(`Encrypted TEE mode is stopped for this session: ${this.stats.stopped}`);
    }

    const wasm = await loadTeeWasm();
    const origin = opts.origin.replace(/\/+$/, "");
    const model = normalizeEncryptedModel(opts.model);
    const nonce = wasm.newNonce();
    const pccsUrl = `${origin}/tee/pccs`;
    const releaseRpc = process.env.OBSCURIFY_TEE_BASE_RPC?.trim() || `${origin}/tee/release`;
    const authHeader = `Bearer ${opts.token}`;

    // 1. Fetch and verify fresh nonce-bound Intel TDX attestation.
    let attRes: Response;
    try {
      attRes = await fetch(`${origin}/v1/tee/attestation?model=${encodeURIComponent(model)}&nonce=${nonce}`, {
        headers: { Authorization: authHeader, "User-Agent": opts.userAgent },
        signal: AbortSignal.timeout(Math.min(opts.timeoutMs, 120_000)),
      });
    } catch (e) {
      this.stats.attestationFailed++;
      throw new ObscurifyError(`TEE attestation request failed: ${(e as Error).message}`);
    }
    const attText = await attRes.text();
    if (!attRes.ok) {
      this.stats.attestationFailed++;
      throw new ObscurifyError(explainStatus(attRes.status, attText), attRes.status);
    }

    const attReport = await wasm.verifyAttestation(attText, nonce, pccsUrl, releaseRpc);
    const failedAtt = attReport.checks.filter(isFailedCheck);
    if (!attReport.verified || failedAtt.length || !attReport.e2ee_public_key) {
      this.stats.attestationFailed++;
      const hint = failedAtt.some((c) => c.id === "approved_release" && c.status === "unchecked")
        ? " (set OBSCURIFY_TEE_ALLOW_UNCHECKED_RELEASE=1 if the release RPC is unreachable)"
        : "";
      throw new ObscurifyError(
        `TEE attestation for ${model} failed: ${failedAtt.map((c) => `${c.label ?? c.id}: ${c.detail ?? c.status}`).join("; ") || "missing e2ee_public_key"}${hint}`,
      );
    }
    this.stats.attested++;
    this.stats.lastTcb = attReport.tcb_status ?? null;
    this.stats.lastReleaseCheck = attReport.checks.find((c) => c.id === "approved_release")?.status ?? null;

    // 2. Encrypt every message client-side to the enclave's attested secp256k1 public key.
    let session: E2eeSessionInstance | undefined;
    try {
      session = new wasm.E2eeSession();
      const plainReq: Record<string, unknown> = {
        model,
        messages: opts.messages,
        stream: false,
        max_tokens: Math.max(1, Math.trunc(opts.maxTokens)),
      };
      if (opts.reasoningEffort) plainReq.reasoning_effort = opts.reasoningEffort;
      if (opts.temperature !== undefined) plainReq.temperature = opts.temperature;

      const sealed = session.encryptRequest(attReport.e2ee_public_key, JSON.stringify(plainReq));
      assertSealed(sealed.body);

      // 3. Send the encrypted request; verify e2ee route and receipt header.
      let chatRes: Response;
      try {
        chatRes = await fetch(`${origin}/v1/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: authHeader,
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": opts.userAgent,
            "x-client-pub-key": session.publicKey(),
            "x-model-pub-key": attReport.e2ee_public_key,
            "x-signing-algo": "ecdsa",
          },
          body: sealed.body,
          signal: AbortSignal.timeout(opts.timeoutMs),
        });
      } catch (e) {
        const err = e as Error;
        if (err.name === "TimeoutError") {
          throw new ObscurifyError(`TEE request timed out after ${Math.round(opts.timeoutMs / 1000)}s.`);
        }
        throw new ObscurifyError(`Could not reach Obscurify.ai TEE gateway: ${err.message}`);
      }

      const rawBytes = new Uint8Array(await chatRes.arrayBuffer());
      const rawText = new TextDecoder().decode(rawBytes);
      if (!chatRes.ok) {
        throw new ObscurifyError(explainStatus(chatRes.status, rawText), chatRes.status);
      }

      const route = chatRes.headers.get("x-obscurify-tee-route");
      const receiptId = chatRes.headers.get("x-obscurify-tee-receipt");
      if (route !== "e2ee" || !receiptId) {
        throw new ObscurifyError(
          `TEE: reply was not end-to-end encrypted (route=${route ?? "none"}, receipt=${receiptId ?? "none"}); failing closed.`,
        );
      }
      this.stats.sent++;

      // 4. Decrypt completion payload.
      const decryptedJson = session.decryptCompletion(rawText);
      const data = JSON.parse(decryptedJson) as {
        model?: string;
        choices?: { finish_reason?: string; message?: { content?: string | null; reasoning?: string | null; reasoning_content?: string | null } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
      };

      // 5. Fetch signed receipt and verify exact request + reply bytes.
      let receiptText: string | undefined;
      for (let i = 0; i < RECEIPT_POLL_DELAYS_MS.length; i++) {
        try {
          const rr = await fetch(`${origin}/v1/tee/receipts/${encodeURIComponent(receiptId)}?model=${encodeURIComponent(model)}`, {
            headers: { Authorization: authHeader, "User-Agent": opts.userAgent },
            signal: AbortSignal.timeout(30_000),
          });
          if (rr.ok) {
            receiptText = await rr.text();
            break;
          }
          if (rr.status !== 404 && rr.status !== 202) break;
        } catch {
          /* transient fetch error during receipt poll */
        }
        await new Promise((r) => setTimeout(r, RECEIPT_POLL_DELAYS_MS[i]));
      }

      let receiptVerified = false;
      if (receiptText) {
        const rep = await wasm.verifyTeeReply(
          rawBytes,
          receiptText,
          attText,
          nonce,
          pccsUrl,
          releaseRpc,
          new TextEncoder().encode(sealed.plain),
        );
        const failedReceipt = rep.checks.filter(isFailedCheck);
        if (!rep.verified || failedReceipt.length) {
          this.stats.receiptsFailed++;
          const detail = failedReceipt.map((c) => `${c.label ?? c.id}: ${c.detail ?? c.status}`).join("; ") || "verification failed";
          this.stats.stopped = `receipt ${receiptId} failed verification (${detail})`;
          throw new ObscurifyError(`TEE receipt verification failed; stopping encrypted mode for this run (${detail}).`);
        }
        this.stats.receiptsOk++;
        receiptVerified = true;
      } else {
        this.stats.receiptsUnchecked++;
      }

      const choice = data.choices?.[0];
      return {
        model: data.model || model,
        content: choice?.message?.content ?? "",
        reasoning: choice?.message?.reasoning || choice?.message?.reasoning_content || undefined,
        finishReason: choice?.finish_reason,
        promptTokens: data.usage?.prompt_tokens,
        completionTokens: data.usage?.completion_tokens,
        cost: data.usage?.cost,
        tee: {
          verified: true,
          receiptVerified,
          receiptId,
          tcb: attReport.tcb_status,
        },
      };
    } finally {
      session?.free();
    }
  }
}
