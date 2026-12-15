import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqlString, gtfoSql, gtfoCandidates, gtfoSuggestSql, lolbasSql, buildFtsMatch, searchSql, statusSql, resolveSearchMode, sqliteArgs, sqliteRemoteCommand, parseJsonRows, querySqliteFile } from "./index";

describe("sql builders", () => {
  it("escapes single quotes in string literals", () => {
    expect(sqlString("o'brien")).toBe("'o''brien'");
  });

  it("gtfoSql matches case-insensitively", () => {
    const sql = gtfoSql("SCP");
    expect(sql).toContain("lower(binary)=lower('SCP')");
    expect(sql).toContain("FROM gtfobins");
  });

  it("lolbasSql strips .exe and prefix-matches", () => {
    const sql = lolbasSql("certutil.exe");
    expect(sql).toContain("LIKE lower('certutil%')");
    expect(sql).toContain("FROM lolbas");
  });
});

describe("buildFtsMatch", () => {
  it("quotes tokens and AND-joins by default", () => {
    expect(buildFtsMatch("SSTI bypass")).toBe('"SSTI" AND "bypass"');
  });

  it("OR-joins in or-mode", () => {
    expect(buildFtsMatch("waf bypass", "or")).toBe('"waf" OR "bypass"');
  });

  it("strips FTS5-breaking double quotes but keeps everything else", () => {
    const m = buildFtsMatch('foo"bar (baz)');
    expect(m).toBe('"foobar" AND "(baz)"');
    expect(() => buildFtsMatch('a"b""c')).not.toThrow();
  });

  it("handles empty and symbol-only queries", () => {
    expect(buildFtsMatch("")).toBe('""');
    expect(buildFtsMatch("!!! ???")).toBe('""');
  });

  it("keeps german umlauts", () => {
    expect(buildFtsMatch("Privilégier")).toBe('"Privilégier"');
  });
});

describe("searchSql", () => {
  it("builds ranked query with snippet", () => {
    const sql = searchSql('"SSTI" AND "bypass"');
    expect(sql).toContain("bm25(sections_fts)");
    expect(sql).toContain("snippet(sections_fts");
    expect(sql).toContain("LIMIT 6");
  });

  it("applies source and subtree filters", () => {
    const sql = searchSql('"x"', { source: "hacktricks,pata", subtree: "web security", limit: 3 });
    expect(sql).toContain("s.source IN ('hacktricks', 'pata')");
    expect(sql).toContain("s.subtree LIKE 'web security%'");
    expect(sql).toContain("LIMIT 3");
  });

  it("clamps limit", () => {
    expect(searchSql('"x"', { limit: 999 })).toContain("LIMIT 20");
    expect(searchSql('"x"', { limit: 0 })).toContain("LIMIT 1");
  });
});

describe("statusSql", () => {
  it("covers all tables and meta", () => {
    const sql = statusSql();
    expect(sql).toContain("gtfobins");
    expect(sql).toContain("lolbas");
    expect(sql).toContain("sections");
    expect(sql).toContain("import_meta");
  });
});

describe("resolveSearchMode", () => {
  it("keeps AND when it returned rows", () => {
    expect(resolveSearchMode("and", [{ x: 1 }])).toEqual({ mode: "and", fellBack: false });
  });
  it("falls back to OR when AND returned nothing", () => {
    expect(resolveSearchMode("and", [])).toEqual({ mode: "or", fellBack: true });
  });
  it("never touches an explicit OR request", () => {
    expect(resolveSearchMode("or", [])).toEqual({ mode: "or", fellBack: false });
  });
});

describe("gtfo alias resolution", () => {
  it("strips trailing version digits (python3 → python)", () => {
    expect(gtfoCandidates("python3")).toEqual(["python"]);
    expect(gtfoCandidates("python2")).toEqual(["python"]);
    expect(gtfoCandidates("perl5")).toEqual(["perl"]);
  });
  it("no candidate for plain names", () => {
    expect(gtfoCandidates("scp")).toEqual([]);
    expect(gtfoCandidates("")).toEqual([]);
  });
  it("suggest SQL prefix-matches", () => {
    expect(gtfoSuggestSql("pyt")).toContain("LIKE lower('pyt%')");
  });
});

describe("sqlite invocation", () => {
  it("uses -cmd .timeout instead of a PRAGMA statement (no stdout echo)", () => {
    const args = sqliteArgs("/tmp/x.db", "SELECT 1");
    expect(args).toContain("-cmd");
    expect(args).toContain(".timeout 5000");
    expect(args[args.length - 1]).toBe("SELECT 1");
    // The SQL itself must not carry a pragma whose result would be echoed.
    expect(args[args.length - 1]).not.toContain("PRAGMA");
  });

  it("builds a properly shell-quoted remote command", () => {
    const cmd = sqliteRemoteCommand("/tmp/x.db", "SELECT 'a''b'");
    expect(cmd.startsWith("sqlite3 ")).toBe(true);
    expect(cmd).toContain("'.timeout 5000'");
    expect(cmd).toContain("'/tmp/x.db'");
  });

  it("parseJsonRows tolerates empty, garbage, and stray leading lines", () => {
    expect(parseJsonRows("")).toEqual([]);
    expect(parseJsonRows("not json")).toEqual([]);
    expect(parseJsonRows('[{"binary":"scp"}]')).toEqual([{ binary: "scp" }]);
    // Legacy poisoned output shape: pragma echo line before the real array.
    expect(parseJsonRows('[{"timeout":5000}]\n[{"binary":"scp"}]')).toEqual([{ timeout: 5000 }]);
  });
});

describe("querySqliteFile integration (real sqlite3 CLI)", () => {
  it("returns clean JSON rows without pragma echoes", async () => {
    let sqlite3: string;
    try {
      sqlite3 = execFileSync("sh", ["-c", "command -v sqlite3"]).toString().trim();
    } catch {
      return; // no sqlite3 on this host — skip
    }
    if (!sqlite3) return;
    const dir = mkdtempSync(join(tmpdir(), "privesc-it-"));
    const db = join(dir, "t.db");
    try {
      execFileSync(sqlite3, [db, "CREATE TABLE t(binary TEXT, yaml TEXT); INSERT INTO t VALUES ('python', 'x: 1');"]);
      const rows = (await querySqliteFile(db, "SELECT binary, yaml FROM t WHERE binary='python'")) as Array<Record<string, string>>;
      expect(rows).toEqual([{ binary: "python", yaml: "x: 1" }]);
      const empty = await querySqliteFile(db, "SELECT binary FROM t WHERE binary='nope'");
      expect(empty).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});