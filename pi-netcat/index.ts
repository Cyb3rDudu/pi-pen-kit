/**
 * pi-netcat — controllable reverse-shell listeners for Pi.
 *
 * Provides a Pi extension plus a PATH-first `nc` shim. When an agent starts
 * `nc -lvnp 4444`, the shim registers the listener with a local daemon. The Pi
 * tools can then list connected shells, read buffered output, write input, and
 * close sessions across tool calls.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";

const DISABLED = !!process.env.PI_NETCAT_DISABLE;
const DEFAULT_BASE_DIR = join(tmpdir(), "pi-netcat");
const DEFAULT_SOCKET = join(DEFAULT_BASE_DIR, "pi-netcat.sock");
const SOCKET_OVERRIDE = process.env.PI_NETCAT_SOCKET?.trim();
const SOCKET_PATH = SOCKET_OVERRIDE || DEFAULT_SOCKET;
// PI_NETCAT_DAEMON=host:port points at a managed, possibly remote daemon,
// e.g. an SSH-forwarded TCP port whose far end is the pi-nc-daemon unix
// socket on the attack box. In managed mode (daemon address or explicit socket
// override) the extension never silently spawns a local daemon: an
// unreachable daemon stays an error instead of moving listeners locally.
const DAEMON_ADDR = process.env.PI_NETCAT_DAEMON?.trim();
const MANAGED_DAEMON = !!DAEMON_ADDR || !!SOCKET_OVERRIDE;

function connectDaemon(): import("node:net").Socket {
  if (DAEMON_ADDR) {
    const idx = DAEMON_ADDR.lastIndexOf(":");
    const host = DAEMON_ADDR.slice(0, idx) || "127.0.0.1";
    const port = Number(DAEMON_ADDR.slice(idx + 1));
    if (!Number.isFinite(port) || port <= 0 || port > 65535) {
      throw new Error(`pi-netcat: invalid PI_NETCAT_DAEMON "${DAEMON_ADDR}" (want host:port)`);
    }
    return createConnection({ host, port });
  }
  return createConnection(SOCKET_PATH);
}
const DAEMON_PATH = join(dirname(fileURLToPath(import.meta.url)), "assets", "pi-nc-daemon.mjs");
const EVENT_POLL_INTERVAL_MS = 2000;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function jsonResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], details: data };
}

function errorResult(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  return { content: [{ type: "text" as const, text: `error: ${msg}` }], details: { error: msg } };
}

export function assetPath(name: string): string {
  return join(dirname(fileURLToPath(import.meta.url)), "assets", name);
}

export function shimPath(): string {
  return assetPath("nc");
}

export function shimDir(): string {
  return dirname(shimPath());
}

async function socketExists(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    return s.isSocket();
  } catch {
    return false;
  }
}

function daemonProbe(): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = connectDaemon();
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("pi-netcat daemon probe timed out"));
    }, 1000);

    sock.setEncoding("utf8");
    sock.on("connect", () => {
      sock.write(JSON.stringify({ action: "info" }) + "\n");
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.on("data", () => {});
    sock.on("end", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function ensureDaemon(): Promise<void> {
  if (DAEMON_ADDR) {
    // TCP mode: the unix socket path is irrelevant; probe the address
    // directly and never fall back to a local daemon.
    try {
      await daemonProbe();
      return;
    } catch {
      throw new Error(
        `pi-netcat: daemon at ${DAEMON_ADDR} is unreachable. It is configured ` +
          "as managed (remote/tunneled); check that the remote host is up and " +
          "its daemon and tunnel units are running.",
      );
    }
  }
  if (await socketExists(SOCKET_PATH)) {
    try {
      await daemonProbe();
      return;
    } catch {
      try {
        await rm(SOCKET_PATH);
      } catch {}
    }
  }
  if (SOCKET_OVERRIDE) {
    throw new Error(
      `pi-netcat: no daemon at ${SOCKET_PATH}. PI_NETCAT_SOCKET points at a ` +
        "managed daemon; no local fallback is spawned. Start the remote " +
        "daemon and its tunnel, then retry.",
    );
  }
  await mkdir(dirname(SOCKET_PATH), { recursive: true });
  if (!existsSync(DAEMON_PATH)) throw new Error(`pi-netcat daemon not found at ${DAEMON_PATH}`);

  const child = spawn(process.execPath, [DAEMON_PATH], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, PI_NETCAT_SOCKET: SOCKET_PATH },
  });
  child.unref();

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (await socketExists(SOCKET_PATH)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`pi-netcat daemon did not create ${SOCKET_PATH}`);
}

async function daemonRequest<T = unknown>(action: string, params: Record<string, Json> = {}): Promise<T> {
  await ensureDaemon();

  return new Promise((resolve, reject) => {
    const sock = connectDaemon();
    let data = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`pi-netcat daemon timeout for ${action}`));
    }, 10_000);

    sock.setEncoding("utf8");
    sock.on("connect", () => {
      sock.write(JSON.stringify({ action, ...params }) + "\n");
    });
    sock.on("data", (chunk) => {
      data += chunk;
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.on("end", () => {
      clearTimeout(timer);
      try {
        const res = JSON.parse(data || "{}");
        if (res.ok === false) reject(new Error(res.error || `pi-netcat daemon rejected ${action}`));
        else resolve(res as T);
      } catch (e) {
        reject(e);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Event poller — lightweight loop that pushes notifications to the Pi UI
// ---------------------------------------------------------------------------

type EventPoller = { stop: () => void };

function startEventPoller(
  ctx: { ui: { notify: (msg: string, level: string) => void } },
  initialCursor = 0,
): EventPoller {
  let cursor = initialCursor;
  let running = true;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function tick() {
    if (!running) return;
    try {
      const res = await daemonRequest<{ events: Array<{ cursor: number; type: string; remote?: string; session_id?: string; host?: string; port?: number }>; cursor: number }>("events", { since: cursor });
      cursor = res.cursor;
      for (const evt of res.events) {
        if (evt.type === "session_connected") {
          ctx.ui.notify(
            `[netcat] reverse shell connected: ${evt.remote ?? "unknown"} (session ${evt.session_id})`,
            "info",
          );
        } else if (evt.type === "session_closed") {
          ctx.ui.notify(
            `[netcat] session closed: ${evt.session_id} (${evt.remote ?? "unknown"})`,
            "warning",
          );
        }
      }
    } catch {
      // Daemon may be restarting; poll loop will retry.
    }
  }

  timer = setInterval(tick, EVENT_POLL_INTERVAL_MS);
  // Fire once immediately to pick up any events since startup.
  tick();

  return {
    stop: () => {
      running = false;
      if (timer) clearInterval(timer);
    },
  };
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default async function piNetcatExtension(pi: ExtensionAPI) {
  if (DISABLED) return;

  let poller: EventPoller | null = null;

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.hasUI) {
      ctx.ui.notify(`[netcat] shim dir: ${shimDir()}`, "info");
    }
    ensureDaemon()
      .then(async () => {
        if (!ctx.hasUI) return;
        const info = await daemonRequest<{ event_cursor?: number }>("info").catch(() => ({ event_cursor: 0 }));
        poller?.stop();
        poller = startEventPoller(ctx, info.event_cursor ?? 0);
      })
      .catch(() => {});
  });

  pi.on("session_shutdown", async (_event, _ctx) => {
    if (poller) {
      poller.stop();
      poller = null;
    }
  });

  pi.registerTool({
    name: "nc_info",
    label: "Netcat: info",
    description: "Show pi-netcat daemon status and the PATH directory containing the controlled nc shim.",
    parameters: Type.Object({}),
    async execute() {
      try {
        const res = await daemonRequest("info");
        return jsonResult({ socket_path: SOCKET_PATH, shim_dir: shimDir(), shim_path: shimPath(), daemon: res });
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "nc_listener_start",
    label: "Netcat: start listener",
    description: "Start a controlled TCP listener without going through the nc shim.",
    parameters: Type.Object({
      host: Type.Optional(Type.String({ description: "Bind host", default: "0.0.0.0" })),
      port: Type.Number({ description: "Bind port", minimum: 1, maximum: 65535 }),
      label: Type.Optional(Type.String({ description: "Optional human label" })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("listener_start", {
          host: p.host ?? "0.0.0.0",
          port: p.port,
          label: p.label ?? "",
          source: "pi-tool",
        }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "nc_listeners",
    label: "Netcat: listeners",
    description: "List controlled listeners started by the shim or Pi tools.",
    parameters: Type.Object({}),
    async execute() {
      try {
        return jsonResult(await daemonRequest("listeners"));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "nc_listener_stop",
    label: "Netcat: stop listener",
    description: "Stop a controlled listener and close any active sessions on it.",
    parameters: Type.Object({
      listener_id: Type.String({ description: "Listener ID from nc_listeners" }),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("listener_stop", { listener_id: p.listener_id }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "nc_sessions",
    label: "Netcat: sessions",
    description: "List connected reverse-shell sessions (open and recently closed).",
    parameters: Type.Object({}),
    async execute() {
      try {
        return jsonResult(await daemonRequest("sessions"));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "nc_read",
    label: "Netcat: read",
    description: "Read and drain buffered output from a connected reverse shell. Use raw=true for binary-safe output (base64 only, no text field).",
    parameters: Type.Object({
      session_id: Type.String({ description: "Session ID from nc_sessions" }),
      timeout_ms: Type.Optional(Type.Number({ description: "Wait for output before returning", default: 1000, minimum: 0 })),
      max_bytes: Type.Optional(Type.Number({ description: "Maximum bytes to return", default: 65536, minimum: 1 })),
      raw: Type.Optional(Type.Boolean({ description: "If true, return base64 + bytes only (no text field) for binary safety", default: false })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("read", {
          session_id: p.session_id,
          timeout_ms: p.timeout_ms ?? 1000,
          max_bytes: p.max_bytes ?? 65536,
          raw: p.raw ?? false,
        }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "nc_wait_session",
    label: "Netcat: wait session",
    description: "Wait for a new reverse-shell session event, optionally scoped to one listener.",
    parameters: Type.Object({
      listener_id: Type.Optional(Type.String({ description: "Optional listener ID to wait on" })),
      since: Type.Optional(Type.Number({ description: "Event cursor to wait after", default: 0, minimum: 0 })),
      timeout_ms: Type.Optional(Type.Number({ description: "Maximum wait time", default: 30000, minimum: 0 })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("wait_session", {
          listener_id: p.listener_id ?? "",
          since: p.since ?? 0,
          timeout_ms: p.timeout_ms ?? 30000,
        }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "nc_write",
    label: "Netcat: write",
    description: "Write input to a connected reverse shell.",
    parameters: Type.Object({
      session_id: Type.String({ description: "Session ID from nc_sessions" }),
      data: Type.String({ description: "Data or command to send" }),
      append_newline: Type.Optional(Type.Boolean({ description: "Append newline after data", default: true })),
      timeout_ms: Type.Optional(Type.Number({ description: "Write flush timeout", default: 1000, minimum: 1 })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("write", {
          session_id: p.session_id,
          data: p.data,
          append_newline: p.append_newline ?? true,
          timeout_ms: p.timeout_ms ?? 1000,
        }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "nc_interrupt",
    label: "Netcat: interrupt",
    description: "Best-effort Ctrl-C or Ctrl-D for a session stuck in a foreground command.",
    parameters: Type.Object({
      session_id: Type.String({ description: "Session ID from nc_sessions" }),
      signal: Type.Optional(Type.Union([Type.Literal("interrupt"), Type.Literal("eof")], {
        description: "interrupt sends Ctrl-C; eof sends Ctrl-D",
        default: "interrupt",
      })),
      timeout_ms: Type.Optional(Type.Number({ description: "Write flush timeout", default: 1000, minimum: 1 })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("interrupt", {
          session_id: p.session_id,
          signal: p.signal ?? "interrupt",
          timeout_ms: p.timeout_ms ?? 1000,
        }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "nc_probe",
    label: "Netcat: probe",
    description: "Check whether a shell is command-responsive by sending a unique marker command. Cross-shell safe (POSIX, cmd.exe, PowerShell).",
    parameters: Type.Object({
      session_id: Type.String({ description: "Session ID from nc_sessions" }),
      timeout_ms: Type.Optional(Type.Number({ description: "Wait time for marker output", default: 5000, minimum: 1 })),
      max_bytes: Type.Optional(Type.Number({ description: "Maximum bytes to read while probing", default: 65536, minimum: 1 })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("probe", {
          session_id: p.session_id,
          timeout_ms: p.timeout_ms ?? 5000,
          max_bytes: p.max_bytes ?? 65536,
        }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "nc_exec",
    label: "Netcat: exec",
    description: "Run one shell command and read until a unique completion marker. Works on POSIX, cmd.exe, and PowerShell sessions (shell=auto fingerprints the dialect once and caches it). Windows sessions need the cmd/powershell dialect — the POSIX timeout/printf wrapper never completes there.",
    parameters: Type.Object({
      session_id: Type.String({ description: "Session ID from nc_sessions" }),
      command: Type.String({ description: "Shell command to run" }),
      shell: Type.Optional(Type.String({ description: "Remote shell dialect: auto (default — fingerprint once, cache), posix, cmd, or powershell", default: "auto" })),
      remote_timeout_seconds: Type.Optional(Type.Number({ description: "Remote timeout wrapper duration (POSIX dialect only)", default: 10, minimum: 1 })),
      timeout_ms: Type.Optional(Type.Number({ description: "Local wait time for completion marker", default: 12000, minimum: 1000 })),
      max_bytes: Type.Optional(Type.Number({ description: "Maximum bytes to collect", default: 262144, minimum: 1 })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("exec", {
          session_id: p.session_id,
          command: p.command,
          shell: p.shell ?? "auto",
          remote_timeout_seconds: p.remote_timeout_seconds ?? 10,
          timeout_ms: p.timeout_ms ?? 12000,
          max_bytes: p.max_bytes ?? 262144,
        }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "nc_close",
    label: "Netcat: close session",
    description: "Close a connected reverse-shell session.",
    parameters: Type.Object({
      session_id: Type.String({ description: "Session ID from nc_sessions" }),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("close", { session_id: p.session_id }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "nc_events",
    label: "Netcat: events",
    description: "Retrieve daemon events (listener start/stop, session connect/close). Pass cursor from a previous response to get only new events.",
    parameters: Type.Object({
      since: Type.Optional(Type.Number({ description: "Cursor: return events after this cursor value", default: 0, minimum: 0 })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("events", { since: p.since ?? 0 }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });
}
