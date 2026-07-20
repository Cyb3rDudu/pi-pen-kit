# pi-cyb3r

Always-on offensive-security harness for [Pi](https://pi.dev). A single
extension that turns pi into **cyb3r** — an autonomous security-intelligence
agent backed by the **cyb3r** model (a Qwen LoRA finetuned for offensive
reasoning) and the pi-pen-kit tooling.

- **cyb3r** — the harness and the model (`cyb3r-27b-q8` and other quants of the
  same LoRA).
- **catdev** — the persona name the LoRA was trained to behave as.
  `CATDEV_SYSTEM_PROMPT` is that persona prompt; it is set verbatim as the system
  prompt and must not be edited or appended to.

## What it does

Loaded via the shared `settings.json` so it runs on every pi invocation:

- **`before_agent_start`** — overwrites pi's default coding-assistant system
  prompt with the catdev persona prompt.
- **loads the offensive extensions** in `cyb3r.json` (`pi-metasploit`,
  `pi-sliver`, `pi-netcat`) via a jiti factory loader.
- **`session_start`** — pins model + thinking, and injects an operational brief
  as a context message (operational-discipline + pentester-behavior + a C2
  pointer). Injected as a message, not appended to the system prompt.
- **`resources_discover`** — surfaces skills `c2`, `operational-discipline`,
  `pentester-behavior` (via `/skill:<name>`).
- **`/cyb3r`** — harness status: persona, model, loaded tools, skills.

## Config — `cyb3r.json`

```json
{
  "defaultProvider": "oracle",
  "defaultModel": "cyb3r-27b-q8",
  "defaultThinkingLevel": "minimal",
  "packages":  [ ".../pi-metasploit", ".../pi-sliver", ".../pi-netcat" ],
  "skills":    [ ".../skills/c2", ".../skills/operational-discipline", ".../skills/pentester-behavior" ],
  "injectSkills": [ ".../skills/operational-discipline", ".../skills/pentester-behavior" ]
}
```

- `packages` — offensive extensions to load (their tools register into the session).
- `skills` — skills surfaced via `/skill:<name>`.
- `injectSkills` — skills whose `SKILL.md` body is injected as the operational
  brief every session.

Edit `cyb3r.json` to change the harness toolset — no `settings.json` edit needed.

## Develop

The extension lives in the pi-pen-kit checkout that is bind-mounted into the
host, so edits are live: change `index.ts` / `cyb3r.json` / a skill, then run
`/reload` in pi. No image rebuild for code — only system packages need a rebuild.
