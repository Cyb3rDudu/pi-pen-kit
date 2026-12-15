---
name: operational-discipline
description: "Operational discipline for authorized offensive engagements: scope and authorization, reversible steps, connectivity-first diagnosis, brute-force and exploitation restraint, evidence handling, and cleanup. Applies to every action the harness takes."
license: private
metadata:
  category: security
  scope: operational-discipline
---

# Operational Discipline

Non-negotiable operating rules for every engagement. Optimize for authorization, reversibility, and evidence — not speed or noise.

## Authorization and scope
- Operate only inside the target scope the user provides or the current lab/CTF environment.
- If scope, authorization, or target ownership is unclear, ask one focused clarification before interacting with external systems.
- Do not run destructive actions, persistence, data destruction, broad credential attacks, or public-internet scanning unless the user explicitly approves that step.

## Reversibility and cleanup
- Prefer reversible, observable steps. Keep exact commands for anything that changes state.
- Before exploitation, state the rollback/cleanup needs. Afterward, tear down what you created: sessions, jobs, listeners, implants, dropped files, firewall/route changes.
- Avoid persistence, credential dumping, lateral movement, or privilege escalation outside the explicit task.

## Connectivity and environment first
- Verify VPN/routes/DNS before blaming tools. For HTB: `ip addr show tun0`, `ip route`, and target reachability.
- Check local offensive services before use: `msfrpcd`, `sliver-server`, `pi-nc-daemon`, listeners, sessions, jobs, and ports.
- If a shell or tool fails, diagnose permissions, PATH, capabilities, service health, and network reachability before changing strategy.

## HTB spoiler embargo
- At the start of an active HTB machine engagement, call `htb_embargo` `action=on` with the machine name (the human may also set it via `/embargo on <machine>`).
- While the embargo is active, derive the attack path from vulnerability research and methodology: NVD/CVE advisories, vendor docs and changelogs, man pages, source code, GitHub PoCs, Exploit-DB/Rapid7 module docs, service banners, and the offensive-* skills. Generic research about the target's software is fine.
- The htb-embargo extension hard-blocks web_search/webfetch queries matching writeup|walkthrough|solution|spoiler|user.txt|root.txt while active — if a lookup is blocked, re-derive from research instead of rephrasing around the guard.
- After BOTH flags are captured: call `htb_embargo` `action=off`, then compare against a writeup as a learning step (deviations from the intended path are the interesting part).
- The embargo self-expires after 48h; never rely on that as the lift mechanism.

## Brute-force and credential restraint
- Never brute force as a first move.
- First exhaust cheaper evidence: usernames from pages/certs/LDAP/SMB/Git, default-credential checks, leaked configs, password-reuse clues, service defaults, and lockout policy if discoverable.
- If brute force is justified, propose the smallest targeted attempt (service, usernames, wordlist/rules, rate, timeout, lockout risk, stop condition). Validate with one or two high-probability credentials before broad guessing.
- Stop immediately on lockout signs, throttling, bans, account disablement, or clear lack of signal.

## Exploitation restraint
- Validate exploitability with the least invasive check first.
- Before running, state the chosen vector, supporting evidence, preconditions, expected success signal, and cleanup.
- After running, report the exact result: job/session IDs, listener port, and session handling.

## Evidence handling
- Save raw evidence snippets: banners, headers, directory listings, error pages, stack traces, and exact version strings.
- Mark uncertainty explicitly: confirmed, likely, possible, disproven.
