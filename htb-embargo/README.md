# htb-embargo

Pi extension that enforces a **spoiler embargo** on HTB engagements: while an
engagement is active, web searches and fetches that smell like a writeup,
walkthrough, solution dump, or flag name are **blocked at the tool_call hook** —
so the attack path is derived from vulnerability research (NVD/CVE, vendor
advisories, source code, man pages, PoCs) and the engagement methodology, not
from someone else's solution.

After both flags are captured the embargo is lifted and writeup comparison
becomes a legitimate learning step.

## How it works

- An embargo is a small JSON state file
  (`~/.cache/pi-pen-kit/htb-embargo.json`, TTL 48h by default) holding the
  machine name and start/expiry timestamps.
- `pi.on("tool_call")` inspects `web_search` queries and `webfetch` URLs. When
  an embargo is active and the text matches the spoiler pattern
  (`writeup|walkthrough|solution|spoiler|user.txt|root.txt`), the call is
  **blocked** with a reason explaining what to research instead.
- Non-spoiler research (the target's product/version, CVE ids) is **not**
  blocked — generic research about the software is legitimate.

## Tools

| Tool | Purpose |
|---|---|
| `htb_embargo` | `action=on <machine>` starts the embargo; `action=off` lifts it after both flags; `action=status` shows the current state |

## Command

```text
/embargo on <machine>     # start the embargo
/embargo off              # lift it
/embargo status           # show current state
```

## Setup

```bash
cd htb-embargo && npm install
# register the package in pi settings.json (packages array)
```

No external service is involved — the state is a local JSON file.

## Environment

| Variable | Meaning |
|---|---|
| `PI_HTB_EMBARGO_DISABLE` | Don't load the extension |
| `PI_HTB_EMBARGO_FILE` | Override the state file path |

## Tests

```bash
npm test   # isSpoilerLookup pattern, state read/write/expiry, clear
```
