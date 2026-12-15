/**
 * pi-privesc-db — local privesc knowledge lookups for Pi.
 *
 * Backed by a SQLite DB (built by import.py on the tool runtime from
 * GTFOBins, LOLBAS, HackTricks free+cloud, PayloadsAllTheThings, OWASP WSTG):
 *   - gtfobins/lolbas: exact binary lookups (structured tables)
 *   - sections + sections_fts: FTS5/BM25 search over the prose trees
 *
 * The DB lives on the tool runtime (PI_VULN_TOOLS_HOST over SSH, else local).
 * Every tool degrades to a status note instead of failing when the runtime or
 * the DB is missing.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";

const execFileAsync = promisify(execFile);

const DISABLED = !!process.env.PI_PRIVESC_DB_DISABLE;
// Tool runtime: same host convention as pi-vuln-research (kali VM).
const TOOLS_HOST =
  process.env.PI_PRIVESC_TOOLS_HOST?.trim() ||
  process.env.PI_VULN_TOOLS_HOST?.trim() ||
  "";
const DB_REMOTE = "~/.local/share/pi-privesc-db/privesc.db";
const DB_LOCAL = `${process.env.HOME || ""}/.local/share/pi-privesc-db/privesc.db`;

// ---------------------------------------------------------------------------
// Runtime resolution (ssh → local → none), same contract as pi-vuln-research
// ---------------------------------------------------------------------------

export interface DbRuntime {
  mode: "ssh" | "local" | "none";
  host: string;
  /** Run a sqlite3 query; returns parsed JSON rows. */
  query: (sql: string, timeoutMs?: number) => Promise<unknown[]>;
}

let runtimeCache: DbRuntime | null = null;

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function sshAvailable(host: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, "command -v sqlite3 || true"],
      { timeout: 10_000 },
    );
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function localSqlite(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("sh", ["-c", "command -v sqlite3 || true"], { timeout: 5_000 });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function sshQuery(host: string, sql: string, timeoutMs: number): Promise<unknown[]> {
  const remote = `sqlite3 -json ${shQuote(DB_REMOTE)} ${shQuote(sql)}`;
  const { stdout } = await execFileAsync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, remote],
    { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
  );
  const text = stdout.trim();
  if (!text) return [];
  return JSON.parse(text);
}

async function localQuery(sql: string, timeoutMs: number): Promise<unknown[]> {
  const { stdout } = await execFileAsync(
    "sqlite3",
    ["-json", DB_LOCAL, sql],
    { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
  );
  const text = stdout.trim();
  if (!text) return [];
  return JSON.parse(text);
}

export async function dbRuntime(): Promise<DbRuntime> {
  if (runtimeCache && runtimeCache.mode !== "none") return runtimeCache;
  if (TOOLS_HOST && (await sshAvailable(TOOLS_HOST))) {
    runtimeCache = {
      mode: "ssh",
      host: TOOLS_HOST,
      query: (sql, t = 30_000) => sshQuery(TOOLS_HOST, sql, t),
    };
    return runtimeCache;
  }
  if (existsSync(DB_LOCAL) && (await localSqlite())) {
    runtimeCache = { mode: "local", host: "local", query: (sql, t = 30_000) => localQuery(sql, t) };
    return runtimeCache;
  }
  runtimeCache = { mode: "none", host: "", query: async () => [] };
  return runtimeCache;
}

// ---------------------------------------------------------------------------
// Query builders (pure, testable)
// ---------------------------------------------------------------------------

export function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function gtfoSql(binary: string): string {
  return `SELECT binary, yaml, text FROM gtfobins WHERE lower(binary)=lower(${sqlString(binary)}) LIMIT 5`;
}

export function gtfoSuggestSql(prefix: string): string {
  return `SELECT binary FROM gtfobins WHERE lower(binary) LIKE lower(${sqlString(prefix + "%")}) LIMIT 5`;
}

/**
 * Derive lookup candidates for binaries GTFOBins lists under a base name
 * (python3/python2 → python, nodejs variants, …). Exact match first; the
 * agent-facing tool reports which candidate resolved.
 */
export function gtfoCandidates(binary: string): string[] {
  const b = binary.trim();
  if (!b) return [];
  const out: string[] = [];
  const stripped = b.replace(/[0-9]+$/, "");
  if (stripped && stripped !== b) out.push(stripped);
  return out;
}

export function lolbasSql(binary: string): string {
  const stem = binary.replace(/\.exe$/i, "");
  return (
    `SELECT binary, category, yaml, text FROM lolbas ` +
    `WHERE lower(binary) LIKE lower(${sqlString(stem + "%")}) LIMIT 8`
  );
}

// Inside an FTS5 quoted phrase only the double quote itself is special
// (doubled to escape); everything else — umlauts, accents, symbols — is a
// literal. So we strip stray quotes and wrap each token.

/** Turn a user query into a safe FTS5 MATCH expression (quoted tokens, AND-joined). */
export function buildFtsMatch(query: string, mode: "and" | "or" = "and"): string {
  const tokens = query
    .split(/\s+/)
    .map((t) => t.replace(/"+/g, "").trim())
    .filter((t) => /[\p{L}\p{N}]/u.test(t))
    .map((t) => `"${t}"`);
  if (tokens.length === 0) return '""';
  return tokens.join(mode === "or" ? " OR " : " AND ");
}

export function searchSql(
  match: string,
  opts: { source?: string; subtree?: string; limit?: number } = {},
): string {
  const limit = Math.max(1, Math.min(20, opts.limit ?? 6));
  const where: string[] = ["sections_fts MATCH " + sqlString(match)];
  if (opts.source) {
    const sources = opts.source.split(",").map((s) => sqlString(s.trim())).join(", ");
    where.push(`s.source IN (${sources})`);
  }
  if (opts.subtree) {
    where.push(`s.subtree LIKE ${sqlString(opts.subtree + "%")}`);
  }
  return (
    `SELECT s.source, s.path, s.title, s.subtree, ` +
    `snippet(sections_fts, 1, '[', ']', '…', 18) AS snip ` +
    `FROM sections_fts JOIN sections s ON s.id = sections_fts.rowid ` +
    `WHERE ${where.join(" AND ")} ` +
    `ORDER BY bm25(sections_fts) LIMIT ${limit}`
  );
}

/**
 * Decide the effective search mode. AND is strict by design; when a multi-term
 * AND query returns nothing we fall back to OR once (reporting mode_used) so
 * long queries degrade gracefully instead of returning empty.
 */
export function resolveSearchMode(
  requested: "and" | "or",
  rows: unknown[],
): { mode: "and" | "or"; fellBack: boolean } {
  if (requested === "or") return { mode: "or", fellBack: false };
  if (rows.length > 0) return { mode: "and", fellBack: false };
  return { mode: "or", fellBack: true };
}

export function statusSql(): string {
  return (
    `SELECT (SELECT count(*) FROM gtfobins) AS gtfobins, ` +
    `(SELECT count(*) FROM lolbas) AS lolbas, ` +
    `(SELECT count(*) FROM sections) AS sections, ` +
    `(SELECT group_concat(key || '=' || value, ' ') FROM import_meta) AS meta`
  );
}

const MAX_TEXT = 12_000;

/** Parallel-safe querying: busy_timeout + one retry on SQLITE_BUSY/locked. */
export function withBusyTimeout(sql: string): string {
  return `PRAGMA busy_timeout=5000; ${sql}`;
}

export async function safeQuery(
  rt: DbRuntime,
  sql: string,
  attempts = 2,
): Promise<unknown[]> {
  try {
    return await rt.query(withBusyTimeout(sql));
  } catch (e) {
    const msg = String(e);
    if (attempts > 1 && /locked|busy/i.test(msg)) {
      await new Promise((r) => setTimeout(r, 750));
      return safeQuery(rt, sql, attempts - 1);
    }
    throw new Error(`privesc-db query failed: ${msg.slice(0, 200)}`);
  }
}

function truncate(text: string, max = MAX_TEXT): string {
  return text.length > max ? text.slice(0, max) + " …[truncate]" : text;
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

async function runQuery(rt: DbRuntime, sql: string): Promise<unknown[]> {
  return rt.query(sql);
}

export default function piPrivescDbExtension(pi: ExtensionAPI) {
  if (DISABLED) return;

  pi.registerTool({
    name: "gtfo_lookup",
    label: "Privesc DB: GTFOBins",
    description:
      "Look up a Unix binary in the local GTFOBins mirror: sudo/SUID/capability/shell tricks with ready commands. Use after sudo -l or SUID enumeration, before improvising privesc commands.",
    parameters: Type.Object({
      binary: Type.String({ description: "Binary name, e.g. sudo, scp, vim, find" }),
    }),
    async execute(_id, p) {
      const rt = await dbRuntime();
      if (rt.mode === "none") {
        return jsonResult({ ok: false, status: "unavailable", note: "no DB runtime (set PI_PRIVESC_TOOLS_HOST/PI_VULN_TOOLS_HOST or build the DB locally)" });
      }
      try {
        const binary = String(p.binary ?? "").trim();
        let rows = (await safeQuery(rt, gtfoSql(binary))) as Array<{ binary: string; yaml: string; text: string }>;
        let resolvedFrom: string | null = null;
        if (!rows.length) {
          for (const cand of gtfoCandidates(binary)) {
            rows = (await safeQuery(rt, gtfoSql(cand))) as typeof rows;
            if (rows.length) {
              resolvedFrom = cand;
              break;
            }
          }
        }
        if (!rows.length) {
          const suggestions = (await safeQuery(rt, gtfoSuggestSql(binary))) as Array<{ binary: string }>;
          return jsonResult({
            ok: true,
            found: false,
            binary,
            hint: suggestions.length
              ? `not in GTFOBins mirror; close matches: ${suggestions.map((s) => s.binary).join(", ")}`
              : "not in GTFOBins mirror",
          });
        }
        return jsonResult({
          ok: true,
          found: true,
          runtime: `${rt.mode}:${rt.host}`,
          resolved_from: resolvedFrom,
          note: resolvedFrom
            ? `GTFOBins lists this under '${resolvedFrom}' (entry covers the version family)`
            : null,
          results: rows.map((r) => ({ binary: r.binary, yaml: truncate(r.yaml) })),
        });
      } catch (e) {
        return jsonResult({ ok: false, error: String(e).slice(0, 300) });
      }
    },
  });

  pi.registerTool({
    name: "lolbas_lookup",
    label: "Privesc DB: LOLBAS",
    description:
      "Look up a Windows binary in the local LOLBAS mirror: living-off-the-land commands, use cases, MITRE IDs. Use on Windows shells before improvising certutil/bitsadmin-style commands.",
    parameters: Type.Object({
      binary: Type.String({ description: "Windows binary, e.g. certutil, bitsadmin, rundll32 (with or without .exe)" }),
    }),
    async execute(_id, p) {
      const rt = await dbRuntime();
      if (rt.mode === "none") {
        return jsonResult({ ok: false, status: "unavailable", note: "no DB runtime" });
      }
      try {
        const rows = (await safeQuery(rt, lolbasSql(String(p.binary ?? "")))) as Array<{ binary: string; category: string; yaml: string }>;
        if (!rows.length) {
          return jsonResult({ ok: true, found: false, binary: p.binary, hint: "not in LOLBAS mirror" });
        }
        return jsonResult({
          ok: true,
          found: true,
          runtime: `${rt.mode}:${rt.host}`,
          results: rows.map((r) => ({ binary: r.binary, category: r.category, yaml: truncate(r.yaml) })),
        });
      } catch (e) {
        return jsonResult({ ok: false, error: String(e).slice(0, 300) });
      }
    },
  });

  pi.registerTool({
    name: "ht_search",
    label: "Privesc DB: knowledge search",
    description:
      "BM25-ranked search across the local HackTricks (free+cloud), PayloadsAllTheThings, and OWASP WSTG mirrors. Returns section titles + snippets with source/path. Optional source filter (hacktricks,hacktricks-cloud,pata,wstg) and subtree filter (path prefix).",
    parameters: Type.Object({
      query: Type.String({ description: "Search terms, e.g. 'SSTI bypass', 'AD cs privilege'" }),
      source: Type.Optional(Type.String({ description: "comma-separated sources: hacktricks,hacktricks-cloud,pata,wstg (default: all)" })),
      subtree: Type.Optional(Type.String({ description: "path prefix filter at any depth, e.g. 'src/windows-hardening' or 'web security' (matches the subtree field of results)" })),
      mode: Type.Optional(Type.String({ description: "and (default, precise) or or (broad)" })),
      limit: Type.Optional(Type.Number({ description: "max results (default 6, max 20)" })),
    }),
    async execute(_id, p) {
      const rt = await dbRuntime();
      if (rt.mode === "none") {
        return jsonResult({ ok: false, status: "unavailable", note: "no DB runtime" });
      }
      try {
        const requestedMode = p.mode === "or" ? "or" : "and";
      const baseOpts = {
        source: p.source ? String(p.source) : undefined,
        subtree: p.subtree ? String(p.subtree) : undefined,
        limit: p.limit ? Number(p.limit) : undefined,
      };
      let match = buildFtsMatch(String(p.query ?? ""), requestedMode);
      let rows = (await safeQuery(rt, searchSql(match, baseOpts))) as Array<{
        source: string; path: string; title: string; subtree: string; snip: string;
      }>;
      const { mode: effMode, fellBack } = resolveSearchMode(requestedMode, rows);
      if (fellBack) {
        match = buildFtsMatch(String(p.query ?? ""), "or");
        rows = (await safeQuery(rt, searchSql(match, baseOpts))) as typeof rows;
      }
        return jsonResult({
          ok: true,
          query: p.query,
          match,
          mode_used: effMode,
          fell_back_to_or: fellBack,
          count: rows.length,
          runtime: `${rt.mode}:${rt.host}`,
          results: rows.map((r) => ({
            source: r.source,
            title: r.title,
            path: r.path,
            subtree: r.subtree,
            snippet: r.snip,
          })),
        });
      } catch (e) {
        return jsonResult({ ok: false, error: String(e).slice(0, 300) });
      }
    },
  });

  pi.registerTool({
    name: "privesc_db_status",
    label: "Privesc DB: status",
    description: "Row counts and mirror revisions of the local privesc knowledge DB. Use to check freshness before large research runs.",
    parameters: Type.Object({}),
    async execute() {
      const rt = await dbRuntime();
      if (rt.mode === "none") {
        return jsonResult({ ok: false, status: "unavailable", note: "no DB runtime" });
      }
      try {
        const rows = (await safeQuery(rt, statusSql())) as Array<Record<string, string>>;
        return jsonResult({ ok: true, runtime: `${rt.mode}:${rt.host}`, status: rows[0] ?? null });
      } catch (e) {
        return jsonResult({ ok: false, error: String(e).slice(0, 300) });
      }
    },
  });
}