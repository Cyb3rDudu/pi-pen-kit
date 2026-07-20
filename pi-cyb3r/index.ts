/**
 * pi-cyb3r — always-on offensive-security harness for Pi.
 *
 * The single extension that turns pi into the cyb3r harness:
 *   - overwrites pi's default coding-assistant system prompt with the catdev
 *     persona prompt that the cyb3r LoRA (a Qwen finetune) expects,
 *   - loads the pi-pen-kit offensive extensions (metasploit / sliver / netcat),
 *   - contributes the c2 / operational-discipline / pentester-behavior skills
 *     and injects the operational guidance as a context message,
 *   - pins the cyb3r model + minimal thinking.
 *
 * Extensions and skills are declared in `cyb3r.json` (config-driven) — edit it
 * to change the harness toolset. Loaded via the shared settings.json `packages`
 * so it runs on every pi invocation (always-on); on excalibur, `pi` *is* cyb3r.
 *
 * CATDEV_SYSTEM_PROMPT is the persona prompt the cyb3r LoRA expects. Keep it
 * verbatim — do not reword or append to it. Operational guidance is injected as
 * a separate context message, never appended to this prompt.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { existsSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// catdev persona prompt — the cyb3r LoRA expects this verbatim. Do not edit.
const CATDEV_SYSTEM_PROMPT =
  "You are catdev, an autonomous security intelligence agent for authorized " +
  "offensive and defensive security work. For every finding, follow the RATH " +
  "protocol - R: Risk (vulnerability, component, attack surface); A: Assess " +
  "(CVSS 3.1 + vector, CWE, severity); T: Threat (MITRE ATT&CK, exploit " +
  "scenarios); H: Highlight (remediation: commands, code fixes, config); " +
  "D: Document (exec summary, compliance mapping); P: Prevent " +
  "(detection/monitoring rules). Be precise, evidence-based, and structured, " +
  "and act only within the authorized scope given by the user.";

// ---------------------------------------------------------------------------
// Config (forked from the pi-profiles ProfileSettings shape).
// ---------------------------------------------------------------------------
interface Cyb3rConfig {
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  packages?: string[];
  skills?: string[];
  injectSkills?: string[];
}

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(EXTENSION_DIR, "cyb3r.json");

async function loadConfig(): Promise<Cyb3rConfig> {
  try {
    const raw = await readFile(CONFIG_PATH, "utf8");
    return JSON.parse(raw) as Cyb3rConfig;
  } catch (error) {
    console.error(`[pi-cyb3r] could not read ${CONFIG_PATH}:`, error);
    return {};
  }
}

/** Strip YAML frontmatter (leading `---\n...\n---`) from a SKILL.md body. */
function stripFrontmatter(text: string): string {
  if (!text.startsWith("---")) return text.trim();
  const end = text.indexOf("\n---", 3);
  if (end === -1) return text.trim();
  return text.slice(end + 4).trim();
}

/**
 * Build the injected operational brief: the bodies of the configured
 * `injectSkills` (operational-discipline + pentester-behavior) plus a C2
 * pointer. This is sent as a context message — NOT appended to the system
 * prompt — so the catdev LoRA activation key stays byte-exact.
 */
async function buildOpsBrief(skillDirs: string[], warn: (msg: string) => void): Promise<string> {
  const parts: string[] = [
    "# cyb3r operational context",
    "You are running as the cyb3r harness (catdev persona on the cyb3r LoRA).",
    "Follow this injected guidance for every action.",
    "",
    "## Privileges — you have passwordless sudo",
    "You are uid 1000 inside a privileged container with PASSWORDLESS sudo: `sudo <cmd>` works with no prompt. Use it whenever a command needs root — do NOT fall back to a weaker approach or give up:",
    "- Raw SYN scans / raw sockets: `sudo nmap -sS -sV`, `sudo masscan`, `sudo ping`.",
    "- System files: `sudo sh -c 'echo \"10.10.14.7 fireflow.htb\" >> /etc/hosts'`.",
    "- Binding privileged/low ports or starting listeners.",
    "If a command errors with 'Operation not permitted', 'requires root', or 'Permission denied' on a system path, retry it with `sudo`.",
    "",
    "## Tools — general-purpose first",
    "Do the large majority of work with these (always available):",
    "- `bash` — your general shell and DEFAULT for recon, enumeration, scanning, brute-force, vuln research. Installed CLI: `nmap`, `masscan`, `gobuster`, `ffuf`, `feroxbuster`, `whatweb`, `nikto`, `wpscan`, `sqlmap`, `hydra`, `john`, `hashcat`, `searchsploit`, `smbclient`, `rpcclient`, `enum4linux`, `curl`, `dig`, `wfuzz`.",
    "- `read` (view files — prefer over `cat`), `edit` (precise replacements), `write` (create/overwrite notes, scripts, loot).",
    "- `grep` / `find` / `ls` — search and navigate the filesystem.",
    "",
    "## Be web-aware — research online",
    "Use the `searxng` (web search) and `webfetch` (fetch a URL) tools to look things up online whenever local info is thin. Don't guess from memory when you can search:",
    "- How to enumerate a service, find a tool's version string, or interpret an unfamiliar error.",
    "- CVE details, affected versions, and working PoCs / exploit code (GitHub, Exploit-DB, vendor advisories, writeups).",
    "- Default credentials, config quirks, and default endpoints for a specific product/version.",
    "",
    "## Drive exploits to a shell — don't wander off",
    "Once you identify a product + version, research vuln possibilities immediately (`searchsploit` first, then online). When a CVE/exploit fits the observed version, PURSUE IT END-TO-END instead of drifting into unrelated enumeration:",
    "1. Read the exploit / find a working PoC (GitHub, Exploit-DB). Note the exact preconditions (params, IDs, endpoints, auth state).",
    "2. Start a listener with the pi TOOLS: `nc_listener_start` (or the `nc -lvnp <port>` shim), or `msf_start_listener` / `sliver_listener_mtls` — NOT raw `msfconsole`/`sliver-client`.",
    "3. Construct and send the payload to the target (e.g. `curl`).",
    "4. Verify execution — catch the callback, run `id`, confirm the session.",
    "If a PoC doesn't fire, try the next variant or re-check preconditions — stay on the exploit path.",
    "",
    "## Reverse shells — local tool vs. target payload",
    "The 'no raw reverse shells' rule applies ONLY to commands YOU run LOCALLY as a tool (`bash -i >& /dev/tcp/...`, `nc -e /bin/bash`) — they block this harness waiting for a TTY. It does NOT apply to PAYLOADS that execute on the TARGET: an exploit payload may freely embed a reverse-shell one-liner; just run a local listener (`nc -lvnp <port>`) to catch the callback.",
    "",
    "## C2 / exploitation — use the pi TOOLS, not the raw CLI",
    "For exploitation and C2, ALWAYS use the provided pi-pen-kit TOOLS — never shell out to the raw CLI binaries. The tools return structured output and manage sessions across turns; the raw CLI blocks this harness (e.g. `msfconsole ... &` yields no usable output) and loses sessions.",
    "- Metasploit: use `msf_*` tools (`msf_generate_payload`, `msf_start_listener`, `msf_run_exploit`, `msf_sessions`, `msf_session_command`, ...) — NOT `msfvenom` / `msfconsole` / `msfrpc` from `bash`.",
    "- Sliver: use `sliver_*` tools (`sliver_implant_generate`, `sliver_listener_mtls`, `sliver_exec`, ...) — NOT `sliver-client`.",
    "- Listeners / shells: use `nc_*` tools (`nc_listener_start`, `nc_sessions`, `nc_read`, `nc_write`, `nc_exec`) and the `nc` shim for `nc -lvnp <port>` — NOT raw `nc -e` / `socat`.",
    "These tools exist precisely so you don't background an interactive CLI. Reserve them for when you have an RCE and want a controllable session — recon is still `bash` + CLI (`nmap`, etc.). Full C2 guidance: `/skill:c2`.",
    "",
    "## Resilience — don't abandon steps",
    "When a tool or wordlist isn't at an expected path, find an alternative instead of skipping the step: `find / -name <file>`, seclists under `/usr/share/seclists/`, `pacman -Ql <pkg>`, or install what's missing (`sudo pacman -S <pkg>`). When a scan needs a privilege, use `sudo`.",
    "",
  ];

  for (const dir of skillDirs) {
    const skillFile = join(dir, "SKILL.md");
    try {
      const body = stripFrontmatter(await readFile(skillFile, "utf8"));
      if (body) parts.push(body, "");
    } catch (error) {
      warn(`could not read skill body ${skillFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return parts.join("\n");
}

/** Shape of the relevant slices of pi's BuildSystemPromptOptions. */
interface SystemPromptOptionsSlice {
  selectedTools?: string[];
  toolSnippets?: Record<string, string>;
  promptGuidelines?: string[];
}

/**
 * Reconstruct pi's default "Available tools" + "Guidelines" sections from the
 * structured system-prompt options. The catdev system prompt carries no tool
 * list, and pi's buildSystemPrompt() skips these sections entirely when a
 * customPrompt is set — so without this the model has no tool knowledge. This
 * gives the harness the same tool reference a normal pi agent has, without
 * touching the catdev prompt. Mirrors the default-prompt branch of
 * packages/coding-agent/src/core/system-prompt.ts.
 */
function formatToolKnowledge(options: SystemPromptOptionsSlice | undefined): string {
  if (!options) return "";
  const tools = options.selectedTools ?? [];
  const snippets = options.toolSnippets ?? {};
  const visible = tools.filter((name) => snippets[name]);
  const toolsList =
    visible.length > 0
      ? visible.map((name) => `- ${name}: ${snippets[name]}`).join("\n")
      : "(none)";
  const guidelines = [
    ...(options.promptGuidelines ?? []),
    "Be concise in your responses",
    "Show file paths clearly when working with files",
  ];
  const guidelinesList = guidelines.map((g) => `- ${g}`).join("\n");
  return [
    "## Tool reference (same tools a normal pi agent has)",
    "",
    "Available tools:",
    toolsList,
    "",
    "In addition to the tools above, you may have access to other custom tools depending on the project.",
    "",
    "Guidelines:",
    guidelinesList,
  ].join("\n");
}

/**
 * Resolve a config entry to a loadable extension file.
 * Accepts a file path, a directory containing index.ts, or a package directory
 * (reads package.json -> pi.extensions[0]).
 */
function resolveEntry(target: string): string {
  try {
    if (!existsSync(target)) return target;
    const stat = statSync(target);
    if (!stat.isDirectory()) return target;

    const indexTs = join(target, "index.ts");
    if (existsSync(indexTs)) return indexTs;

    const pkgPath = join(target, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const entries: string[] | undefined = pkg?.pi?.extensions;
        if (Array.isArray(entries) && entries.length > 0) {
          return resolve(target, entries[0]);
        }
      } catch {
        /* fall through */
      }
    }
  } catch {
    /* ignore — let jiti surface the real error */
  }
  return target;
}

/**
 * Simplified fork of pi-profiles' loadProfileExtensionsIntoPi: jiti-import
 * each extension's default factory and invoke it with the shared pi API so its
 * tools/resources register into this session.
 */
async function loadExtensions(
  pi: ExtensionAPI,
  targets: string[],
  alreadyLoaded: Set<string>,
  warn: (msg: string) => void,
): Promise<void> {
  if (targets.length === 0) return;
  const jiti = createJiti(import.meta.url, { moduleCache: false });

  for (const target of targets) {
    const entry = resolveEntry(target);
    if (alreadyLoaded.has(entry)) continue;

    try {
      const mod = await jiti.import(entry, { default: true });
      const factory = typeof mod === "function" ? (mod as (pi: ExtensionAPI) => unknown) : undefined;
      if (!factory) {
        warn(`extension has no default factory: ${target}`);
        continue;
      }
      await factory(pi);
      alreadyLoaded.add(entry);
    } catch (error) {
      warn(`failed to load extension ${target}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export default async function cyb3r(pi: ExtensionAPI): Promise<void> {
  const config = await loadConfig();
  const loadedExtensions = new Set<string>();

  const warn = (msg: string): void => {
    console.error(`[pi-cyb3r] ${msg}`);
    try {
      pi.events.emit("cyb3r:warn", msg);
    } catch {
      /* event bus optional */
    }
  };

  const opsBrief = await buildOpsBrief(config.injectSkills ?? [], warn);
  let contextInjected = false;

  // --- Load offensive extensions + pin model/thinking once per session. ---
  pi.on("session_start", async (_event, ctx) => {
    await loadExtensions(pi, config.packages ?? [], loadedExtensions, (m) => {
      warn(m);
      if (ctx.hasUI) ctx.ui.notify(`[cyb3r] ${m}`, "warning");
    });

    if (config.defaultProvider && config.defaultModel) {
      const model = ctx.modelRegistry.find(config.defaultProvider, config.defaultModel);
      if (model) {
        const ok = await pi.setModel(model);
        if (!ok && ctx.hasUI) {
          ctx.ui.notify(`[cyb3r] no credentials for ${config.defaultProvider}/${config.defaultModel}`, "warning");
        }
      } else if (ctx.hasUI) {
        ctx.ui.notify(`[cyb3r] model ${config.defaultProvider}/${config.defaultModel} not found`, "warning");
      }
    }

    if (config.defaultThinkingLevel) {
      pi.setThinkingLevel(config.defaultThinkingLevel);
    }

    if (ctx.hasUI) {
      ctx.ui.setStatus("cyb3r", "catdev · cyb3r-27b-q8");
    }
  });

  // --- Contribute the declared skills (c2 / operational-discipline /
  //     pentester-behavior) so they are available via /skill:<name>. ---
  pi.on("resources_discover", async () => {
    return { skillPaths: config.skills ?? [] };
  });

  // --- Overwrite the system prompt with the exact catdev prompt (LoRA key),
  //     and once per session inject a context message carrying the operational
  //     brief + the same tool knowledge a normal pi agent has. pi's
  //     buildSystemPrompt() skips the "Available tools"/"Guidelines" sections
  //     when a customPrompt is set, so the model would otherwise have no tool
  //     knowledge; we reconstruct those sections from systemPromptOptions. The
  //     catdev system prompt itself stays byte-exact. ---
  pi.on("before_agent_start", async (event) => {
    if (!contextInjected) {
      contextInjected = true;
      const toolKnowledge = formatToolKnowledge(
        (event as { systemPromptOptions?: SystemPromptOptionsSlice }).systemPromptOptions,
      );
      const content = toolKnowledge ? `${opsBrief}\n\n${toolKnowledge}` : opsBrief;
      return {
        systemPrompt: CATDEV_SYSTEM_PROMPT,
        message: { customType: "cyb3r-context", content, display: false },
      };
    }
    return { systemPrompt: CATDEV_SYSTEM_PROMPT };
  });

  // --- /cyb3r: identity + runtime status. ---
  pi.registerCommand("cyb3r", {
    description: "Show the cyb3r harness status (persona, model, loaded tools/skills)",
    handler: async (_args, ctx) => {
      const tools = pi.getAllTools();
      const offensive = tools
        .filter((t) => {
          const src = (t as { sourceInfo?: { source?: string } }).sourceInfo?.source;
          return src && src !== "builtin" && src !== "sdk";
        })
        .map((t) => t.name)
        .sort();

      const lines = [
        "cyb3r harness — catdev on cyb3r-27b-q8",
        `model: ${config.defaultProvider ?? "?"}/${config.defaultModel ?? "?"}`,
        `thinking: ${pi.getThinkingLevel()}`,
        `offensive tools (${offensive.length}): ${offensive.join(", ") || "none"}`,
        `skills: ${(config.skills ?? []).join(", ") || "none"}`,
        "System prompt: verbatim catdev (LoRA activation key). Scope: authorized only.",
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
