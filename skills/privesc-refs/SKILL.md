---
name: privesc-refs
description: "Local privilege-escalation reference knowledge for the pi-privesc-db extension: GTFOBins and LOLBAS binary lookups plus BM25 search across HackTricks (free+cloud), PayloadsAllTheThings, and OWASP WSTG mirrors. Use whenever sudo/SUID enumeration finds a binary, a Windows shell needs living-off-the-land commands, or a technique question (filter bypass, tunneling, AD privesc) needs a proven reference instead of guesswork."
license: private
metadata:
  category: security
  scope: privesc-refs
---

# Privesc Reference Knowledge

Deterministic lookups against locally mirrored reference databases — before improvising privesc commands, check the DB.

## When to use

- `sudo -l` or SUID/capability enumeration found a binary → `gtfo_lookup` it. Do not hand-craft sudo/SUID tricks from memory when the mirror has the exact invocation.
- Windows shell, need a living-off-the-land command (download, execute, bypass) → `lolbas_lookup`.
- Technique question — filter bypass, SSTI, tunneling, AD privilege escalation, file-transfer options → `ht_search`.
- Unsure whether a mirror is fresh → `privesc_db_status`.

## Pipeline

1. Enumerate first (sudo -l, SUID scan, Windows where-is). Collect candidate binaries/tools.
2. `gtfo_lookup <binary>` / `lolbas_lookup <binary>` — read the exact commands and contexts (sudo vs SUID vs shell vs limited variants differ).
3. Pick the trick matching your privilege context, verify the command runs in this environment (paths, interpreters), then execute.
4. For anything deeper (why a bypass works, alternative routes, AD paths): `ht_search "<technique>"` with `source`/`subtree` filters to stay narrow. Payloads for web filter bypasses: `ht_search` with `source=pata`.
5. Record what worked in the engagement evidence — mirror hits are reproducible references, cite source+path.

## Rules

- The DB is a reference mirror, refreshed weekly from upstream — prefer it over model memory for exact command syntax, but verify preconditions on the target (a GTFOBins trick assumes the binary exists with that configuration).
- `ht_search` default mode is AND (precise); use `mode=or` only when AND returns nothing and the query was specific.
- These are reference databases, not writeups — embargo-compatible: searching them never reveals an HTB flag path by itself.
- Missing runtime/DB degrades to a status note, not an error — fall back to searchsploit/nuclei (pi-vuln-research) or web search and say so.