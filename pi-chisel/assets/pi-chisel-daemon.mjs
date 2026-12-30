#!/usr/bin/env node
/**
 * pi-chisel daemon — tunnel broker for pi-chisel.
 *
 * Runs on the operator host (kali-halo). It owns:
 *   - chisel SERVER processes it spawned (reverse-mode listeners)
 *   - the tunnel REGISTRY: what tunnels which chisel CLIENT exposes right now
 *
 * Clients live on compromised boxes and register themselves over the control
 * channel (HTTP POST + shared token, bound to the tun0/LAN address), because
 * the agent starts them with a plain exec call and they cannot SSH here.
 * Processes adopted via the local shim channel are verified with a PID check
 * before being trusted, so a daemon restart re-adopts live tunnels instead
 * of losing them.
 *
 * Local control plane: JSON-lines over a unix socket (same protocol style as
 * pi-nc-daemon). Remote control plane: tiny HTTP API for register/exit only.
 */

import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
  openSync,
  readSync,
  closeSync,
} from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function defaultStateDir() {
  if (process.env.XDG_STATE_HOME) return join(process.env.XDG_STATE_HOME, "pi-chisel");
  return join(homedir(), ".local", "state", "pi-chisel");
}

const BASE_DIR = process.env.PI_CHISEL_DIR?.trim() || defaultStateDir();
const SOCKET_PATH =
  process.env.PI_CHISEL_SOCKET?.trim() || join(BASE_DIR, "daemon.sock");
const STATE_FILE = join(BASE_DIR, "state.json");
const LOG_DIR = join(BASE_DIR, "logs");
const AUTH_DIR = join(BASE_DIR, "auth");

// Control channel for boxes (remote registration). The BIND address is
// static (0.0.0.0 on kali) — per-engagement addresses (tun0!) must never
// live in daemon config. The URL boxes are told to dial is derived per call
// by chisel_connect from the `dest` host (same host as the tunnel endpoint:
// the endpoint is always kali) with an optional explicit override.
const CONTROL_BIND = process.env.PI_CHISEL_CONTROL_BIND?.trim() || "";
const CONTROL_PORT = Number(process.env.PI_CHISEL_CONTROL_PORT || 14442);

const CHISEL_BIN =
  process.env.PI_CHISEL_BIN?.trim() ||
  (process.env.PI_CHISEL_REAL?.trim() || "chisel");

const CLIENT_TTL_MS = Number(process.env.PI_CHISEL_CLIENT_TTL_MS || 120_000);
const MAX_EVENTS = 500;
const MAX_LOG_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** @type {Map<string, object>} managed chisel server processes */
const servers = new Map();
/** @type {Map<string, object>} adopted local child processes (shim path) */
const adopted = new Map();
/** @type {Map<string, object>} registered clients + their tunnel maps */
const clients = new Map();
/** @type {Map<string, object>} daemon-managed chisel client processes (kali dials out) */
const managedClients = new Map();

const events = [];
let nextCursor = 1;
let nextServer = 1;
let nextClient = 1;

let authToken = "";

function now() {
  return new Date().toISOString();
}

function emitEvent(type, fields = {}) {
  const entry = { cursor: nextCursor++, type, ts: now(), ...fields };
  events.push(entry);
  while (events.length > MAX_EVENTS) events.shift();
}

function saveState() {
  try {
    const data = {
      version: 1,
      saved_at: now(),
      servers: [...servers.values()].map(toJson),
      adopted: [...adopted.values()].map(toJson),
      clients: [...clients.values()].map(toJson),
      managed_clients: [...managedClients.values()].map(toJson),
    };
    writeFileSync(STATE_FILE, `${JSON.stringify(data, null, 2)}\n`);
  } catch {
    // state persistence is best-effort
  }
}
let saveTimer = null;
function saveStateSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveState();
  }, 100);
}

function toJson(v) {
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "server" || k === "child" || k === "proc") continue; // live handles
      out[k] = x;
    }
    return out;
  }
  return v;
}

function loadState() {
  let data;
  try {
    data = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return;
  }
  if (!data || typeof data !== "object") return;
  for (const s of data.servers || []) {
    s.exited_at = undefined; // recomputed by pidCheck below
    servers.set(String(s.id), s);
    const n = Number(String(s.id).slice(1));
    if (Number.isFinite(n) && n >= nextServer) nextServer = n + 1;
    if (pidAlive(s.pid) && procIsChisel(s.pid)) {
      s.adopted = "restarted-daemon";
      emitEvent("server_adopted", { server_id: s.id, pid: s.pid });
    } else if (s.pid) {
      s.exited_at = s.exited_at || now();
    }
  }
  for (const a of data.adopted || []) {
    adopted.set(String(a.id), a);
    if (pidAlive(a.pid) && procIsChisel(a.pid)) {
      emitEvent("child_adopted", { id: a.id, pid: a.pid });
    } else {
      a.exited_at = a.exited_at || now();
    }
  }
  for (const c of data.clients || []) {
    clients.set(String(c.id), c);
    const n = Number(String(c.id).slice(1));
    if (Number.isFinite(n) && n >= nextClient) nextClient = n + 1;
  }
  for (const c of data.managed_clients || []) {
    managedClients.set(String(c.id), c);
    if (pidAlive(c.pid) && procIsChisel(c.pid)) {
      emitEvent("client_adopted", { client_id: c.id, pid: c.pid });
    } else {
      c.exited_at = c.exited_at || now();
    }
    const n = Number(/^cl(\d+)$/.exec(String(c.id))?.[1]);
    if (Number.isFinite(n) && n >= nextClient) nextClient = n + 1;
  }
}

// ---------------------------------------------------------------------------
// PID helpers (Linux-first, portable fallbacks)
// ---------------------------------------------------------------------------

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** Guard against PID reuse: verify /proc/<pid>/cmdline mentions chisel. */
function procIsChisel(pid) {
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return /\bchisel\b/.test(cmd);
  } catch {
    // Non-Linux or unreadable: trust the PID check alone.
    return true;
  }
}

function killPid(pid, signal = "SIGTERM") {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Auth token (shared secret for the box-facing control channel)
// ---------------------------------------------------------------------------

function tokenFile() {
  return process.env.PI_CHISEL_TOKEN_FILE?.trim() || join(BASE_DIR, "token");
}

function loadToken() {
  const candidates = [];
  if (process.env.PI_CHISEL_TOKEN?.trim()) return process.env.PI_CHISEL_TOKEN.trim();
  if (process.env.PI_CHISEL_TOKEN_FILE) candidates.push(process.env.PI_CHISEL_TOKEN_FILE);
  candidates.push(join(BASE_DIR, "token"));
  for (const p of candidates) {
    try {
      const t = readFileSync(p, "utf8").trim();
      if (t) return t;
    } catch {}
  }
  // Generate and persist a fresh token (0600) so restarts keep it stable.
  const t = randomBytes(16).toString("hex");
  try {
    writeFileSync(tokenFile(), `${t}\n`, { mode: 0o600 });
  } catch {}
  return t;
}

const CHISEL_AUTH_USER = "chisel";

function authFileFor(serverId) {
  // chisel 1.10+ --authfile is a users.json: {"<user:pass>": ["<addr-regex>", ...]}.
  // This replaced the old htpasswd-style --auth-file; a wrong format here
  // makes the server refuse to start (unknown flag) or rejects every client.
  mkdirSync(AUTH_DIR, { recursive: true });
  const p = join(AUTH_DIR, `server-${serverId}.auth.json`);
  writeFileSync(
    p,
    JSON.stringify({ [`${CHISEL_AUTH_USER}:${authToken}`]: [""] }, null, 2) + "\n",
    { mode: 0o600 },
  );
  return p;
}

// ---------------------------------------------------------------------------
// Managed processes (servers + adopted children)
// ---------------------------------------------------------------------------

function logPathFor(kind, id) {
  return join(LOG_DIR, `${kind}-${id}.log`);
}

function spawnManaged(kind, id, bin, args, logPath, extra) {
  let child;
  let logFd;
  try {
    logFd = openSync(logPath, "a");
    child = spawn(bin, args, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: process.env,
    });
  } catch (e) {
    throw new Error(`failed to spawn ${bin}: ${e?.message || e}`);
  } finally {
    // The child holds its own dup of the fd; the daemon copy can close.
    if (logFd !== undefined) {
      try {
        closeSync(logFd);
      } catch {}
    }
  }
  const record = {
    id,
    log_path: logPath,
    started_at: now(),
    pid: child.pid,
    exited_at: undefined,
    chisel_bin: bin,
    ...extra,
  };
  child.on("exit", (code, sig) => {
    record.exited_at = now();
    record.exit_code = code;
    record.exit_signal = sig;
    emitEvent(`${kind}_exited`, { [`${kind}_id`]: id, pid: record.pid, code, signal: sig });
    saveStateSoon();
  });
  child.unref();
  return record;
}

function startServer({ port, reverse = true, socks5 = false, auth = true, bin, label = "" }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid port: ${port}`);
  }
  for (const s of servers.values()) {
    if (!s.exited_at && s.port === port) {
      throw new Error(`port ${port} already used by ${s.id} (running)`);
    }
  }
  const id = `sv${nextServer++}`;
  const logPath = logPathFor("server", id);
  mkdirSync(LOG_DIR, { recursive: true });

  const args = ["server", "--port", String(port)];
  if (reverse) args.push("--reverse");
  if (socks5) args.push("--socks5");
  args.push("-v");
  const useAuth = auth !== false;
  if (useAuth) args.push("--authfile", authFileFor(id));

  const record = spawnManaged("server", id, bin || CHISEL_BIN, args, logPath, {
    port,
    reverse: reverse !== false,
    socks5: !!socks5,
    auth: useAuth,
    label,
    source: "pi-tool",
  });
  servers.set(id, record);
  emitEvent("server_started", { server_id: id, port, pid: record.pid });
  saveStateSoon();
  return serverSummary(record);
}

/**
 * Start a chisel CLIENT process on the daemon host (kali). The daemon host
 * dials a remote chisel SERVER and the tunnel specs' R: ports become local
 * listeners on kali (chisel semantics: R: is where the client dialed FROM).
 * This is the symmetric case of startServer: still "endpoint kali", but the
 * direction is outbound — e.g. kali reaching an internal net through a
 * chisel server already deployed elsewhere.
 */
function startClient({ dest, tunnels = [], auth, bin, label = "", socks5 = false }) {
  if (!dest || typeof dest !== "string") throw new Error("dest is required for a client");
  if (!Array.isArray(tunnels) || tunnels.length === 0) {
    throw new Error("tunnels is required (e.g. [\"R:3891:10.0.0.5:389\"] or [\"R:socks\"])");
  }
  const id = `cl${nextClient++}`;
  const logPath = logPathFor("client", id);
  mkdirSync(LOG_DIR, { recursive: true });

  const args = ["client", String(dest)];
  if (socks5) args.push("--socks5");
  if (auth) args.push("--auth", String(auth));
  args.push("-v", ...tunnels.map(String));

  const record = spawnManaged("client", id, bin || CHISEL_BIN, args, logPath, {
    dest: String(dest),
    tunnels: tunnels.map(String),
    label,
    source: "pi-tool",
    auth: auth ? true : false,
  });
  managedClients.set(id, record);
  emitEvent("client_started", { client_id: id, dest: record.dest, tunnels: record.tunnels });
  saveStateSoon();
  return managedClientSummary(record);
}

function managedClientSummary(c) {
  return {
    id: c.id,
    dest: c.dest,
    tunnels: c.tunnels,
    label: c.label,
    source: c.source,
    pid: c.pid,
    started_at: c.started_at,
    exited_at: c.exited_at,
    exit_code: c.exit_code,
    log_path: c.log_path,
    running: !c.exited_at && pidAlive(c.pid),
  };
}

function readTail(path, maxBytes = MAX_LOG_BYTES) {
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    return { path, exists: false, text: "" };
  }
  let fd;
  try {
    const start = Math.max(0, size - maxBytes);
    fd = openSync(path, "r");
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return { path, exists: true, total_bytes: size, text: buf.toString("utf8") };
  } catch (e) {
    return { path, exists: true, text: `error reading log: ${e?.message || e}` };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function stopProcess(record, { force = false } = {}) {
  if (!record || record.exited_at) return { stopped: false, reason: "not running" };
  const ok = killPid(record.pid, force ? "SIGKILL" : "SIGTERM");
  if (ok) {
    record.exited_at = now();
    record.exit_signal = force ? "SIGKILL" : "SIGTERM";
  }
  return { stopped: ok, pid: record.pid };
}

// ---------------------------------------------------------------------------
// Registry (clients + tunnels)
// ---------------------------------------------------------------------------

function clientIsLive(c) {
  return Date.now() - Date.parse(c.last_seen_at || c.registered_at || 0) < CLIENT_TTL_MS;
}

function registerClient({ event, tunnels, dest, label, source, pid, remote }) {
  // Identity: same dest + same first tunnel spec → same logical client (update).
  const keyTunnel = Array.isArray(tunnels) && tunnels.length ? tunnels[0] : "";
  let existing;
  for (const c of clients.values()) {
    if (c.dest === dest && (c.tunnels || [])[0] === keyTunnel && !c.exited_at) {
      existing = c;
      break;
    }
  }
  const ts = now();
  if (event === "exit") {
    if (existing) {
      existing.exited_at = ts;
      emitEvent("client_exit", { client_id: existing.id, dest, pid });
      saveStateSoon();
      return { client_id: existing.id, updated: true };
    }
    return { client_id: undefined, updated: false };
  }
  if (existing) {
    existing.last_seen_at = ts;
    existing.remote = remote || existing.remote;
    existing.label = label || existing.label;
    existing.pid = pid || existing.pid;
    existing.source = source || existing.source;
    if (Array.isArray(tunnels) && tunnels.length) existing.tunnels = tunnels;
    emitEvent("client_heartbeat", { client_id: existing.id });
    saveStateSoon();
    return { client_id: existing.id, updated: true };
  }
  const id = `c${nextClient++}`;
  const rec = {
    id,
    dest: dest || "",
    tunnels: Array.isArray(tunnels) ? tunnels : [],
    label: label || "",
    source: source || "inline",
    pid: Number(pid) || undefined,
    remote: remote || "",
    registered_at: ts,
    last_seen_at: ts,
    exited_at: undefined,
  };
  clients.set(id, rec);
  emitEvent("client_registered", {
    client_id: id,
    dest: rec.dest,
    tunnels: rec.tunnels,
    remote: rec.remote,
  });
  saveStateSoon();
  return { client_id: id, updated: false };
}

function clientSummary(c) {
  return {
    id: c.id,
    label: c.label,
    source: c.source,
    remote: c.remote,
    dest: c.dest,
    tunnels: c.tunnels,
    pid: c.pid,
    registered_at: c.registered_at,
    last_seen_at: c.last_seen_at,
    exited_at: c.exited_at,
    live: !c.exited_at && clientIsLive(c),
  };
}

function serverSummary(s) {
  return {
    id: s.id,
    port: s.port,
    reverse: s.reverse,
    socks5: s.socks5,
    auth: s.auth,
    // What a client must pass to satisfy --authfile: `--auth user:pass`.
    client_auth: s.auth ? `${CHISEL_AUTH_USER}:${authToken}` : undefined,
    label: s.label,
    source: s.source,
    pid: s.pid,
    started_at: s.started_at,
    exited_at: s.exited_at,
    exit_code: s.exit_code,
    log_path: s.log_path,
    running: !s.exited_at && pidAlive(s.pid),
  };
}

/**
 * Probe a local tunnel port on the daemon host.
 *
 * A bare TCP connect is a weak signal for a chisel listener: the chisel
 * tunnel accepts the local connect immediately and only THEN dials the far
 * side, so `connect` succeeding does not mean the remote service answered.
 * If the remote service sends no banner (SMB/445, LDAPS/636) nothing comes
 * back — but that is NOT "dead". Distinguish:
 *   refused     - local connect failed (no listener / chisel down)
 *   listening   - local connect ok, no bytes came back within the window
 *                 (chisel accepted; far side silent or slow — do NOT read
 *                  this as failure)
 *   responsive  - local connect ok AND bytes arrived (service spoke)
 *
 * Optional `send` writes a probe payload first (e.g. an LDAP/SMB initiate)
 * so a service that only answers a request becomes observable.
 * `alive` is kept for backward compat: true on listening|responsive.
 */
function tcpProbe(port, { timeoutMs = 800, send, expectBytes = 1 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let received = 0;
    let sock;
    let timer;
    const finish = (verdict, extra = {}) => {
      if (settled) return;
      settled = true;
      if (sock) sock.destroy();
      if (timer) clearTimeout(timer);
      resolve({ verdict, alive: verdict === "listening" || verdict === "responsive", bytes_received: received, ...extra });
    };
    sock = createConnection({ host: "127.0.0.1", port });
    timer = setTimeout(() => {
      // Only reached before connect -> local connect did not complete in time.
      finish("refused");
    }, timeoutMs);
    sock.on("connect", () => {
      clearTimeout(timer);
      if (send) {
        try {
          sock.write(send);
        } catch {
          // write failure is handled by the socket error/close handlers
        }
      }
      // Local connect succeeded: chisel accepted. Wait the window for response
      // bytes; no bytes -> listening (NOT dead).
      timer = setTimeout(() => finish("listening"), timeoutMs);
      sock.on("data", (chunk) => {
        received += chunk.length;
        if (received >= expectBytes) finish("responsive");
      });
      sock.on("close", () => finish(received >= expectBytes ? "responsive" : "listening"));
      sock.on("error", () => finish(received >= expectBytes ? "responsive" : "listening"));
    });
    sock.on("error", () => finish("refused"));
  });
}

function parseTunnelPort(spec) {
  // "R:3891:192.168.100.1:389" → 3891 (local listener on the daemon host)
  const m = /^[LR]:(\d+):/i.exec(String(spec || ""));
  return m ? Number(m[1]) : undefined;
}

// ---------------------------------------------------------------------------
// Local control protocol (unix socket / TCP via SSH tunnel)
// ---------------------------------------------------------------------------

function recordKind(kind) {
  return kind === "server" || kind === "client" ? kind : undefined;
}

function recordLogPath(req, kind) {
  if (!kind || !req.id) return undefined;
  let rec;
  if (kind === "server") rec = servers.get(String(req.id));
  else if (kind === "client") rec = managedClients.get(String(req.id)) || adopted.get(String(req.id));
  if (!rec) throw new Error(`unknown ${kind}: ${req.id}`);
  return rec.log_path;
}

async function handle(req) {
  switch (req.action) {
    case "info":
      return {
        ok: true,
        socket_path: SOCKET_PATH,
        control_bind: CONTROL_BIND || null,
        control_port: CONTROL_BIND ? CONTROL_PORT : null,
        control_path: "/control",
        chisel_bin: CHISEL_BIN,
        servers: servers.size,
        clients: clients.size,
        managed_clients: managedClients.size,
        client_ttl_ms: CLIENT_TTL_MS,
        state_file: STATE_FILE,
        log_dir: LOG_DIR,
        event_cursor: nextCursor - 1,
      };
    case "events": {
      const since = typeof req.since === "number" ? req.since : 0;
      return { ok: true, events: events.filter((e) => e.cursor > since), cursor: nextCursor - 1 };
    }

    // ---- servers ----
    case "server_start":
      return { ok: true, server: startServer(req) };
    case "client_start":
      return { ok: true, client: startClient(req) };
    case "managed_clients":
      return { ok: true, clients: [...managedClients.values()].map(managedClientSummary) };
    case "client_stop": {
      const rec = managedClients.get(String(req.client_id));
      if (!rec) throw new Error(`unknown managed client: ${req.client_id}`);
      const res = stopProcess(rec, { force: req.force === true });
      emitEvent("client_stopped", { client_id: rec.id, pid: rec.pid });
      saveStateSoon();
      return { ok: true, ...res, client: managedClientSummary(rec) };
    }
    case "servers":
      return { ok: true, servers: [...servers.values()].map(serverSummary) };
    case "server_stop": {
      const rec = servers.get(String(req.server_id));
      if (!rec) throw new Error(`unknown server: ${req.server_id}`);
      const res = stopProcess(rec, { force: req.force === true });
      emitEvent("server_stopped", { server_id: rec.id, pid: rec.pid });
      saveStateSoon();
      return { ok: true, ...res, server: serverSummary(rec) };
    }
    case "logs": {
      const kind = recordKind(req.kind);
      const path = req.path || recordLogPath(req, kind);
      if (!path) throw new Error("logs: need id (server/client) or explicit path");
      return { ok: true, ...readTail(path, req.max_bytes || MAX_LOG_BYTES) };
    }

    // ---- adopted children (shim path) ----
    case "adopt": {
      const pid = Number(req.pid);
      if (!pidAlive(pid)) throw new Error(`pid ${pid} is not alive`);
      if (!procIsChisel(pid)) throw new Error(`pid ${pid} is not a chisel process`);
      const id = `a${pid}`;
      const rec = {
        id,
        pid,
        mode: req.mode,
        port: req.port,
        dest: req.dest,
        tunnels: req.tunnels,
        label: req.label || "",
        log_path: req.log_path,
        adopted_at: now(),
        exited_at: undefined,
      };
      adopted.set(id, rec);
      emitEvent("child_adopted", { id, pid, mode: req.mode });
      saveStateSoon();
      return { ok: true, adopted: rec };
    }
    case "adopted":
      return {
        ok: true,
        adopted: [...adopted.values()].map((a) => ({ ...a, running: !a.exited_at && pidAlive(a.pid) })),
      };
    case "kill": {
      const id = String(req.id);
      const rec = adopted.get(id) || servers.get(id);
      if (!rec) throw new Error(`unknown id: ${id}`);
      const res = stopProcess(rec, { force: req.force === true });
      saveStateSoon();
      return { ok: true, ...res };
    }

    // spawn_child: used by the chisel shim. The daemon owns the process so
    // tunnels survive exec contexts and shim death; the shim only blocks and
    // forwards signals. Logs go to a per-child file for chisel_logs.
    case "spawn_child": {
      const bin = String(req.bin || CHISEL_BIN);
      const argv = Array.isArray(req.argv) ? req.argv.map(String) : [];
      const id = `a${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
      const logPath = req.log_path || logPathFor("child", id);
      mkdirSync(LOG_DIR, { recursive: true });
      let child;
      let logFd;
      try {
        logFd = openSync(logPath, "a");
        child = spawn(bin, argv, { detached: true, stdio: ["ignore", logFd, logFd], env: process.env });
      } catch (e) {
        throw new Error(`spawn ${bin} failed: ${e?.message || e}`);
      } finally {
        if (logFd !== undefined) {
          try {
            closeSync(logFd);
          } catch {}
        }
      }
      const rec = {
        id,
        pid: child.pid,
        mode: req.mode,
        port: req.port,
        dest: req.dest,
        tunnels: req.tunnels,
        label: req.label || "",
        log_path: logPath,
        started_at: now(),
        exited_at: undefined,
      };
      adopted.set(id, rec);
      child.on("exit", (code, sig) => {
        rec.exited_at = now();
        rec.exit_code = code;
        rec.exit_signal = sig;
        emitEvent("child_exited", { id, pid: rec.pid, code, signal: sig });
        saveStateSoon();
      });
      child.unref();
      emitEvent("child_spawned", { id, pid: rec.pid, mode: req.mode });
      saveStateSoon();
      return { ok: true, child: { id, pid: rec.pid, log_path: logPath } };
    }
    case "child_status": {
      const rec = adopted.get(String(req.id)) || servers.get(String(req.id));
      if (!rec) throw new Error(`unknown id: ${req.id}`);
      const running = !rec.exited_at && pidAlive(rec.pid);
      return {
        ok: true,
        running,
        exited_at: rec.exited_at,
        exit_code: rec.exit_code,
        exit_signal: rec.exit_signal,
      };
    }

    // ---- registry ----
    case "clients":
      return { ok: true, clients: [...clients.values()].map(clientSummary) };
    case "tunnels": {
      const rows = [];
      for (const c of clients.values()) {
        if (c.exited_at) continue;
        const tunnels = [];
        for (const spec of c.tunnels || []) {
          const port = parseTunnelPort(spec);
          const probed = port && req.probe === true ? await tcpProbe(port) : undefined;
          // alive = local listener accepted the connect (or the service
          // answered); verdict distinguishes listening vs responsive so a
          // silent service (SMB/LDAPS) is not read as dead.
          tunnels.push({
            spec,
            local_port: port,
            alive: probed ? probed.alive : undefined,
            verdict: probed ? probed.verdict : undefined,
            bytes_received: probed ? probed.bytes_received : undefined,
          });
        }
        rows.push({ ...clientSummary(c), tunnels });
      }
      return { ok: true, tunnels: rows };
    }
    case "probe": {
      const port = Number(req.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`invalid port: ${req.port}`);
      }
      const send = typeof req.send === "string" ? Buffer.from(req.send, "base64") : undefined;
      const res = await tcpProbe(port, {
        timeoutMs: req.timeout_ms || 800,
        send,
        expectBytes: req.expect_bytes || 1,
      });
      return { ok: true, port, ...res };
    }
    case "close_client": {
      const rec = clients.get(String(req.client_id));
      if (!rec) throw new Error(`unknown client: ${req.client_id}`);
      let killed = false;
      if (rec.pid && pidAlive(rec.pid) && procIsChisel(rec.pid)) {
        killed = killPid(rec.pid, req.force ? "SIGKILL" : "SIGTERM");
      }
      rec.exited_at = now();
      emitEvent("client_closed", { client_id: rec.id, killed });
      saveStateSoon();
      return { ok: true, client: clientSummary(rec), killed };
    }

    default:
      throw new Error(`unknown action: ${req.action}`);
  }
}

// ---------------------------------------------------------------------------
// Local control listener (unix socket, JSON lines) — pi-nc-daemon style
// ---------------------------------------------------------------------------

mkdirSync(BASE_DIR, { recursive: true });
try {
  chmodSync(BASE_DIR, 0o700);
} catch {}
try {
  rmSync(SOCKET_PATH);
} catch {}

const control = createServer((socket) => {
  socket.setEncoding("utf8");
  let input = "";
  socket.on("data", (chunk) => {
    input += chunk;
    if (!input.includes("\n")) return;
    const line = input.slice(0, input.indexOf("\n"));
    input = "";
    Promise.resolve()
      .then(() => handle(JSON.parse(line)))
      .then((res) => socket.end(`${JSON.stringify(res)}\n`))
      .catch((e) => socket.end(`${JSON.stringify({ ok: false, error: e?.message || String(e) })}\n`));
  });
});
control.listen(SOCKET_PATH, () => {
  try {
    chmodSync(SOCKET_PATH, 0o666);
  } catch {}
});

// ---------------------------------------------------------------------------
// Remote control channel (boxes): register / heartbeat / exit, token-checked
// ---------------------------------------------------------------------------

if (CONTROL_BIND) {
  const http = createHttpServer((req, res) => {
    if (req.method !== "POST" || !req.url?.startsWith("/control")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "not found" }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) {
        res.writeHead(413);
        res.end();
        req.destroy();
      }
    });
    req.on("end", () => {
      let payload;
      try {
        payload = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid json" }));
        return;
      }
      if (payload.token !== authToken || (payload.event !== "register" && payload.event !== "exit")) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      const remote = `${req.socket.remoteAddress || "unknown"}`;
      const out = registerClient({
        event: payload.event,
        tunnels: payload.tunnels,
        dest: payload.dest,
        label: payload.label,
        source: payload.source || "inline",
        pid: payload.pid,
        remote,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`${JSON.stringify({ ok: true, ...out, ttl_ms: CLIENT_TTL_MS })}\n`);
    });
  });
  http.listen(CONTROL_PORT, CONTROL_BIND, () => {
    emitEvent("control_listening", { bind: CONTROL_BIND, port: CONTROL_PORT });
  });
}

authToken = loadToken();
loadState();

// Periodic housekeeping: expire stale client entries (announce once each).
setInterval(() => {
  for (const c of clients.values()) {
    if (!c.exited_at && !clientIsLive(c)) {
      c.expired_at = now();
      emitEvent("client_expired", { client_id: c.id, dest: c.dest });
      saveStateSoon();
    }
  }
  // Drop long-expired clients from memory (keep file small).
  if (clients.size > 200) {
    for (const [id, c] of clients) {
      if (c.exited_at && Date.now() - Date.parse(c.exited_at) > 24 * 3600_000) clients.delete(id);
    }
  }
}, 30_000).unref();

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
process.on("exit", () => {
  try {
    rmSync(SOCKET_PATH);
  } catch {}
});
