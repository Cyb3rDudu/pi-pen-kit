---
name: vuln-research
description: "Structured vulnerability research protocol for the pi-vuln-research extension: fingerprint → vuln_lookup (NVD + CISA KEV) → prioritize → poc_search (searchsploit/nuclei on the kali tool runtime) → PoC code review before execution. Use whenever a service, version, or technology is identified and the attack path depends on knowing which CVEs apply."
license: private
metadata:
  category: security
  scope: vuln-research
---

# Vulnerability Research

Turn fingerprints into vetted attack candidates — never guess a CVE from memory when a structured lookup exists.

## When to use

- A service/version/technology is identified (banner, error page, header, favicon hash, script output).
- Before choosing an exploit: enumerate the applicable CVE landscape first.
- When prioritizing among multiple candidate vulns.

## Pipeline

1. **Harden the fingerprint.** `nmap -sCV`, HTTP titles, error pages, headers, JS bundle names. Record exact versions — vague versions produce vague lookups.
2. **`scan_to_cpe`** on the nmap `-oX` output (it usually already exists at `/tmp/nmap_*.xml` on the tool runtime) to get a structured list of open services with product/version.
3. **`vuln_lookup`** per interesting service:
   - by `product` + `version` for the CVE landscape,
   - by `cve_id` for a specific candidate.
   Results are cached 24h (7d for exact CVEs) — repeat lookups are free.
4. **Prioritize.** Order: `in_kev: true` (actively exploited — CISA) → CVSS ≥ 7.0 → unauthenticated → remote-reachable. Then map preconditions against observed evidence: does the target actually run the affected feature/version range? A CVE that does not match observed evidence is a no, recorded as such.
5. **`poc_search`** only for the top 1-2 candidates. Sources run on the kali tool runtime (`PI_VULN_TOOLS_HOST`): Exploit-DB via searchsploit, nuclei templates. A missing tool degrades to an `unavailable` note, not an error.
6. **PoC vetting before execution** (non-negotiable): read the PoC source first — stdlib-only? external calls? reverse shell opt-in? Then state vector, preconditions, expected signal, cleanup — and only then run it.
7. **Record** each candidate: CVE/name, affected versions, required auth, preconditions, reliability, expected impact, and why it does or does not match observed evidence.

## Rules

- Local first: searchsploit, nuclei templates, MSF module search (`msf_search` carries CVE fields and reliability ranks), docs, changelogs. Web APIs (NVD/KEV) are structured research, not "the web" — they are preferred over generic search.
- Generic web search stays the fallback for niche software with no NVD presence — not the first move.
- This pipeline is embargo-compatible: it researches mechanisms, not solutions. Writeup lookups stay blocked while an HTB embargo is active.
- NVD anonymous rate limit is 5 requests/30s; the wrapper exports `NVD_API_KEY` from agenix (50/30s). On a system without the key everything still works, just slower.
- The tool runtime is a box with offensive tools (VM or container, e.g. the kali VM). Without `PI_VULN_TOOLS_HOST` the extension falls back to locally installed searchsploit/nuclei, and without those to API-only mode — all sources report their status instead of failing.