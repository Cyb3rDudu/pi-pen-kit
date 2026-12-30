/**
 * pi-chisel — tunnel broker for agent-driven pivots.
 *
 * Wraps chisel (TCP-over-HTTP tunnels) behind the pi-pen-kit daemon
 * pattern: a broker on the operator host (kali-halo) owns the chisel
 * SERVER processes and the tunnel REGISTRY; chisel clients run on boxes
 * and self-register over a token-authenticated control channel, because
 * the agent starts them with a plain exec call (Sliver job, nc_exec) and
 * they cannot SSH back. A PATH-first `chisel` shim keeps agents that type
 * the binary directly on any host under the same management.
 *
 * Typical flow (nxc against an AD the operator host cannot route to):
 *   1. chisel_serve { port: 9999 }                    → server on kali
 *   2. chisel_connect { dest, tunnels: ["R:3891:DC:389"] } → command for sliver_exec
 *   3. chisel_tunnels { probe: true }                 → R:3891 registered & alive
 *   4. nxc ... ldap://localhost:3891                  → works
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { buildRemoteClientCommand, parseTunnelSpec, deriveControlUrl } from "./assets/chisel-args.mjs";

const DISABLED = !!process.env.PI_CHISEL_DISABLE;

function defaultStateDir(): string {
  return process.env.XDG_STATE_HOME
    ? join(process.env.XDG_STATE_HOME, "pi-chisel")
    : join(homedir(), ".local", "state", "pi-chisel");
}

const BASE_DIR = process.env.PI_CHISEL_DIR?.trim() || defaultStateDir();
const SOCKET_OVERRIDE = process.env.PI_CHISEL_SOCKET?.trim();
const SOCKET_PATH = SOCKET_OVERRIDE || join(BASE_DIR, "daemon.sock");
// PI_CHISEL_DAEMON=host:port points at a managed, possibly remote daemon,
// e.g. an SSH-forwarded TCP port whose far end is the pi-chisel daemon unix
// socket on kali-halo. In managed mode (daemon address or explicit socket
// override) the extension never silently spawns a local daemon: an
// unreachable daemon stays an error instead of moving tunnels to the Pi host.
const DAEMON_ADDR = process.env.PI_CHISEL_DAEMON?.trim();
const MANAGED_DAEMON = !!DAEMON_ADDR || !!SOCKET_OVERRIDE;

const DAEMON_PATH = join(dirname(fileURLToPath(import.meta.url)), "assets", "pi-chisel-daemon.mjs");
const EVENT_POLL_INTERVAL_MS = 2500;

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
  return assetPath("chisel");
}

export function shimDir(): string {
  return dirname(shimPath());
}

function connectDaemon(): import("node:net").Socket {
  if (DAEMON_ADDR) {
    const idx = DAEMON_ADDR.lastIndexOf(":");
    const host = DAEMON_ADDR.slice(0, idx) || "127.0.0.1";
    const port = Number(DAEMON_ADDR.slice(idx + 1));
    if (!Number.isFinite(port) || port <= 0 || port > 65535) {
      throw new Error(`pi-chisel: invalid PI_CHISEL_DAEMON "${DAEMON_ADDR}" (want host:port)`);
    }
    return createConnection({ host, port });
  }
  return createConnection(SOCKET_PATH);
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
      reject(new Error("pi-chisel daemon probe timed out"));
    }, 1000);
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify({ action: "info" }) + "\n"));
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
    try {
      await daemonProbe();
      return;
    } catch {
      throw new Error(
        `pi-chisel: daemon at ${DAEMON_ADDR} is unreachable. It is configured ` +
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
        await rm(SOCKET_PATH, { force: true });
      } catch {
        // stale socket removal is best-effort
      }
    }
  }
  if (SOCKET_OVERRIDE) {
    throw new Error(
      `pi-chisel: no daemon at ${SOCKET_PATH}. PI_CHISEL_SOCKET points at a ` +
        "managed daemon; no local fallback is spawned. Start the remote " +
        "daemon and its tunnel, then retry.",
    );
  }
  await mkdir(dirname(SOCKET_PATH), { recursive: true });
  if (!existsSync(DAEMON_PATH)) throw new Error(`pi-chisel daemon not found at ${DAEMON_PATH}`);
  const child = spawn(process.execPath, [DAEMON_PATH], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, PI_CHISEL_SOCKET: SOCKET_PATH },
  });
  child.unref();
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (await socketExists(SOCKET_PATH)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`pi-chisel daemon did not create ${SOCKET_PATH}`);
}

async function daemonRequest<T = unknown>(action: string, params: Record<string, Json> = {}): Promise<T> {
  await ensureDaemon();
  return new Promise((resolve, reject) => {
    const sock = connectDaemon();
    let data = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`pi-chisel daemon timeout for ${action}`));
    }, 15_000);
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify({ action, ...params }) + "\n"));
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
        if (res.ok === false) reject(new Error(res.error || `pi-chisel daemon rejected ${action}`));
        else resolve(res as T);
      } catch (e) {
        reject(e);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Event poller — push notifications to the Pi UI (client/tunnel lifecycle)
// ---------------------------------------------------------------------------

type ChiselEvent = {
  cursor: number;
  type: string;
  client_id?: string;
  server_id?: string;
  dest?: string;
  port?: number;
  tunnels?: string[];
  remote?: string;
};

function startEventPoller(
  ctx: { ui: { notify: (msg: string, level: string) => void } },
  initialCursor = 0,
) {
  let cursor = initialCursor;
  let running = true;
  const timer = setInterval(tick, EVENT_POLL_INTERVAL_MS);

  async function tick() {
    if (!running) return;
    try {
      const res = await daemonRequest<{ events: ChiselEvent[]; cursor: number }>("events", { since: cursor });
      cursor = res.cursor;
      for (const evt of res.events) {
        if (evt.type === "client_registered") {
          ctx.ui.notify(
            `[chisel] tunnel client registered: ${evt.dest} (${(evt.tunnels || []).join(", ")}) from ${evt.remote ?? "?"} — client ${evt.client_id}`,
            "info",
          );
        } else if (evt.type === "client_exit" || evt.type === "client_expired") {
          ctx.ui.notify(`[chisel] tunnel client gone (${evt.type}): ${evt.client_id}`, "warning");
        } else if (evt.type === "server_started") {
          ctx.ui.notify(`[chisel] server listening on :${evt.port} (server ${evt.server_id})`, "info");
        } else if (evt.type === "server_exited" || evt.type === "server_stopped") {
          ctx.ui.notify(`[chisel] server ${evt.server_id} stopped (${evt.type})`, "warning");
        }
      }
    } catch {
      // Daemon may be restarting; poll loop will retry.
    }
  }

  tick();
  return {
    stop: () => {
      running = false;
      clearInterval(timer);
    },
  };
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function piChiselExtension(pi: ExtensionAPI) {
  if (DISABLED) return;

  let poller: { stop: () => void } | null = null;

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.hasUI) {
      ctx.ui.notify(`[chisel] shim dir: ${shimDir()} (managed daemon: ${MANAGED_DAEMON ? "yes" : "local"})`, "info");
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

  pi.on("session_shutdown", async () => {
    if (poller) {
      poller.stop();
      poller = null;
    }
  });

  // ---- Discovery ----------------------------------------------------------

  pi.registerTool({
    name: "chisel_info",
    label: "Chisel: info",
    description:
      "Show pi-chisel daemon status: control channel, chisel binary, server/client counts, and the PATH directory containing the controlled chisel shim.",
    parameters: Type.Object({}),
    async execute() {
      try {
        const res = await daemonRequest("info");
        return jsonResult({
          socket_path: SOCKET_PATH,
          managed_daemon: MANAGED_DAEMON,
          shim_dir: shimDir(),
          daemon: res,
        });
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  // ---- Servers (operator side) ---------------------------------------------

  pi.registerTool({
    name: "chisel_serve",
    label: "Chisel: start server",
    description:
      "Start a chisel SERVER (reverse-mode reverse-tunnel listener) on the daemon host (kali-halo). Returns the destination boxes should dial plus the exact client command template.",
    parameters: Type.Object({
      port: Type.Number({ description: "Server listen port", minimum: 1, maximum: 65535 }),
      reverse: Type.Optional(Type.Boolean({ description: "Reverse mode (R: tunnels from clients)", default: true })),
      socks5: Type.Optional(Type.Boolean({ description: "Enable SOCKS5 (-R:socks tunnels)", default: false })),
      auth: Type.Optional(Type.Boolean({ description: "Require the shared token via --auth-file", default: true })),
      label: Type.Optional(Type.String({ description: "Human label, e.g. engagement name" })),
    }),
    async execute(_id, p) {
      try {
        const res = await daemonRequest<{ server: { id: string; port: number } }>("server_start", {
          port: p.port,
          reverse: p.reverse ?? true,
          socks5: p.socks5 ?? false,
          auth: p.auth ?? true,
          label: p.label ?? "",
        });
        return jsonResult(res.server);
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "chisel_servers",
    label: "Chisel: list servers",
    description: "List chisel servers managed by the daemon, with liveness and log paths.",
    parameters: Type.Object({}),
    async execute() {
      try {
        return jsonResult(await daemonRequest("servers"));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "chisel_serve_stop",
    label: "Chisel: stop server",
    description: "Stop a managed chisel server (kills the process; tunnels attached to it stop carrying traffic).",
    parameters: Type.Object({
      server_id: Type.String({ description: "Server ID from chisel_servers" }),
      force: Type.Optional(Type.Boolean({ description: "SIGKILL instead of SIGTERM", default: false })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("server_stop", { server_id: p.server_id, force: p.force ?? false }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  // ---- Managed clients on kali (outbound direction) -------------------------

  pi.registerTool({
    name: "chisel_client_start",
    label: "Chisel: start client on kali",
    description:
      "Start a chisel CLIENT process on the daemon host (kali). Outbound direction: kali dials a remote chisel SERVER; the tunnels' R: ports become local listeners ON KALI, so tools running on kali reach the far side. Use this when the chisel server already exists elsewhere (a box, a VPS) and kali should be the dialing side. The symmetric alternative to chisel_serve (which makes kali the SERVER).",
    parameters: Type.Object({
      dest: Type.String({ description: "Remote chisel server URL, e.g. http://10.129.x.x:9999" }),
      tunnels: Type.Array(Type.String(), {
        description: 'Tunnel specs, e.g. ["R:3891:10.0.0.5:389"] or ["R:socks"]; R: ports turn into listeners on kali',
        minItems: 1,
      }),
      auth: Type.Optional(Type.String({ description: "Remote server auth user:pass, if the server requires it" })),
      socks5: Type.Optional(Type.Boolean({ description: "Enable SOCKS5 (R:socks tunnels)", default: false })),
      label: Type.Optional(Type.String({ description: "Human label" })),
      binary: Type.Optional(Type.String({ description: "chisel binary path on kali", default: "chisel" })),
    }),
    async execute(_id, p) {
      try {
        for (const spec of p.tunnels) {
          if (!parseTunnelSpec(spec)) {
            throw new Error(`invalid tunnel spec: ${spec} (want R|L:port:host:port or R:socks)`);
          }
        }
        return jsonResult(
          await daemonRequest("client_start", {
            dest: p.dest,
            tunnels: p.tunnels,
            auth: p.auth ?? "",
            socks5: p.socks5 ?? false,
            label: p.label ?? "",
            bin: p.binary ?? undefined,
          }),
        );
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "chisel_client_list",
    label: "Chisel: managed clients",
    description: "List chisel CLIENT processes managed on the daemon host (kali dialing out), with liveness and log paths.",
    parameters: Type.Object({}),
    async execute() {
      try {
        return jsonResult(await daemonRequest("managed_clients"));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "chisel_client_stop",
    label: "Chisel: stop managed client",
    description: "Stop a managed chisel client process on the daemon host (kills its local R: listeners).",
    parameters: Type.Object({
      client_id: Type.String({ description: "Managed client ID (cl…) from chisel_client_list" }),
      force: Type.Optional(Type.Boolean({ description: "SIGKILL instead of SIGTERM", default: false })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("client_stop", { client_id: p.client_id, force: p.force ?? false }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  // ---- Connect generator + registry -----------------------------------------

  pi.registerTool({
    name: "chisel_connect",
    label: "Chisel: build client command",
    description:
      "Two modes. mode=command (default): return the exact one-shot command to run ON THE BOX (via sliver_exec / nc_exec) so the chisel client backgrounds itself, self-registers with this daemon, and survives the exec context. mode=note: pre-register a registry entry for a client command the agent already ran without registration support.",
    parameters: Type.Object({
      dest: Type.String({
        description: "Server destination the box dials, e.g. http://10.10.15.211:9999 (from chisel_serve)",
      }),
      tunnels: Type.Array(Type.String(), {
        description: 'Tunnel specs, e.g. ["R:3891:192.168.100.1:389","R:6361:192.168.100.1:636","R:4451:192.168.100.1:445"] or ["R:socks"]',
        minItems: 1,
      }),
      mode: Type.Optional(Type.Union([Type.Literal("command"), Type.Literal("note")], { default: "command" })),
      control_url: Type.Optional(
        Type.String({
          description:
            "Override for the box-side control URL. Default: derived from the dest host (the tunnel endpoint is always kali, so the control channel lives there too). Only pass this for NAT or unusual layouts.",
        }),
      ),
      label: Type.Optional(Type.String({ description: "Engagement/box label" })),
      binary: Type.Optional(Type.String({ description: "chisel binary path on the box", default: "chisel" })),
      log_path: Type.Optional(Type.String({ description: "Client log path on the box", default: "/tmp/pi-chisel-client.log" })),
    }),
    async execute(_id, p) {
      try {
        for (const spec of p.tunnels) {
          if (!parseTunnelSpec(spec)) {
            throw new Error(`invalid tunnel spec: ${spec} (want R|L:port:host:port or R:socks)`);
          }
        }
        const info = await daemonRequest<{
          token?: string;
          control_bind?: string | null;
          control_port?: number | null;
        }>("info");
        // If dest matches a managed server with auth, the client must carry
        // --auth user:pass (chisel reject-tunnel auth, distinct from the
        // control-channel token). Keep it SEPARATE from tunnels (passed to
        // buildRemoteClientCommand as auth, not folded into the tunnel list).
        const serversRes = await daemonRequest<{ servers: Array<{ port: number; auth: boolean; client_auth?: string }> }>("servers").catch(() => ({ servers: [] }));
        // Destination port of the server URL, e.g. http://10.10.15.211:9999.
        const destPort = Number(/^\S+?:(\d+)(?:\/)?$/.exec(p.dest)?.[1]);
        const match = serversRes.servers.find((s) => s.port === destPort);
        const auth = match && match.auth && match.client_auth ? match.client_auth : undefined;
        if (p.mode === "note") {
          return jsonResult(
            await daemonRequest("clients_register", {
              dest: p.dest,
              tunnels: p.tunnels,
              label: p.label ?? "",
              source: "pi-note",
            }),
          );
        }
        // Control URL: same host as the tunnel endpoint (the endpoint is
        // always kali) unless the operator passes an explicit override
        // (NAT / unusual layouts). Never derived from daemon-side config.
        const controlUrl =
          p.control_url ||
          deriveControlUrl(p.dest, Number(info.control_port || 14442)) ||
          "";
        if (!info.control_bind || !controlUrl || !info.token) {
          return jsonResult({
            command: buildRemoteClientCommand({
              binary: p.binary ?? "chisel",
              dest: p.dest,
              tunnels: p.tunnels,
              auth,
              controlUrl: "",
              token: "",
              label: p.label,
              logPath: p.log_path,
            }),
            warning:
              "daemon has no control channel bound: the client will run but cannot self-register. Run chisel_connect mode=note after starting it, or enable the control channel on the daemon host (PI_CHISEL_CONTROL_BIND).",
          });
        }
        return jsonResult({
          command: buildRemoteClientCommand({
            binary: p.binary ?? "chisel",
            dest: p.dest,
            tunnels: p.tunnels,
            auth,
            controlUrl,
            token: info.token,
            label: p.label,
            logPath: p.log_path,
          }),
          ...(auth ? { auth_used: auth } : {}),
          run_via: "sliver_exec / nc_exec on the box",
          note: "Run once on the box. Registration lands in chisel_tunnels within seconds; verify with probe=true.",
        });
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "chisel_tunnels",
    label: "Chisel: tunnels",
    description:
      "List the tunnel registry: every registered chisel client with its R:/L: mappings on the operator host. probe=true TCP-checks each local listener port so you know which tunnels actually carry traffic.",
    parameters: Type.Object({
      probe: Type.Optional(Type.Boolean({ description: "TCP-probe each local tunnel port (alive=true/false)", default: false })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("tunnels", { probe: p.probe ?? false }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "chisel_clients",
    label: "Chisel: clients",
    description: "List registered chisel clients (including recently exited ones).",
    parameters: Type.Object({}),
    async execute() {
      try {
        return jsonResult(await daemonRequest("clients"));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "chisel_probe",
    label: "Chisel: probe tunnel port",
    description:
      "Probe a local tunnel port on the daemon host. IMPORTANT: a bare TCP connect is weak for a chisel listener — chisel accepts the local connect immediately and only then dials the far side, so a silent service (SMB/LDAPS send no banner) yields 'listening', NOT dead. verdict distinguishes: refused (no listener/chisel down), listening (local connect ok, no bytes — service silent/slow, tunnel likely fine), responsive (bytes came back). alive=true on listening|responsive. Optional send (base64 payload) writes a probe request first so a request-response service becomes responsive.",
    parameters: Type.Object({
      port: Type.Number({ description: "Local port on the operator host, e.g. R:3891", minimum: 1, maximum: 65535 }),
      timeout_ms: Type.Optional(Type.Number({ description: "Connect/read timeout", default: 800, minimum: 50 })),
      send: Type.Optional(Type.String({ description: "Optional base64 probe payload to write after connect (e.g. an LDAP/SMB initiate)" })),
      expect_bytes: Type.Optional(Type.Number({ description: "Bytes of response needed to count the service as responsive", default: 1, minimum: 1 })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(
          await daemonRequest("probe", {
            port: p.port,
            timeout_ms: p.timeout_ms ?? 800,
            ...(p.send ? { send: p.send } : {}),
            ...(p.expect_bytes ? { expect_bytes: p.expect_bytes } : {}),
          }),
        );
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "chisel_close",
    label: "Chisel: close client",
    description:
      "Remove a client from the registry. If the client process is local and recognized as chisel, also kill it (force=SIGKILL). Remote box clients are only un-registered — kill the process on the box separately.",
    parameters: Type.Object({
      client_id: Type.String({ description: "Client ID from chisel_clients / chisel_tunnels" }),
      force: Type.Optional(Type.Boolean({ description: "SIGKILL instead of SIGTERM for local processes", default: false })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("close_client", { client_id: p.client_id, force: p.force ?? false }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  // ---- Ops ------------------------------------------------------------------

  pi.registerTool({
    name: "chisel_logs",
    label: "Chisel: logs",
    description: "Tail captured chisel -v logs: daemon-managed servers (kind=server) or locally adopted children (kind=child). Debug handshakes, auth rejections, tunnel drops.",
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("server"), Type.Literal("child")], { description: "Log source" }),
      id: Type.String({ description: "Server ID (sv…) or child ID (a…) from chisel_servers / chisel_info" }),
      max_bytes: Type.Optional(Type.Number({ description: "Bytes to read from the end", default: 65536, minimum: 1 })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("logs", { kind: p.kind, id: p.id, max_bytes: p.max_bytes ?? 65536 }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "chisel_events",
    label: "Chisel: events",
    description: "Daemon events (server start/stop, client register/exit/expiry, adoption). Pass cursor from a previous response to get only new events.",
    parameters: Type.Object({
      since: Type.Optional(Type.Number({ description: "Event cursor", default: 0, minimum: 0 })),
    }),
    async execute(_id, p) {
      try {
        return jsonResult(await daemonRequest("events", { since: p.since ?? 0 }));
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  // ---- /chisel command --------------------------------------------------------

  pi.registerCommand("chisel", {
    description: "pi-chisel controls — usage: /chisel [status|reconnect|disconnect]",
    handler: async (args, ctx) => {
      const cmd = args.trim().toLowerCase();
      const ui = ctx.ui;
      try {
        if (cmd === "" || cmd === "status") {
          const info = await daemonRequest<{
            servers?: number;
            clients?: number;
            managed_clients?: number;
            control_bind?: string | null;
            control_port?: number | null;
            state_file?: string;
          }>("info");
          ui.notify(
            [
              `pi-chisel: daemon reachable`,
              MANAGED_DAEMON ? `managed daemon: ${DAEMON_ADDR || SOCKET_PATH}` : `local daemon: ${SOCKET_PATH}`,
              `servers: ${info.servers ?? "?"}, clients: ${info.clients ?? "?"}, managed clients: ${info.managed_clients ?? "?"}`,
              info.control_bind
                ? `control: listening on ${info.control_bind}:${info.control_port ?? 14442} (URL derived per chisel_connect from dest host)`
                : "control: <not bound (boxes cannot register)>",
              info.state_file ? `state: ${info.state_file}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            "info",
          );
          return;
        }
        if (cmd === "reconnect" || cmd === "disconnect") {
          // The daemon is the long-lived side; the extension is stateless per
          // request. Reconnect = re-probe; disconnect = stop the event poller.
          if (cmd === "reconnect") {
            await daemonProbe();
            ui.notify("pi-chisel: daemon reachable", "info");
          } else {
            poller?.stop();
            poller = null;
            ui.notify("pi-chisel: event notifications paused (reconnect to resume)", "info");
          }
          return;
        }
        ui.notify("pi-chisel: usage — /chisel [status|reconnect|disconnect]", "info");
      } catch (e) {
        ui.notify(`pi-chisel: ${e instanceof Error ? e.message : String(e)}`, "error");
      }
    },
  });
}
