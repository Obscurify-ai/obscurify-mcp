import { readFileSync } from "node:fs";

export interface AttestationCheck {
  id: string;
  label?: string;
  status: string;
  detail?: string;
}

export interface VerifyReport {
  verified: boolean;
  checks: AttestationCheck[];
  e2ee_public_key?: string;
  compose_hash?: string;
  boot_digest?: string;
  tcb_status?: string;
  source_commit?: string;
  receipt_id?: string;
  upstream_model?: string;
}

export interface SealedRequest {
  body: string;
  plain: string;
}

export interface E2eeSessionInstance {
  publicKey(): string;
  secret(): string;
  encryptRequest(modelKeyHex: string, requestJson: string): SealedRequest;
  decryptEvent(event: Uint8Array): Uint8Array;
  decryptCompletion(json: string): string;
  free(): void;
}

export interface TeeVerifyModule {
  E2eeSession: new () => E2eeSessionInstance;
  newNonce(): string;
  verifyAttestation(
    attestationJson: string,
    nonce: string,
    pccsUrl?: string | null,
    baseRpcUrl?: string | null,
    expectedBoot?: string | null,
  ): Promise<VerifyReport>;
  verifyTeeReply(
    body: Uint8Array | number[],
    receiptJson: string,
    attestationJson: string,
    nonce: string,
    pccsUrl?: string | null,
    baseRpcUrl?: string | null,
    request?: Uint8Array | number[] | null,
  ): Promise<VerifyReport>;
}

let loaded: Promise<TeeVerifyModule> | undefined;

export function loadTeeWasm(): Promise<TeeVerifyModule> {
  if (!loaded) {
    loaded = (async () => {
      const modUrl = new URL("../vendor/tee-verify/tee_verify.js", import.meta.url).href;
      const wasmBytes = readFileSync(new URL("../vendor/tee-verify/tee_verify_bg.wasm", import.meta.url));
      const mod = (await import(modUrl)) as TeeVerifyModule & {
        default: (arg: { module_or_path: Buffer }) => Promise<unknown>;
      };
      await mod.default({ module_or_path: wasmBytes });
      return mod;
    })().catch((err) => {
      loaded = undefined;
      throw err;
    });
  }
  return loaded;
}
