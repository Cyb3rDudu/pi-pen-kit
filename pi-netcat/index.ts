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
const SOCKET_PATH = process.env.PI_NETCAT_SOCKET?.trim() || DEFAULT_SOCKET;
const DAEMON_PATH = join(dirname(fileURLToPath(import.meta.url)), "assets", "pi-nc-daemon.mjs");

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
    const sock = createConnection(SOCKET_PATH);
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
    const sock = createConnection(SOCKET_PATH);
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

export default async function piNetcatExtension(pi: ExtensionAPI) {
  if (DISABLED) return;

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.hasUI) {
      ctx.ui.notify(`[netcat] shim dir: ${shimDir()}`, "info");
    }
    ensureDaemon().catch(() => {});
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
    name: "nc_sessions",
    label: "Netcat: sessions",
    description: "List connected reverse-shell sessions.",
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
    description: "Read and drain buffered output from a connected reverse shell.",
    parameters: Type.Object({
      session_id: Type.String({ description: "Session ID from nc_sessions" }),
      timeout_ms: Type.Optional(Type.Number({ description: "Wait for output before returning", default: 1000, minimum: 0 })),
      max_bytes: Type.Optional(Type.Number({ description: "Maximum bytes to return", default: 65536, minimum: 1 })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("read", {
          session_id: p.session_id,
          timeout_ms: p.timeout_ms ?? 1000,
          max_bytes: p.max_bytes ?? 65536,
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
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("write", {
          session_id: p.session_id,
          data: p.data,
          append_newline: p.append_newline ?? true,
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
    name: "nc_listener_stop",
    label: "Netcat: stop listener",
    description: "Stop a controlled listener.",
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
}
