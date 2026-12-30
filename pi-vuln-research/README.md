# pi-vuln-research

Pi extension for **structured vulnerability research** — three tools that sit
in the identification phase of an engagement:

| Tool | Purpose |
|---|---|
| `vuln_lookup` | NVD API 2.0 CVE lookup + CISA KEV cross-check (JSON cache) |
| `poc_search` | Exploit-DB (`searchsploit`) + nuclei templates on the tool runtime |
| `scan_to_cpe` | Parse `nmap -oX` XML into fingerprint → CPE candidates |

## Design rule

The **offensive tool runtime** (searchsploit / nuclei / nmap) lives on a
separate box — setup: the kali VM. The extension reaches it over SSH when
`PI_VULN_TOOLS_HOST` is set, falls back to locally installed tools, and
degrades to *"source unavailable"* notes instead of failing when neither is
present. NVD/KEV are plain HTTPS and work everywhere.

An optional `NVD_API_KEY` lifts the anonymous rate limit (5 → 50 requests/30s).

## Setup

```bash
cd pi-vuln-research && npm install
# register the package in pi settings.json (packages array)
export PI_VULN_TOOLS_HOST=192.168.1.200     # kali tool runtime
export NVD_API_KEY=<key>                    # optional, raises the rate limit
```

The tool runtime needs `searchsploit`, `nuclei` and `nmap` in PATH.

State: NVD/KEV responses and PoC lookups are cached under
`~/.cache/pi-vuln-research/` (`PI_VULN_CACHE_DIR` overrides).

## Tools

### `vuln_lookup`

- `cve_id` — exact CVE id, e.g. `CVE-2026-142748`
- `product` — product name query (`vsftpd`, `IIS 10`)
- `version` — optional version hint appended to the product query

Returns NVD data plus a `kev` flag when the CVE is in the CISA Known Exploited
Vulnerabilities catalog.

### `poc_search`

- `query` — CVE id (recommended) or product keyword
- `kind` — `cve` | `product` (default: auto-detect)

Hits searchsploit and nuclei templates on the runtime. Returns matches with
paths/ids; "no host" → a graceful unavailable note.

### `scan_to_cpe`

- `xml_path` — path to an nmap XML (`nmap -oX`) on this host or the runtime

Parses service fingerprints into CPE candidates, ready for `vuln_lookup`.

## Workflow (identification phase)

```
1. scan_to_cpe { xml_path: "/tmp/scan.xml" }
      → fingerprint → CPE candidates
2. vuln_lookup { product: "vsftpd", version: "2.3.4" }
      → CVE list + KEV flag
3. poc_search { query: "CVE-2011-2523" }
      → exploit-db / nuclei hits on the runtime
4. Feed the *validated* candidate into exploitation, not the whole list.
```

Discipline: NVD/KEV hits are leads, not confirmation. Match version/port
evidence (from the scan) before claiming exploitability.

## Environment

| Variable | Meaning |
|---|---|
| `PI_VULN_RESEARCH_DISABLE` | Don't load the extension |
| `PI_VULN_TOOLS_HOST` | SSH host for searchsploit/nuclei/nmap |
| `NVD_API_KEY` | optional NVD key (rate limit) |
| `PI_VULN_CACHE_DIR` | cache directory (default `~/.cache/pi-vuln-research`) |

## Tests

```bash
npm test
```
