import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";

export const WORKSPACE = "/obscured/project";
export const FAKE_HOME = "/obscured/home";
const FAKE = {
  user: "obscured-user",
  host: "obscured-host",
  name: "Obscured User",
  email: "obscured-user@example.invalid",
};

const GENERIC_USERS = new Set([
  "root", "user", "node", "runner", "admin", "ubuntu", "app", "dev", "build", "ci",
  "vagrant", "docker", "nobody", "pi", "main", "test", "max", "mark", "code", "git",
  "web", "ops", "mac", "bin", "sys", "www", "guest", "default", "owner", "local",
  "home", "work", "server", "client",
]);
const GENERIC_HOSTS = new Set([
  "localhost", "host", "server", "desktop", "laptop", "workstation", "work", "home",
  "main", "dev", "box", "node", "linux", "arch", "ubuntu", "debian", "fedora", "mac",
  "macbook", "darwin", "client", "app", "api", "web", "db", "test", "prod", "stage",
  "staging", "local", "default", "machine", "computer", "pc",
]);

const PREFIX = "OBSC_SECRET_";
const SECRET_NAME = /(secret|token|passw(or)?d|passwd|api_?key|apikey|private_?key|access_?key|auth|credential|seed|mnemonic|cookie|session_?key|dsn|database_url|webhook)/i;

const TOKEN_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-(?:ant-|proj-|obs1_)?[A-Za-z0-9_-]{20,}/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bwhsec_[A-Za-z0-9]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bhf_[A-Za-z0-9]{30,}\b/g,
  /\bobv1\.[A-Za-z0-9._-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /(?<=:\/\/[^\s:/@]{1,64}:)[^\s@/]{6,}(?=@)/g,
];
const BEARER_HEADER = /(?<=\bAuthorization\s*:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi;

const SECRET_WORD = "(?:secret|token|passw(?:or)?d|passwd|api_?key|apikey|private_?key|access_?key|auth(?:orization)?|cookie|session_?key|dsn|database_?url|webhook|credential|mnemonic|seed_?phrase)";
const HAS_SECRET_WORD = new RegExp(SECRET_WORD, "i");
const QUOTED = new RegExp(`(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,96}${SECRET_WORD}[A-Za-z0-9_.-]{0,96}["']?\\s*[:=]\\s*(["'\`])([^"'\`\\s]{8,})\\1`, "gi");
const MNEMONIC = new RegExp(`(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,96}(?:mnemonic|seed_?phrase)[A-Za-z0-9_.-]{0,96}["']?\\s*[:=]\\s*(["'\`])([a-z]{2,}(?:\\s+[a-z]{2,}){5,})\\1`, "gi");
const LINE = new RegExp(`^(\\s*(?:export\\s+)?[A-Za-z0-9_.-]{0,96}${SECRET_WORD}[A-Za-z0-9_.-]{0,96}\\s*[:=]\\s*)([^\\s"'\`]{8,})(?:[ \\t]+#.*)?[ \\t]*$`, "gim");

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function looksSecret(value: string, named: boolean): boolean {
  if (value.length < 8 || /OBSC_SECRET_[0-9a-f]{12}/.test(value)) return false;
  if (/^(true|false|null|none|yes|no|on|off|localhost|production|development|staging|test)$/i.test(value)) return false;
  if (/^\d+$/.test(value) && value.length < 12) return false;
  if (/^[./~$]/.test(value)) return false;
  if (/[(){}[\]<>]/.test(value)) return false;
  if (
    /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(value) ||
    /^[a-z]{2,}(?:[A-Z][a-z]{2,}\d*)+$/.test(value) ||
    /^[A-Z][A-Z_]*$/.test(value) ||
    /^[a-z]+$/.test(value)
  ) {
    return false;
  }
  if (/^https?:\/\/[^@\s]*$/.test(value)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(value)).length;
  return named ? classes >= 1 : value.length >= 16 && classes >= 3;
}

export function knownSecrets(env: NodeJS.ProcessEnv, envFiles: string[]): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value && SECRET_NAME.test(name) && looksSecret(value, true)) out.push(value);
  }
  for (const text of envFiles) {
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/);
      if (!m) continue;
      const rawVal = m[2].trim();
      const quoted = rawVal.match(/^(["'])((?:\\.|(?!\1).)*)\1(?:\s+#.*)?$/);
      const value = quoted ? quoted[2] : rawVal.replace(/\s+#.*$/, "").trim();
      if (looksSecret(value, SECRET_NAME.test(m[1]))) out.push(value);
    }
  }
  return out;
}

export interface PrivacyScreenOptions {
  mode: "full" | "tokens-only";
  key: string;
  cwd?: string;
  home?: string;
  user?: string;
  host?: string;
  git?: { name?: string; email?: string };
  remotes?: string[];
  secrets?: string[];
}

export class PrivacyScreen {
  readonly mode: "full" | "tokens-only";
  readonly known: string[];
  readonly hidden = new Map<string, number>();

  private readonly key: string;
  private readonly cwd: string;
  private readonly home: string;
  private readonly back = new Map<string, string>();
  private readonly seen = new Map<string, Set<string>>();
  private readonly remoteSwaps: [string, string, string][] = [];
  private readonly swaps: [string, string, string][] = [];
  private readonly wordSwaps: [RegExp, string, string][] = [];
  private readonly reverse: [string, string][];
  private readonly redactCache = new Map<string, string>();
  private redactCacheChars = 0;

  constructor(opts: PrivacyScreenOptions) {
    this.mode = opts.mode;
    this.key = opts.key;
    this.cwd = (opts.cwd ?? "").length > 1 ? (opts.cwd ?? "").replace(/\/+$/, "") : "";
    this.home = (opts.home ?? "").length > 1 ? (opts.home ?? "").replace(/\/+$/, "") : "";
    this.known = [...new Set(opts.secrets ?? [])].filter((s) => s.length >= 8).sort((a, b) => b.length - a.length);
    for (const s of this.known) this.placeholder(s);

    for (const r of opts.remotes ?? []) {
      if (r && r.length > 6) this.remoteSwaps.push([r, this.placeholder(r), "git remote"]);
    }
    if (opts.git?.email && opts.git.email.includes("@")) this.swaps.push([opts.git.email, FAKE.email, "git email"]);
    if (opts.git?.name && opts.git.name.length >= 3) this.swaps.push([opts.git.name, FAKE.name, "git name"]);

    const wordPairs: [string, string, string][] = [];
    if (opts.host && opts.host.length >= 3 && !GENERIC_HOSTS.has(opts.host.toLowerCase())) {
      wordPairs.push([opts.host, FAKE.host, "host name"]);
    }
    if (opts.user && opts.user.length >= 3 && !GENERIC_USERS.has(opts.user.toLowerCase())) {
      wordPairs.push([opts.user, FAKE.user, "user name"]);
    }
    this.reverse = [...this.swaps, ...wordPairs].map(([r, f]): [string, string] => [f, r]).sort((a, b) => b[0].length - a[0].length);
    this.wordSwaps = wordPairs.map(([r, f, k]) => [new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(r)}(?![A-Za-z0-9_])`, "g"), f, k]);
  }

  private cachePut(k: string, v: string): void {
    if (k.length > 200_000 || this.redactCache.has(k)) return;
    this.redactCache.set(k, v);
    this.redactCacheChars += k.length;
    while (this.redactCache.size > 8192 || this.redactCacheChars > 16_000_000) {
      const oldest = this.redactCache.keys().next().value;
      if (oldest === undefined) break;
      this.redactCache.delete(oldest);
      this.redactCacheChars -= oldest.length;
    }
  }

  private placeholder(secret: string): string {
    const id = createHmac("sha256", this.key).update(secret).digest("hex").slice(0, 12);
    const fake = PREFIX + id;
    if (!this.back.has(fake)) this.back.set(fake, secret);
    return fake;
  }

  private count(kind: string, item: string, enabled = true): void {
    if (!enabled) return;
    let set = this.seen.get(kind);
    if (!set) {
      set = new Set();
      this.seen.set(kind, set);
    }
    set.add(item);
    this.hidden.set(kind, set.size);
  }

  redact(text: string, { count = true }: { count?: boolean } = {}): string {
    if (typeof text !== "string" || text.length < 3) return text;
    if (count) {
      const hit = this.redactCache.get(text);
      if (hit !== undefined) return hit;
    }
    let out = text;
    for (const [real, fake, kind] of this.remoteSwaps) {
      if (out.includes(real)) {
        out = out.split(real).join(fake);
        this.count(kind, real, count);
      }
    }
    for (const s of this.known) {
      if (out.includes(s)) {
        out = out.split(s).join(this.placeholder(s));
        this.count("secret", s, count);
      }
    }
    for (const pattern of TOKEN_PATTERNS) {
      out = out.replace(pattern, (m) => {
        if (m.includes(PREFIX)) return m;
        this.count("secret", m, count);
        return this.placeholder(m);
      });
    }
    out = out.replace(BEARER_HEADER, (m) => {
      if (m.includes(PREFIX)) return m;
      const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(m)).length;
      if (!looksSecret(m, true) && classes < 3) return m;
      this.count("secret", m, count);
      return this.placeholder(m);
    });
    if (HAS_SECRET_WORD.test(out)) {
      out = out.replace(QUOTED, (m, quote: string, value: string) => {
        if (!looksSecret(value, true)) return m;
        this.count("secret", value, count);
        return m.slice(0, m.length - value.length - 1) + this.placeholder(value) + quote;
      });
      out = out.replace(MNEMONIC, (m, quote: string, value: string) => {
        if (value.includes(PREFIX)) return m;
        this.count("secret", value, count);
        return m.slice(0, m.length - value.length - 1) + this.placeholder(value) + quote;
      });
      out = out.replace(LINE, (m, head: string, value: string) => {
        if (!looksSecret(value, true)) return m;
        this.count("secret", value, count);
        return head + this.placeholder(value) + m.slice(head.length + value.length);
      });
    }
    for (const [real, fake, kind] of this.swaps) {
      if (out.includes(real)) {
        out = out.split(real).join(fake);
        this.count(kind, real, count);
      }
    }
    if (this.cwd && out.includes(this.cwd)) {
      out = out.split(this.cwd).join(WORKSPACE);
      this.count("project path", this.cwd, count);
    }
    if (this.home && out.includes(this.home)) {
      out = out.split(this.home).join(FAKE_HOME);
      this.count("home path", this.home, count);
    }
    for (const [re, fake, kind] of this.wordSwaps) {
      out = out.replace(re, (m) => {
        this.count(kind, m, count);
        return fake;
      });
    }
    if (count) {
      this.cachePut(text, out);
      if (out !== text) this.cachePut(out, out);
    }
    return out;
  }

  /** Restore paths and local identity in replies while leaving secrets masked as OBSC_SECRET_*. */
  reveal(text: string): string {
    if (typeof text !== "string" || !/obscured/i.test(text)) return text;
    let out = text;
    if (this.cwd) out = out.split(WORKSPACE).join(this.cwd);
    if (this.home) out = out.split(FAKE_HOME).join(this.home);
    for (const [fake, real] of this.reverse) {
      out = out.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(fake)}(?![A-Za-z0-9_])`, "g"), real);
    }
    return out;
  }

  summary(): { secrets: number; paths: number; identity: number; remotes: number } {
    return {
      secrets: this.hidden.get("secret") ?? 0,
      paths: (this.hidden.get("project path") ?? 0) + (this.hidden.get("home path") ?? 0),
      identity:
        (this.hidden.get("git email") ?? 0) +
        (this.hidden.get("git name") ?? 0) +
        (this.hidden.get("host name") ?? 0) +
        (this.hidden.get("user name") ?? 0),
      remotes: this.hidden.get("git remote") ?? 0,
    };
  }
}

function readGitConfig(cwd: string): { name?: string; email?: string; remotes: string[] } {
  const git = (args: string[]): string => {
    try {
      return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return "";
    }
  };
  const name = git(["config", "--get", "user.name"]) || undefined;
  const email = git(["config", "--get", "user.email"]) || undefined;
  const remoteLines = git(["remote", "-v"]);
  const remotes = new Set<string>();
  for (const line of remoteLines.split(/\r?\n/)) {
    const m = line.match(/^\S+\s+(\S+)\s+\((?:fetch|push)\)$/);
    if (m?.[1]) remotes.add(m[1]);
  }
  return { name, email, remotes: [...remotes] };
}

function readEnvFiles(cwd: string): string[] {
  const out: string[] = [];
  for (const file of [".env", ".env.local", ".env.development", ".env.production", ".env.test"]) {
    const p = join(cwd, file);
    try {
      if (!existsSync(p)) continue;
      const st = statSync(p);
      if (!st.isFile() || st.size > 256 * 1024) continue;
      out.push(readFileSync(p, "utf8"));
    } catch {
      /* unreadable env file */
    }
  }
  return out;
}

export function createPrivacyScreen(mode: "full" | "tokens-only"): PrivacyScreen {
  const key = randomBytes(32).toString("hex");
  if (mode === "tokens-only") {
    return new PrivacyScreen({ mode, key });
  }
  const cwd = process.cwd();
  const home = homedir();
  let user = "";
  try {
    user = userInfo().username;
  } catch {
    user = process.env.USER ?? "";
  }
  const host = hostname();
  const git = readGitConfig(cwd);
  const envFiles = readEnvFiles(cwd);
  const secrets = knownSecrets(process.env, envFiles);
  return new PrivacyScreen({
    mode,
    key,
    cwd,
    home,
    user,
    host,
    git: { name: git.name, email: git.email },
    remotes: git.remotes,
    secrets,
  });
}
