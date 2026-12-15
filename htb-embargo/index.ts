/**
 * htb-embargo — spoiler embargo for HTB engagements.
 *
 * When an active HTB machine engagement starts, the agent (or the human via
 * /embargo) records the machine name. While the embargo is active, web
 * searches and fetches whose query/URL smell like a writeup, walkthrough,
 * solution dump, or flag name are blocked at the tool_call hook — forcing
 * the attack path to be derived from vulnerability research (NVD/CVE, vendor
 * advisories, source code, man pages, PoCs) and the engagement methodology.
 * After both flags are captured the embargo is lifted and writeup comparison
 * becomes a legitimate learning step.
 */

import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir, tmpdir } from "node:os";

const DISABLED = !!process.env.PI_HTB_EMBARGO_DISABLE;

function stateFile(): string {
  return (
    process.env.PI_HTB_EMBARGO_FILE?.trim() ||
    join(homedir(), ".cache", "pi-pen-kit", "htb-embargo.json")
  );
}

const DEFAULT_TTL_HOURS = 48;

export interface EmbargoState {
  machine: string;
  started_at: string;
  expires_at: string;
}

/** Query/URL fragments that give the answer away before the flags are in. */
const SPOILER_PATTERN =
  /write[\s_-]?ups?|walkthrough|spoiler|\b(user|root)\.txt\b|\bsolutions?\b/i;

export function isSpoilerLookup(text: string): boolean {
  return SPOILER_PATTERN.test(text);
}

export function readEmbargo(file = stateFile()): EmbargoState | null {
  try {
    const raw = readFileSync(file, "utf8");
    const state = JSON.parse(raw) as EmbargoState;
    if (!state || typeof state.machine !== "string") return null;
    const expires = Date.parse(state.expires_at);
    if (Number.isFinite(expires) && expires < Date.now()) {
      // Expired: treat as inactive and clean up.
      try {
        rmSync(file);
      } catch {}
      return null;
    }
    return state;
  } catch {
    return null;
  }
}

export function writeEmbargo(machine: string, file = stateFile()): EmbargoState {
  const now = Date.now();
  const state: EmbargoState = {
    machine,
    started_at: new Date(now).toISOString(),
    expires_at: new Date(now + DEFAULT_TTL_HOURS * 3600_000).toISOString(),
  };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2) + "\n");
  return state;
}

export function clearEmbargo(file = stateFile()): boolean {
  try {
    rmSync(file);
    return true;
  } catch {
    return false;
  }
}

function blockReason(state: EmbargoState): string {
  return [
    `HTB spoiler embargo is active for machine "${state.machine}" (since ${state.started_at}).`,
    "No writeup/walkthrough/solution/flag-name lookups until BOTH flags are captured.",
    "Derive the attack path from: NVD/CVE advisories, vendor docs and changelogs, man pages,",
    "source code, GitHub PoCs, Exploit-DB/Rapid7 module docs, service banners, and the",
    "offensive-* methodology skills. Generic research about the target's software is fine —",
    "only answer-revealing queries are blocked.",
    "After both flags: call htb_embargo action=off, then a writeup comparison is a",
    "legitimate learning step.",
  ].join(" ");
}

export default function htbEmbargoExtension(pi: ExtensionAPI) {
  if (DISABLED) return;

  // Hard enforcement: block spoiler lookups while an embargo is active.
  pi.on("tool_call", async (event) => {
    const isSearch = isToolCallEventType("web_search", event);
    const isFetch = isToolCallEventType("webfetch", event);
    if (!isSearch && !isFetch) return;
    const state = readEmbargo();
    if (!state) return;
    const text = isSearch
      ? String(event.input.query ?? "")
      : String(event.input.url ?? "");
    if (isSpoilerLookup(text)) {
      return { block: true, reason: blockReason(state) };
    }
  });

  // Tool interface for the agent (and for explicit lifecycle control).
  pi.registerTool({
    name: "htb_embargo",
    label: "HTB: spoiler embargo",
    description:
      "Manage the HTB spoiler embargo. action=on <machine> starts it (blocks writeup/walkthrough/solution/flag-name web lookups while engaging an active HTB machine); action=off lifts it after both flags are captured; action=status shows the current embargo. While active, web_search/webfetch queries matching writeup|walkthrough|solution|spoiler|user.txt|root.txt are blocked automatically.",
    parameters: Type.Object({
      action: Type.String({
        description: "one of: on | off | status",
        default: "status",
      }),
      machine: Type.Optional(
        Type.String({ description: "HTB machine name (required for action=on)" }),
      ),
    }),
    async execute(_id, p) {
      const file = stateFile();
      const action = String(p.action ?? "status").toLowerCase();
      try {
        if (action === "on") {
          const machine = String(p.machine ?? "").trim();
          if (!machine) {
            return jsonResult({ ok: false, error: "machine is required for action=on" });
          }
          const state = writeEmbargo(machine, file);
          return jsonResult({ ok: true, embargo: state, message: "spoiler embargo active" });
        }
        if (action === "off") {
          const removed = clearEmbargo(file);
          return jsonResult({ ok: true, removed, message: "spoiler embargo lifted" });
        }
        if (action === "status") {
          const state = readEmbargo(file);
          return jsonResult({ ok: true, active: !!state, embargo: state });
        }
        return jsonResult({ ok: false, error: `unknown action: ${action}` });
      } catch (e) {
        return jsonResult({ ok: false, error: String(e) });
      }
    },
  });

  // Human-facing toggle: /embargo on <machine> | off | status
  pi.registerCommand("embargo", {
    description: "HTB spoiler embargo: /embargo on <machine> | off | status",
    handler: async (args, ctx) => {
      const file = stateFile();
      const [cmd, ...rest] = String(args ?? "").trim().split(/\s+/);
      if (cmd === "on") {
        const machine = rest.join(" ");
        if (!machine) {
          ctx.ui.notify("usage: /embargo on <machine>", "error");
          return;
        }
        const state = writeEmbargo(machine, file);
        ctx.ui.notify(`embargo active for ${state.machine} (until ${state.expires_at})`, "info");
      } else if (cmd === "off") {
        clearEmbargo(file);
        ctx.ui.notify("embargo lifted", "info");
      } else {
        const state = readEmbargo(file);
        ctx.ui.notify(state ? `active: ${state.machine} (until ${state.expires_at})` : "inactive", "info");
      }
    },
  });
}

function jsonResult(obj: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }],
    details: {},
  };
}