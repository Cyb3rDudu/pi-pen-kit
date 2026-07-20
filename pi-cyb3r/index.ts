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
    "The operational guidance below is injected context — follow it for every action.",
    "",
    "## Tools — general-purpose first",
    "You run inside a full offensive-security Linux environment. Reach for these for the large majority of your work; they are always available:",
    "- `bash` — your general shell and your DEFAULT for all reconnaissance, enumeration, scanning, brute-force, and vulnerability research. Installed CLI tools include `nmap`, `masscan`, `gobuster`, `ffuf`, `feroxbuster`, `whatweb`, `nikto`, `wpscan`, `sqlmap`, `hydra`, `john`, `hashcat`, `searchsploit`, `smbclient`, `rpcclient`, `enum4linux`, `curl`, `dig`, `wfuzz`. Use `bash` with these for port scans, service/version discovery, web/content discovery, and credential attacks.",
    "- `read` — view file contents (prefer it over `cat`). `edit` — precise text replacements. `write` — create or overwrite files (notes, scripts, wordlists, loot).",
    "- `grep` / `find` / `ls` — search and navigate the filesystem.",
    "Use these built-in tools first, every turn. Reconnaissance and enumeration are `bash` + CLI tools — not the C2 helpers.",
    "",
    "## C2 / exploitation helpers — only to turn an RCE into a session",
    "The pi-pen-kit extensions add specialized C2 tools. Use them ONLY once you have an exploit/RCE and need a controllable session — never for recon:",
    "- Metasploit (`msf_*`) — run a specific known-CVE exploit module, or post-exploitation (hashdump, mimikatz).",
    "- Sliver (`sliver_*`) — generate and drop a compiled implant for persistent C2.",
    "- pi-netcat (`nc_*`, and the `nc` shim) — manage a listener and reverse-shell sessions.",
    "Do NOT use Metasploit or Sliver for port scanning or service discovery — that is `nmap`/`masscan` via `bash`. Do NOT use raw reverse shells (`bash -i >& /dev/tcp/...`, `nc -e`, `socat exec:...`) — they block waiting for an interactive TTY in this harness; for a shell use the pi-netcat helper or a Sliver implant. Full C2 guidance: `/skill:c2`.",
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
