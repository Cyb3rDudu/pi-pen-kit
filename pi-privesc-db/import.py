#!/usr/bin/env python3
"""
pi-privesc-db import: build/refresh the local SQLite knowledge DB from the
privesc-refs mirrors on this host.

Sources:
  gtfobins/        GTFOBins.github.io  (_gtfobins/<binary>, YAML, no extension)
  lolbas/          LOLBAS              (yml/<Category>/<Binary>.yml)
  hacktricks/      carlospolop/hacktricks (markdown tree)
  hacktricks-cloud carlospolop/hacktricks-cloud (markdown tree)
  pata/            PayloadsAllTheThings (markdown tree)
  wstg/            OWASP WSTG           (markdown tree)

Outputs ~/.local/share/pi-privesc-db/privesc.db with:
  gtfobins(binary PK, yaml, text)
  lolbas(binary, category, yaml, text, PK(binary, category))
  sections(id, source, path, title, subtree, body)
  sections_fts  (FTS5 external-content over sections.title/body)
  import_meta(key, value)

Idempotent: full rebuild on every run.
"""

import os
import re
import sqlite3
import subprocess
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent
DB_PATH = Path.home() / ".local" / "share" / "pi-privesc-db" / "privesc.db"
PROSE_SOURCES = {
    "hacktricks": ROOT / "hacktricks",
    "hacktricks-cloud": ROOT / "hacktricks-cloud",
    "pata": ROOT / "pata",
    "wstg": ROOT / "wstg",
}
SKIP_DIRS = {".git", ".github", "node_modules", "vendor", "_site", ".obsidian"}
MAX_MD_BYTES = 2_000_000
MAX_SECTION_BODY = 32_768
HEADING_RE = re.compile(r"^(#{1,4})\s+(.*)$")


def log(msg: str) -> None:
    print(f"[import] {msg}", flush=True)


def open_db() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB_PATH)
    con.execute("PRAGMA journal_mode=WAL")
    return con


def schema(con: sqlite3.Connection) -> None:
    con.executescript(
        """
        DROP TABLE IF EXISTS gtfobins;
        DROP TABLE IF EXISTS lolbas;
        DROP TABLE IF EXISTS sections;
        DROP TABLE IF EXISTS sections_fts;
        DROP TABLE IF EXISTS import_meta;
        CREATE TABLE gtfobins (
            binary TEXT PRIMARY KEY,
            yaml TEXT,
            text TEXT
        );
        CREATE TABLE lolbas (
            binary TEXT,
            category TEXT,
            yaml TEXT,
            text TEXT,
            PRIMARY KEY (binary, category)
        );
        CREATE TABLE sections (
            id INTEGER PRIMARY KEY,
            source TEXT,
            path TEXT,
            title TEXT,
            subtree TEXT,
            body TEXT
        );
        CREATE TABLE import_meta (key TEXT PRIMARY KEY, value TEXT);
        """
    )
    # FTS5 external-content table created after sections exists.
    con.execute(
        "CREATE VIRTUAL TABLE sections_fts USING fts5("
        "title, body, content='sections', content_rowid='id')"
    )


def flatten_yaml(obj) -> str:
    """Flatten a parsed YAML blob into searchable plain text."""
    parts = []

    def walk(node):
        if isinstance(node, dict):
            for k, v in node.items():
                parts.append(str(k).replace("_", " "))
                walk(v)
        elif isinstance(node, list):
            for item in node:
                walk(item)
        elif node is not None:
            parts.append(str(node))

    walk(obj)
    return " ".join(parts)


def import_gtfobins(con: sqlite3.Connection) -> int:
    base = ROOT / "gtfobins" / "_gtfobins"
    count = 0
    for entry in sorted(base.iterdir()):
        if entry.is_dir() or entry.suffix:
            continue
        try:
            raw = entry.read_text(encoding="utf-8", errors="replace")
            data = yaml.safe_load(raw)
            text = flatten_yaml(data)
            con.execute(
                "INSERT OR REPLACE INTO gtfobins(binary, yaml, text) VALUES (?,?,?)",
                (entry.name, raw, text),
            )
            count += 1
        except Exception as e:  # noqa: BLE001
            log(f"gtfobins skip {entry.name}: {e}")
    return count


def import_lolbas(con: sqlite3.Connection) -> int:
    base = ROOT / "lolbas" / "yml"
    count = 0
    for cat_dir in sorted(base.iterdir()):
        if not cat_dir.is_dir():
            continue
        for entry in sorted(cat_dir.iterdir()):
            if entry.suffix.lower() != ".yml":
                continue
            try:
                raw = entry.read_text(encoding="utf-8", errors="replace")
                docs = list(yaml.safe_load_all(raw))
                data = docs[0] if docs else {}
                name = ""
                if isinstance(data, dict):
                    name = str(data.get("Name") or entry.stem)
                text = flatten_yaml(data)
                con.execute(
                    "INSERT OR REPLACE INTO lolbas(binary, category, yaml, text) "
                    "VALUES (?,?,?,?)",
                    (name, cat_dir.name, raw, text),
                )
                count += 1
            except Exception as e:  # noqa: BLE001
                log(f"lolbas skip {entry.name}: {e}")
    return count


def split_sections(text: str):
    """Yield (title, body) chunks split at markdown headings."""
    current_title = "(preamble)"
    buf = []
    for line in text.splitlines():
        m = HEADING_RE.match(line)
        if m:
            if buf:
                yield current_title, "\n".join(buf)
            current_title = m.group(2).strip()
            buf = [line]
        else:
            buf.append(line)
    if buf:
        yield current_title, "\n".join(buf)


def subtree_of(rel_path: str) -> str:
    # Full directory path (not truncated) so prefix filters work at any depth:
    # subtree='src/windows-hardening' matches everything below it, and so do
    # deeper queries like 'src/windows-hardening/active-directory-methodology'.
    parts = Path(rel_path).parts[:-1]  # drop filename
    return "/".join(parts) if parts else "(root)"


def import_prose(con: sqlite3.Connection) -> int:
    count = 0
    for source, root_dir in PROSE_SOURCES.items():
        if not root_dir.exists():
            log(f"{source}: mirror fehlt, übersprungen")
            continue
        n = 0
        for path in sorted(root_dir.rglob("*.md")):
            if any(part in SKIP_DIRS for part in path.relative_to(root_dir).parts):
                continue
            try:
                if path.stat().st_size > MAX_MD_BYTES:
                    continue
                text = path.read_text(encoding="utf-8", errors="replace")
            except Exception:  # noqa: BLE001
                continue
            rel = str(path.relative_to(root_dir))
            subtree = subtree_of(rel)
            for title, body in split_sections(text):
                body = body[:MAX_SECTION_BODY]
                if len(body.strip()) < 40:
                    continue
                con.execute(
                    "INSERT INTO sections(source, path, title, subtree, body) "
                    "VALUES (?,?,?,?,?)",
                    (source, rel, title[:300], subtree, body),
                )
                n += 1
        log(f"{source}: {n} sections")
        count += n
    # Rebuild the FTS index from the content table (external-content tables
    # need the explicit 'rebuild' command; a rowid INSERT does not tokenize).
    con.execute("INSERT INTO sections_fts(sections_fts) VALUES('rebuild')")
    return count


def record_meta(con: sqlite3.Connection) -> None:
    def git_meta(dirname: str) -> str:
        try:
            out = subprocess.run(
                ["git", "-C", str(ROOT / dirname), "log", "-1", "--format=%cI"],
                capture_output=True, text=True, timeout=10,
            )
            return out.stdout.strip()
        except Exception:  # noqa: BLE001
            return ""

    meta = {
        "imported_at": subprocess.run(["date", "-u", "+%Y-%m-%dT%H:%M:%SZ"], capture_output=True, text=True).stdout.strip(),
        "gtfobins_rev": git_meta("gtfobins"),
        "lolbas_rev": git_meta("lolbas"),
        "hacktricks_rev": git_meta("hacktricks"),
        "hacktricks_cloud_rev": git_meta("hacktricks-cloud"),
        "pata_rev": git_meta("pata"),
        "wstg_rev": git_meta("wstg"),
    }
    for k, v in meta.items():
        con.execute("INSERT OR REPLACE INTO import_meta(key, value) VALUES (?,?)", (k, v))


def main() -> int:
    log(f"Ziel-DB: {DB_PATH}")
    con = open_db()
    schema(con)
    n_gtfo = import_gtfobins(con)
    log(f"gtfobins: {n_gtfo} binaries")
    n_lol = import_lolbas(con)
    log(f"lolbas: {n_lol} einträge")
    n_prose = import_prose(con)
    log(f"prose: {n_prose} sections")
    record_meta(con)
    con.commit()
    # Sanity counts
    for table in ("gtfobins", "lolbas", "sections"):
        n = con.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
        log(f"{table}: {n} rows")
    size = DB_PATH.stat().st_size / 1e6
    log(f"fertig — DB {size:.1f} MB")
    return 0


if __name__ == "__main__":
    sys.exit(main())