import { connect } from "node:net";
import { fetch as undiciFetch, Socks5ProxyAgent, type Dispatcher } from "undici";

export const ONION = "obscurizgk4wr5bg5fatq5tedqszcjrbgkot6qw7tnip74bakp6oztid.onion";
export const ONION_ORIGIN = `http://${ONION}`;
export const DEFAULT_TOR_PROXY = "socks5://127.0.0.1:9050";
export const TOR_PROXY_PORT = Number(process.env.OBSCURIFY_TOR_PROXY_PORT || 18898);

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\]|::1)$/;

export function isLoopback(url: string): boolean {
  try {
    return LOOPBACK.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function viaOnion(url: string): string {
  const u = new URL(url);
  if (u.hostname !== "obscurify.ai" && u.hostname !== "www.obscurify.ai") return url;
  return `${ONION_ORIGIN}${u.pathname}${u.search}`;
}

export function torListening(proxyUrl: string, ms = 1500): Promise<boolean> {
  let u: URL;
  try {
    u = new URL(proxyUrl);
  } catch {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const s = connect({ host: u.hostname, port: Number(u.port || 9050) });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(ms, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

let cachedDispatcher: { url: string; agent: Socks5ProxyAgent } | undefined;

export function torDispatcher(proxyUrl: string): Dispatcher {
  if (cachedDispatcher?.url === proxyUrl) return cachedDispatcher.agent;
  const origEmit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const msg = typeof warning === "string" ? warning : warning?.message ?? "";
    if (msg.includes("SOCKS5")) return;
    return (origEmit as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    cachedDispatcher = {
      url: proxyUrl,
      agent: new Socks5ProxyAgent(proxyUrl.replace(/^socks5h:/i, "socks5:")),
    };
  } finally {
    process.emitWarning = origEmit;
  }
  return cachedDispatcher.agent;
}

let installedProxyUrl: string | undefined;
let origFetch: typeof globalThis.fetch | undefined;

export function installTorFetch(proxyUrl: string): void {
  if (installedProxyUrl === proxyUrl) return;
  const baseFetch = origFetch ?? globalThis.fetch.bind(globalThis);
  if (!origFetch) origFetch = baseFetch;
  const dispatcher = torDispatcher(proxyUrl);

  const wrapped: typeof globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (isLoopback(rawUrl)) {
      return baseFetch(input, init);
    }

    const rewritten = viaOnion(rawUrl);
    const reqHeaders = new globalThis.Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) {
      new globalThis.Headers(init.headers).forEach((v, k) => reqHeaders.set(k, v));
    }
    const headers: Record<string, string> = {};
    reqHeaders.forEach((v, k) => {
      headers[k] = v;
    });

    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    let body = init?.body;
    if (body === undefined && input instanceof Request && input.body !== null) {
      body = Buffer.from(await input.arrayBuffer());
    }
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    let res;
    try {
      res = await undiciFetch(rewritten, {
        method,
        headers,
        body: body as Parameters<typeof undiciFetch>[1] extends infer O ? (O extends { body?: infer B } ? B : never) : never,
        signal: signal as AbortSignal | undefined,
        dispatcher,
      });
    } catch (e) {
      const err = e as Error & { cause?: { message?: string } };
      throw new Error(`Tor request failed (${err.cause?.message ?? err.message})`, { cause: e });
    }

    const noBody = res.status === 204 || res.status === 205 || res.status === 304;
    const buf = noBody ? null : await res.arrayBuffer();
    const outHeaders = new globalThis.Headers();
    res.headers.forEach((v, k) => outHeaders.append(k, v));
    return new globalThis.Response(buf, {
      status: res.status,
      statusText: res.statusText,
      headers: outHeaders,
    });
  };

  globalThis.fetch = wrapped;
  installedProxyUrl = proxyUrl;
}

export async function torCheck(): Promise<{ isTor: boolean; ip?: string; error?: string }> {
  try {
    const r = await fetch("https://check.torproject.org/api/ip", { signal: AbortSignal.timeout(45_000) });
    const j = (await r.json()) as { IsTor?: boolean; IP?: string };
    return { isTor: Boolean(j.IsTor), ip: j.IP };
  } catch (e) {
    const err = e as Error & { cause?: { message?: string } };
    return { isTor: false, error: err.cause?.message ?? err.message };
  }
}
