/**
 * pi-vuln-research — structured vulnerability research for Pi.
 *
 * Three tools:
 *   vuln_lookup   NVD API 2.0 + CISA KEV cross-check, JSON-cached
 *   poc_search    Exploit-DB (searchsploit) + nuclei templates on the tool
 *                 runtime (PI_VULN_TOOLS_HOST, SSH) with graceful fallbacks
 *   scan_to_cpe   parse nmap -oX output into fingerprint candidates
 *
 * Design rule: the offensive tool runtime (searchsploit/nuclei/nmap) lives on
 * a separate box (kali VM or container). The extension reaches it over SSH
 * when PI_VULN_TOOLS_HOST is set, falls back to locally installed tools, and
 * degrades to "source unavailable" notes instead of failing when neither is
 * present. NVD/KEV are plain HTTPS and work everywhere; NVD_API_KEY (optional)
 * lifts the anonymous rate limit from 5 to 50 requests/30s.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir, tmpdir } from "node:os";

const execFileAsync = promisify(execFile);

const DISABLED = !!process.env.PI_VULN_RESEARCH_DISABLE;
const NVD_API_KEY = process.env.NVD_API_KEY?.trim() || "";
// Resolved at call time, not import time: the extension host may set
// PI_VULN_TOOLS_HOST after the module is loaded, and tests need to flip it
// per case. (Previously a module const frozen at import — tests on a machine
// with the env set could not exercise the no-runtime path.)
function toolsHost(): string {
  return process.env.PI_VULN_TOOLS_HOST?.trim() || "";
}
const NVD_BASE = "https://services.nvd.nist.gov/rest/json/cves/2.0";
const KEV_URL =
  "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";

function cacheDir(): string {
  return (
    process.env.PI_VULN_CACHE_DIR?.trim() ||
    join(homedir(), ".cache", "pi-vuln-research")
  );
}

interface CacheEntry<T> {
  at: string;
  ttl_hours: number;
  value: T;
}

function cacheGet<T>(key: string, ttlHours: number): T | null {
  try {
    const file = join(cacheDir(), `${key}.json`);
    if (!existsSync(file)) return null;
    const entry = JSON.parse(readFileSync(file, "utf8")) as CacheEntry<T>;
    const ageHours = (Date.now() - Date.parse(entry.at)) / 3600_000;
    if (ageHours > entry.ttl_hours) return null;
    return entry.value;
  } catch {
    return null;
  }
}

function cacheSet<T>(key: string, value: T, ttlHours: number): void {
  try {
    const dir = cacheDir();
    mkdirSync(dir, { recursive: true });
    const entry: CacheEntry<T> = { at: new Date().toISOString(), ttl_hours: ttlHours, value };
    writeFileSync(join(dir, `${key}.json`), JSON.stringify(entry));
  } catch {
    // Cache is best-effort.
  }
}

// ---------------------------------------------------------------------------
// NVD
// ---------------------------------------------------------------------------

export interface NvdCve {
  id: string;
  published: string;
  lastModified: string;
  description: string;
  cvss: { version: string; score: number | null; vector: string | null } | null;
  cpeMatch: string[];
}

export function extractCves(nvdResponse: unknown): NvdCve[] {
  const vulns = (nvdResponse as { vulnerabilities?: unknown[] })?.vulnerabilities;
  if (!Array.isArray(vulns)) return [];
  return vulns.flatMap((wrapper) => {
    const c = (wrapper as { cve?: Record<string, unknown> })?.cve;
    if (!c || !c.id) return [];
    const desc =
      (c.descriptions as Array<{ lang: string; value: string }>)?.find(
        (d) => d.lang === "en",
      )?.value ?? "";
    const metrics = c.metrics as Record<string, unknown> | undefined;
    let cvss: NvdCve["cvss"] = null;
    for (const [key, version] of [
      ["cvssMetricV40", "4.0"],
      ["cvssMetricV31", "3.1"],
      ["cvssMetricV30", "3.0"],
      ["cvssMetricV2", "2.0"],
    ] as const) {
      const arr = metrics?.[key] as Array<Record<string, any>> | undefined;
      const first = arr?.[0];
      const data = first?.[key === "cvssMetricV2" ? "cvssData" : "cvssData"];
      if (data) {
        cvss = {
          version,
          score: typeof data.baseScore === "number" ? data.baseScore : null,
          vector: typeof data.vectorString === "string" ? data.vectorString : null,
        };
        break;
      }
    }
    const cpes: string[] = [];
    for (const node of (c.configurations as unknown[] | undefined) ?? []) {
      for (const n of JSON.stringify(node ?? "").match(/cpe:2\.3:[a-z]:[^"]+/g) ?? []) {
        if (!cpes.includes(n)) cpes.push(n);
      }
    }
    return [{
      id: String(c.id ?? ""),
      published: String(c.published ?? ""),
      lastModified: String(c.lastModified ?? ""),
      description: desc.slice(0, 400),
      cvss,
      cpeMatch: cpes.slice(0, 6),
    }];
  });
}

export async function nvdSearch(query: string, signal?: AbortSignal): Promise<unknown> {
  const url = `${NVD_BASE}?keywordSearch=${encodeURIComponent(query)}&resultsPerPage=20`;
  const headers: Record<string, string> = { "User-Agent": "pi-vuln-research/0.1" };
  if (NVD_API_KEY) headers.apiKey = NVD_API_KEY;
  const res = await fetch(url, { headers, signal });
  if (!res.ok) throw new Error(`NVD HTTP ${res.status}`);
  return res.json();
}

export async function nvdByCve(cveId: string, signal?: AbortSignal): Promise<unknown> {
  const url = `${NVD_BASE}?cveId=${encodeURIComponent(cveId)}`;
  const headers: Record<string, string> = { "User-Agent": "pi-vuln-research/0.1" };
  if (NVD_API_KEY) headers.apiKey = NVD_API_KEY;
  const res = await fetch(url, { headers, signal });
  if (res.status === 404) return { vulnerabilities: [], notFound: true };
  if (!res.ok) throw new Error(`NVD HTTP ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// CISA KEV
// ---------------------------------------------------------------------------

export async function kevCatalog(signal?: AbortSignal): Promise<Set<string>> {
  const cached = cacheGet<string[]>("kev", 24);
  if (cached) return new Set(cached);
  const res = await fetch(KEV_URL, { signal });
  if (!res.ok) throw new Error(`KEV HTTP ${res.status}`);
  const data = (await res.json()) as { vulnerabilities?: Array<{ cveID: string }> };
  const ids = (data.vulnerabilities ?? []).map((v) => v.cveID);
  cacheSet("kev", ids, 24);
  return new Set(ids);
}

// ---------------------------------------------------------------------------
// Tool runtime (searchsploit / nuclei) over SSH or locally
// ---------------------------------------------------------------------------

export interface ToolRuntime {
  mode: "ssh" | "local" | "none";
  host: string;
  run: (argv: string[], timeoutMs?: number) => Promise<{ stdout: string; stderr: string }>;
  has: (tool: string) => Promise<boolean>;
}

let runtimeProbe: { mode: ToolRuntime["mode"]; host: string } | null = null;

export async function toolRuntime(): Promise<ToolRuntime> {
  if (runtimeProbe && runtimeProbe.mode !== "none") {
    const host = runtimeProbe.host;
    return {
      mode: runtimeProbe.mode,
      host,
      run: (argv, timeoutMs = 30_000) => runRemote(host, argv, timeoutMs),
      has: (tool) => hasTool(host, tool),
    };
  }
  if (toolsHost()) {
    const host = toolsHost();
    // Probe once; cache the verdict for the session.
    const ok = await sshProbe(host);
    runtimeProbe = { mode: ok ? "ssh" : "none", host };
    if (ok) {
      return {
        mode: "ssh",
        host,
        run: (argv, timeoutMs = 30_000) => runRemote(host, argv, timeoutMs),
        has: (tool) => hasTool(host, tool),
      };
    }
  }
  // Fallback: local tools (e.g. when the extension runs directly on kali).
  const localOk = await localProbe();
  runtimeProbe = { mode: localOk ? "local" : "none", host: "local" };
  return {
    mode: localOk ? "local" : "none",
    host: "local",
    run: (argv, timeoutMs = 30_000) => runLocal(argv, timeoutMs),
    has: (tool) => hasToolLocal(tool),
  };
}

async function sshProbe(host: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, "command -v searchsploit || command -v nuclei || true"],
      { timeout: 10_000 },
    );
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function localProbe(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("sh", ["-c", "command -v searchsploit || command -v nuclei || true"], { timeout: 5_000 });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function runRemote(host: string, argv: string[], timeoutMs: number) {
  // shell-quote each argument conservatively for the remote shell
  const quoted = argv.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
  const { stdout, stderr } = await execFileAsync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, quoted],
    { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
  );
  return { stdout: String(stdout), stderr: String(stderr) };
}

async function runLocal(argv: string[], timeoutMs: number) {
  const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
}

async function hasTool(host: string, tool: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, `command -v ${tool} || true`],
      { timeout: 10_000 },
    );
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function hasToolLocal(tool: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("sh", ["-c", `command -v ${tool} || true`], { timeout: 5_000 });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// poc_search
// ---------------------------------------------------------------------------

export interface PocSourceResult {
  source: string;
  status: "ok" | "empty" | "unavailable" | "error";
  note?: string;
  hits: string[];
}

/** Strip ANSI/CSI/OSC escape sequences (searchsploit color output etc.). */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "");
}

export async function pocSearch(cveOrProduct: string, kind: "cve" | "product"): Promise<{
  runtime: string;
  sources: PocSourceResult[];
}> {
  const rt = await toolRuntime();
  const sources: PocSourceResult[] = [];

  // 1. Exploit-DB via searchsploit
  if (rt.mode === "none") {
    sources.push({
      source: "exploit-db",
      status: "unavailable",
      note: "no tool runtime (set PI_VULN_TOOLS_HOST or install searchsploit locally)",
      hits: [],
    });
  } else if (await rt.has("searchsploit")) {
    try {
      const isCveQuery = /^CVE-\d{4}-\d{4,}$/i.test(cveOrProduct);
      const parse = (out: string): string[] =>
        stripAnsi(out)
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l && l.includes("|") && !l.includes("Exploit Title") && !/^-+$/.test(l));
      let stdout = "";
      let hits: string[] = [];
      if (isCveQuery) {
        // Exploit-DB indexes CVEs best via --cve; plain term search often misses.
        ({ stdout } = await rt.run(["searchsploit", "--cve", cveOrProduct], 30_000));
        hits = parse(stdout);
        if (!hits.length) {
          ({ stdout } = await rt.run(["searchsploit", cveOrProduct], 30_000));
          hits = parse(stdout);
        }
      } else {
        ({ stdout } = await rt.run(["searchsploit", cveOrProduct], 30_000));
        hits = parse(stdout);
      }
      sources.push({ source: "exploit-db", status: hits.length ? "ok" : "empty", hits: hits.slice(0, 30) });
    } catch (e) {
      sources.push({ source: "exploit-db", status: "error", note: String(e).slice(0, 200), hits: [] });
    }
  } else {
    sources.push({ source: "exploit-db", status: "unavailable", note: "searchsploit not installed on runtime", hits: [] });
  }

  // 2. nuclei templates (grep by CVE id when known)
  if (rt.mode !== "none" && (await rt.has("nuclei"))) {
    try {
      const dirCheck = await rt.run(["sh", "-c", "test -d ~/nuclei-templates && echo yes || echo no"], 10_000);
      if (!dirCheck.stdout.includes("yes")) {
        sources.push({
          source: "nuclei-templates",
          status: "unavailable",
          note: "~/nuclei-templates missing on runtime (git clone projectdiscovery/nuclei-templates or nuclei -update-templates)",
          hits: [],
        });
      } else {
        // Product queries: grep only the leading token — versions don't appear
        // in template filenames/ids and would zero out every match.
        const needle = (kind === "product" ? cveOrProduct.split(/\s+/)[0] : cveOrProduct)
          .replace(/["`$\\]/g, "");
        const { stdout } = await rt.run(
          ["sh", "-c", `grep -rl -- "${needle}" ~/nuclei-templates 2>/dev/null | head -20 || true`],
          60_000,
        );
        const hits = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
        sources.push({ source: "nuclei-templates", status: hits.length ? "ok" : "empty", hits: hits.slice(0, 20) });
      }
    } catch (e) {
      sources.push({ source: "nuclei-templates", status: "error", note: String(e).slice(0, 200), hits: [] });
    }
  } else if (rt.mode !== "none") {
    sources.push({ source: "nuclei-templates", status: "unavailable", note: "nuclei not installed on runtime", hits: [] });
  }

  // 3. GitHub PoC repositories via gh (needs gh auth on the tool runtime)
  if (rt.mode !== "none" && (await rt.has("gh"))) {
    try {
      const { stdout } = await rt.run(
        ["gh", "search", "repos", cveOrProduct, "--limit", "10", "--json", "fullName,description"],
        30_000,
      );
      let hits: string[] = [];
      try {
        const arr = JSON.parse(stdout) as Array<{ fullName?: string; description?: string }>;
        if (Array.isArray(arr)) {
          hits = arr.map((j) =>
            `${j.fullName ?? "?"}${j.description ? ` — ${String(j.description).slice(0, 100)}` : ""}`,
          );
        }
      } catch {
        hits = stdout.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => l.slice(0, 140));
      }
      sources.push({ source: "github", status: hits.length ? "ok" : "empty", hits: hits.slice(0, 15) });
    } catch (e) {
      sources.push({ source: "github", status: "error", note: String(e).slice(0, 200), hits: [] });
    }
  } else if (rt.mode !== "none") {
    sources.push({ source: "github", status: "unavailable", note: "gh not installed on runtime", hits: [] });
  }

  return { runtime: `${rt.mode}${rt.mode === "ssh" ? `:${rt.host}` : ""}`, sources };
}

// ---------------------------------------------------------------------------
// scan_to_cpe (nmap XML parsing)
// ---------------------------------------------------------------------------

export interface NmapServiceFinding {
  port: number;
  protocol: string;
  state: string;
  service: string;
  product: string;
  version: string;
  extrainfo: string;
}

export function parseNmapXml(xml: string): NmapServiceFinding[] {
  const out: NmapServiceFinding[] = [];
  const portRe = /<port\s+protocol="(\w+)"\s+portid="(\d+)"[^>]*>[\s\S]*?<\/port>|<port\s+protocol="(\w+)"\s+portid="(\d+)"/g;
  // Robust-enough approach: split on <port ...> blocks.
  const blocks = xml.split(/<port\s/).slice(1);
  for (const block of blocks) {
    const proto = /protocol="(\w+)"/.exec(block)?.[1] ?? "";
    const portId = /portid="(\d+)"/.exec(block)?.[1] ?? "";
    const state = /state="(\w+)"/.exec(block)?.[1] ?? "";
    if (!portId || state !== "open") continue;
    const svc = /<service\s+([^>]*)\/?>/.exec(block)?.[1] ?? "";
    const attr = (name: string): string => {
      const m = new RegExp(`${name}="([^"]*)"`).exec(svc);
      return m ? m[1] : "";
    };
    out.push({
      port: Number(portId),
      protocol: proto,
      state,
      service: attr("name"),
      product: attr("product"),
      version: attr("version"),
      extrainfo: attr("extrainfo"),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Extension wiring
// ---------------------------------------------------------------------------

function jsonResult(obj: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }],
    details: {},
  };
}

export default function piVulnResearchExtension(pi: ExtensionAPI) {
  if (DISABLED) return;

  pi.registerTool({
    name: "vuln_lookup",
    label: "Vuln research: lookup",
    description:
      "Structured vulnerability lookup. By CVE id (cve_id) or by product (product + optional version). Queries NVD API 2.0, cross-checks CISA KEV, returns CVSS, descriptions, CPE matches, and a 24h cache. Use this instead of generic web search for version→CVE mapping.",
    parameters: Type.Object({
      cve_id: Type.Optional(Type.String({ description: "Exact CVE id, e.g. CVE-2026-142748" })),
      product: Type.Optional(Type.String({ description: "Product name to search, e.g. 'vsftpd' or 'IIS 10'" })),
      version: Type.Optional(Type.String({ description: "Optional version hint appended to the product query" })),
    }),
    async execute(_id, p) {
      try {
        const cveId = String(p.cve_id ?? "").trim();
        const product = String(p.product ?? "").trim();
        const version = String(p.version ?? "").trim();
        if (!cveId && !product) {
          return jsonResult({ ok: false, error: "cve_id or product is required" });
        }
        let raw: unknown;
        let cacheKey: string;
        if (cveId) {
          cacheKey = `nvd-cve-${cveId}`;
          const hit = cacheGet<unknown>(cacheKey, 24 * 7);
          if (hit) {
            raw = hit;
          } else {
            raw = await nvdByCve(cveId);
            cacheSet(cacheKey, raw, 24 * 7);
          }
        } else {
          const query = version ? `${product} ${version}` : product;
          cacheKey = `nvd-kw-${query.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
          const hit = cacheGet<unknown>(cacheKey, 24);
          if (hit) {
            raw = hit;
          } else {
            raw = await nvdSearch(query);
            cacheSet(cacheKey, raw, 24);
          }
        }
        const cves = extractCves(raw);
        let kev = new Set<string>();
        let kevNote: string | undefined;
        try {
          kev = await kevCatalog();
        } catch (e) {
          kevNote = `KEV unavailable: ${String(e).slice(0, 120)}`;
        }
        return jsonResult({
          ok: true,
          query: cveId || (version ? `${product} ${version}` : product),
          count: cves.length,
          kev_available: kev.size > 0,
          kev_note: kevNote,
          results: cves.map((c) => ({
            ...c,
            in_kev: kev.has(c.id),
          })),
        });
      } catch (e) {
        return jsonResult({ ok: false, error: String(e).slice(0, 300) });
      }
    },
  });

  pi.registerTool({
    name: "poc_search",
    label: "Vuln research: PoC search",
    description:
      "Search for proofs of concept: Exploit-DB (searchsploit) and nuclei templates on the tool runtime (PI_VULN_TOOLS_HOST over SSH, else local). Returns per-source status so a missing tool degrades to a note instead of an error.",
    parameters: Type.Object({
      query: Type.String({ description: "CVE id (recommended) or product keyword" }),
      kind: Type.Optional(Type.String({ description: "cve | product (default: auto-detect)" })),
    }),
    async execute(_id, p) {
      try {
        const query = String(p.query ?? "").trim();
        if (!query) return jsonResult({ ok: false, error: "query is required" });
        const kindRaw = String(p.kind ?? "auto");
        const kind: "cve" | "product" =
          kindRaw === "cve" || kindRaw === "product"
            ? kindRaw
            : /^CVE-\d{4}-\d{4,}$/i.test(query)
              ? "cve"
              : "product";
        const result = await pocSearch(query, kind);
        return jsonResult({ ok: true, ...result });
      } catch (e) {
        return jsonResult({ ok: false, error: String(e).slice(0, 300) });
      }
    },
  });

  pi.registerTool({
    name: "scan_to_cpe",
    label: "Vuln research: nmap fingerprint",
    description:
      "Parse an nmap -oX XML file (local path or on the tool runtime) into open-service fingerprint candidates: port, service, product, version. Feed interesting rows into vuln_lookup.",
    parameters: Type.Object({
      xml_path: Type.String({ description: "Path to nmap XML on this host or on the tool runtime" }),
      host_label: Type.Optional(Type.String({ description: "Label of the scanned target for the report" })),
    }),
    async execute(_id, p) {
      try {
        const xmlPath = String(p.xml_path ?? "").trim();
        if (!xmlPath) return jsonResult({ ok: false, error: "xml_path is required" });
        let xml: string;
        const rt = await toolRuntime();
        if (existsSync(xmlPath)) {
          xml = readFileSync(xmlPath, "utf8");
        } else if (rt.mode === "ssh") {
          const { stdout } = await rt.run(["cat", xmlPath], 15_000);
          xml = stdout;
          if (!xml.trim()) {
            throw new Error(`xml_path not found on tool runtime ${rt.host}: ${xmlPath} (also not on the agent host)`);
          }
        } else {
          return jsonResult({
            ok: false,
            error: `xml_path ${xmlPath} exists neither on the agent host nor on a tool runtime — nmap -oX output lives where nmap ran; set PI_VULN_TOOLS_HOST or pass the runtime path`,
          });
        }
        const findings = parseNmapXml(xml);
        return jsonResult({
          ok: true,
          host_label: p.host_label ?? null,
          open_services: findings.length,
          findings,
          hint: "feed product+version rows into vuln_lookup",
        });
      } catch (e) {
        return jsonResult({ ok: false, error: String(e).slice(0, 300) });
      }
    },
  });
}