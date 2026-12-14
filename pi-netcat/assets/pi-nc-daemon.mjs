#!/usr/bin/env node
import { createServer } from "node:net";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const SOCKET_PATH = process.env.PI_NETCAT_SOCKET || join(tmpdir(), "pi-netcat", "pi-netcat.sock");
const MAX_BUFFER_BYTES = Number(process.env.PI_NETCAT_MAX_BUFFER_BYTES || 1024 * 1024);
const MAX_CLOSED_SESSIONS = Number(process.env.PI_NETCAT_MAX_CLOSED_SESSIONS || 100);
const MAX_EVENTS = Number(process.env.PI_NETCAT_MAX_EVENTS || 500);

/** @type {Map<string, { id: string, host: string, port: number, label: string, source: string, created_at: string, server: import("node:net").Server }>} */
const listeners = new Map();
/** @type {Map<string, { id: string, listener_id: string, remote: string, connected_at: string, closed_at?: string, last_output_at?: string, last_read_at?: string, last_write_at?: string, last_command?: string, bytes_in: number, bytes_out: number, socket: import("node:net").Socket, chunks: Buffer[], buffered: number }>} */
const sessions = new Map();

/** @type {Array<{ cursor: number, type: string, listener_id?: string, session_id?: string, remote?: string, host?: string, port?: number, ts: string }>} */
const events = [];
let nextCursor = 1;
let nextListener = 1;
let nextSession = 1;

function now() {
  return new Date().toISOString();
}

function emitEvent(type, fields = {}) {
  const entry = { cursor: nextCursor++, type, ts: now(), ...fields };
  events.push(entry);
  while (events.length > MAX_EVENTS) {
    events.shift();
  }
}

function pruneClosedSessions() {
  const closed = [...sessions.entries()]
    .filter(([, s]) => s.closed_at)
    .sort((a, b) => (a[1].closed_at || "").localeCompare(b[1].closed_at || ""));
  const excess = closed.length - MAX_CLOSED_SESSIONS;
  if (excess <= 0) return;
  for (let i = 0; i < Math.min(excess, closed.length); i++) {
    sessions.delete(closed[i][0]);
  }
}

function markSessionClosed(sessionId, session) {
  if (session.closed_at) return false;
  session.closed_at = now();
  emitEvent("session_closed", {
    session_id: sessionId,
    listener_id: session.listener_id,
    remote: session.remote,
  });
  pruneClosedSessions();
  return true;
}

function listenerSummary(l) {
  return {
    id: l.id,
    host: l.host,
    port: l.port,
    label: l.label,
    source: l.source,
    created_at: l.created_at,
    sessions: [...sessions.values()].filter((s) => s.listener_id === l.id && !s.closed_at).length,
  };
}

function sessionSummary(s) {
  return {
    id: s.id,
    listener_id: s.listener_id,
    remote: s.remote,
    connected_at: s.connected_at,
    closed_at: s.closed_at,
    last_output_at: s.last_output_at,
    last_read_at: s.last_read_at,
    last_write_at: s.last_write_at,
    last_command: s.last_command,
    shell_kind: s.shell_kind || null,
    bytes_in: s.bytes_in,
    bytes_out: s.bytes_out,
    buffered_bytes: s.buffered,
    open: !s.closed_at && !s.socket.destroyed,
  };
}

function appendOutput(session, chunk) {
  const buf = Buffer.from(chunk);
  session.chunks.push(buf);
  session.buffered += buf.length;
  session.bytes_in += buf.length;
  session.last_output_at = now();

  while (session.buffered > MAX_BUFFER_BYTES && session.chunks.length > 0) {
    const removed = session.chunks.shift();
    session.buffered -= removed?.length || 0;
  }
}

function waitForOutput(session, timeoutMs) {
  const deadline = Date.now() + Math.max(0, timeoutMs || 0);
  return new Promise((resolve) => {
    function check() {
      if (session.buffered > 0 || session.closed_at || Date.now() >= deadline) {
        resolve();
        return;
      }
      setTimeout(check, 50);
    }
    check();
  });
}

function drainOutput(session, maxBytes) {
  const limit = Math.max(1, maxBytes || 65536);
  let remaining = limit;
  const out = [];

  while (remaining > 0 && session.chunks.length > 0) {
    const chunk = session.chunks[0];
    if (chunk.length <= remaining) {
      out.push(chunk);
      session.chunks.shift();
      session.buffered -= chunk.length;
      remaining -= chunk.length;
      continue;
    }
    out.push(chunk.subarray(0, remaining));
    session.chunks[0] = chunk.subarray(remaining);
    session.buffered -= remaining;
    remaining = 0;
  }

  return Buffer.concat(out);
}

function startListener({ host = "0.0.0.0", port, label = "", source = "unknown" }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid port: ${port}`);
  }

  return new Promise((resolve, reject) => {
    const id = `l${nextListener++}`;
    const server = createServer((socket) => {
      const sessionId = `s${nextSession++}`;
      const remote = `${socket.remoteAddress || "unknown"}:${socket.remotePort || 0}`;
      const session = {
        id: sessionId,
        listener_id: id,
        remote,
        connected_at: now(),
        socket,
        chunks: [],
        buffered: 0,
        bytes_in: 0,
        bytes_out: 0,
      };
      sessions.set(sessionId, session);
      emitEvent("session_connected", { session_id: sessionId, listener_id: id, remote });

      socket.on("data", (chunk) => appendOutput(session, chunk));
      socket.on("close", () => markSessionClosed(sessionId, session));
      socket.on("error", () => markSessionClosed(sessionId, session));
    });

    server.once("error", (e) => {
      listeners.delete(id);
      reject(e);
    });
    server.listen(port, host, () => {
      const address = server.address();
      const boundHost = typeof address === "object" && address ? address.address : host;
      const boundPort = typeof address === "object" && address ? address.port : port;
      const listener = { id, host: boundHost, port: boundPort, label, source, created_at: now(), server };
      listeners.set(id, listener);
      emitEvent("listener_started", { listener_id: id, host: boundHost, port: boundPort });
      resolve(listenerSummary(listener));
    });
  });
}

function writeSession(sessionId, session, data, { appendNewline = true, timeoutMs = 1000, command } = {}) {
  if (session.closed_at || session.socket.destroyed) throw new Error(`session is closed: ${sessionId}`);
  const text = String(data ?? "") + (appendNewline === false ? "" : "\n");
  const bytes = Buffer.byteLength(text);
  session.bytes_out += bytes;
  session.last_write_at = now();
  if (command !== undefined) session.last_command = String(command);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`write timeout for ${sessionId}`)), timeoutMs);
    const done = () => {
      clearTimeout(timer);
      resolve({ ok: true, session: sessionSummary(session), bytes });
    };
    const flushed = session.socket.write(text, (err) => {
      if (err) {
        clearTimeout(timer);
        reject(err);
      }
    });
    if (flushed) done();
    else session.socket.once("drain", done);
  });
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function makeMarker(prefix) {
  return `__PI_NC_${prefix}_${Date.now()}_${Math.random().toString(16).slice(2)}__`;
}

// Fingerprint the remote shell once per session. A single echo line expands
// differently per dialect: cmd.exe expands %COMSPEC%, PowerShell expands
// $env:COMPUTERNAME, POSIX sh expands neither and leaves the literal
// ":COMPUTERNAME" behind (because $env is an undefined variable). The result
// is cached on the session; callers may override it with an explicit shell.
async function detectShellKind(sessionId, session) {
  const marker = makeMarker("SHELL");
  await writeSession(sessionId, session, `echo ${marker}_%COMSPEC%$env:COMPUTERNAME`, {
    appendNewline: true,
    timeoutMs: 1000,
    command: "shell-detect",
  });
  const result = await readUntilMarker(session, marker, 4000, 8192);
  const text = result.data.toString("utf8");
  if (/cmd\.exe/i.test(text)) return "cmd";
  if (text.includes(":COMPUTERNAME")) return "posix";
  if (result.marker_seen) return "powershell";
  return "posix";
}

async function readUntilMarker(session, marker, timeoutMs, maxBytes) {
  const deadline = Date.now() + Math.max(1, timeoutMs || 10000);
  let collected = Buffer.alloc(0);
  let markerSeen = false;

  while (Date.now() < deadline && !session.closed_at) {
    if (session.buffered === 0) {
      await waitForOutput(session, Math.min(100, deadline - Date.now()));
    }
    const chunk = drainOutput(session, Math.max(1, maxBytes - collected.length));
    if (chunk.length > 0) {
      collected = Buffer.concat([collected, chunk]);
      const text = collected.toString("utf8");
      if (text.includes(marker)) {
        markerSeen = true;
        break;
      }
      if (collected.length >= maxBytes) break;
    }
  }

  session.last_read_at = now();
  return { data: collected, marker_seen: markerSeen, timed_out: !markerSeen };
}

function parseExecOutput(text, marker) {
  const idx = text.lastIndexOf(marker);
  if (idx === -1) return { output: text, exit_code: null };
  const before = text.slice(0, idx);
  const after = text.slice(idx + marker.length);
  const match = after.match(/:(\d+)/);
  return {
    output: before,
    exit_code: match ? Number(match[1]) : null,
  };
}

function stopListener(listenerId) {
  const listener = listeners.get(listenerId);
  if (!listener) throw new Error(`unknown listener: ${listenerId}`);
  listener.server.close();

  // Destroy active sockets belonging to this listener.
  for (const [sessionId, s] of sessions) {
    if (s.listener_id === listenerId && !s.closed_at) {
      markSessionClosed(sessionId, s);
      s.socket.destroy();
    }
  }

  listeners.delete(listenerId);
  emitEvent("listener_stopped", { listener_id: listenerId });
  pruneClosedSessions();
  return { stopped: true, listener_id: listenerId };
}

function getSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) throw new Error(`unknown session: ${sessionId}`);
  return session;
}

async function handle(req) {
  switch (req.action) {
    case "info":
      return {
        ok: true,
        socket_path: SOCKET_PATH,
        listeners: listeners.size,
        sessions: sessions.size,
        max_buffer_bytes: MAX_BUFFER_BYTES,
        max_closed_sessions: MAX_CLOSED_SESSIONS,
        max_events: MAX_EVENTS,
        event_cursor: nextCursor - 1,
      };
    case "listener_start":
      return { ok: true, listener: await startListener(req) };
    case "listeners":
      return { ok: true, listeners: [...listeners.values()].map(listenerSummary) };
    case "listener_stop":
      return { ok: true, ...stopListener(req.listener_id) };
    case "sessions":
      return { ok: true, sessions: [...sessions.values()].map(sessionSummary) };
    case "wait_session": {
      const since = typeof req.since === "number" ? req.since : 0;
      const listenerId = typeof req.listener_id === "string" && req.listener_id ? req.listener_id : undefined;
      const deadline = Date.now() + Math.max(0, req.timeout_ms || 30000);
      while (Date.now() < deadline) {
        const match = [...events.values()].find(
          (e) => e.cursor > since && e.type === "session_connected" && (!listenerId || e.listener_id === listenerId),
        );
        if (match) {
          const session = sessions.get(match.session_id);
          return { ok: true, event: match, session: session ? sessionSummary(session) : undefined, cursor: nextCursor - 1 };
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return { ok: true, event: null, session: null, cursor: nextCursor - 1, timed_out: true };
    }
    case "events": {
      const since = typeof req.since === "number" ? req.since : 0;
      const result = events.filter((e) => e.cursor > since);
      return { ok: true, events: result, cursor: nextCursor - 1 };
    }
    case "read": {
      const session = getSession(req.session_id);
      const deadline = Date.now() + Math.max(0, req.timeout_ms || 0);
      while (session.buffered === 0 && !session.closed_at && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const data = drainOutput(session, req.max_bytes || 65536);
      session.last_read_at = now();
      const res = {
        ok: true,
        session: sessionSummary(session),
        bytes: data.length,
        base64: data.toString("base64"),
      };
      // Default: include text for backward compatibility.
      if (req.raw !== true) {
        res.text = data.toString("utf8");
      }
      return res;
    }
    case "write": {
      const session = getSession(req.session_id);
      return await writeSession(req.session_id, session, req.data, {
        appendNewline: req.append_newline !== false,
        timeoutMs: req.timeout_ms || 1000,
      });
    }
    case "interrupt": {
      const session = getSession(req.session_id);
      const signal = req.signal === "eof" ? "\x04" : "\x03";
      return await writeSession(req.session_id, session, signal, {
        appendNewline: false,
        timeoutMs: req.timeout_ms || 1000,
      });
    }
    case "probe": {
      const session = getSession(req.session_id);
      const marker = makeMarker("PROBE");
      // Plain `echo` works on POSIX sh, cmd.exe, and PowerShell alike;
      // printf only exists on POSIX and silently fails the probe elsewhere.
      await writeSession(req.session_id, session, `echo ${marker}`, {
        appendNewline: true,
        timeoutMs: req.write_timeout_ms || 1000,
        command: "probe",
      });
      const result = await readUntilMarker(session, marker, req.timeout_ms || 5000, req.max_bytes || 65536);
      return {
        ok: true,
        session: sessionSummary(session),
        marker,
        responsive: result.marker_seen,
        timed_out: result.timed_out,
        bytes: result.data.length,
        text: result.data.toString("utf8"),
        base64: result.data.toString("base64"),
      };
    }
    case "exec": {
      const session = getSession(req.session_id);
      const marker = makeMarker("DONE");
      const command = String(req.command ?? "");
      if (!command.trim()) throw new Error("command is required");
      const remoteTimeout = Math.max(1, Number(req.remote_timeout_seconds || 10));
      const localTimeout = Math.max(1000, Number(req.timeout_ms || (remoteTimeout + 2) * 1000));
      const maxBytes = Math.max(1, Number(req.max_bytes || 262144));
      const shellHint = String(req.shell || "auto");
      if (!["auto", "posix", "cmd", "powershell"].includes(shellHint)) {
        throw new Error(`unknown shell: ${shellHint} (use auto|posix|cmd|powershell)`);
      }
      if (shellHint !== "auto" || !session.shell_kind) {
        session.shell_kind = shellHint === "auto"
          ? await detectShellKind(req.session_id, session)
          : shellHint;
      }
      const shellKind = session.shell_kind;
      let payload;
      if (shellKind === "cmd") {
        // cmd.exe: '&' chains statements; no POSIX timeout/exit-code wrapper.
        payload = `${command} & echo ${marker}`;
      } else if (shellKind === "powershell") {
        // PowerShell: ';' separates statements; echo is an alias of Write-Output.
        payload = `${command}; echo ${marker}`;
      } else {
        // POSIX sh (default): remote timeout wrapper + exit code after marker.
        const quotedCommand = shellQuote(command);
        payload = `timeout ${remoteTimeout} sh -c ${quotedCommand}; __pi_nc_ec=$?; printf '\\n${marker}:%s\\n' \"$__pi_nc_ec\"`;
      }
      await writeSession(req.session_id, session, payload, {
        appendNewline: true,
        timeoutMs: req.write_timeout_ms || 1000,
        command,
      });
      const result = await readUntilMarker(session, marker, localTimeout, maxBytes);
      const text = result.data.toString("utf8");
      const parsed = parseExecOutput(text, marker);
      return {
        ok: true,
        session: sessionSummary(session),
        marker,
        shell: shellKind,
        marker_seen: result.marker_seen,
        timed_out: result.timed_out,
        exit_code: parsed.exit_code,
        output: parsed.output,
        bytes: result.data.length,
        base64: result.data.toString("base64"),
      };
    }
    case "close": {
      const session = getSession(req.session_id);
      markSessionClosed(req.session_id, session);
      session.socket.destroy();
      return { ok: true, closed: true, session_id: req.session_id };
    }
    default:
      throw new Error(`unknown action: ${req.action}`);
  }
}

mkdirSync(dirname(SOCKET_PATH), { recursive: true });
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
      .then((res) => socket.end(JSON.stringify(res) + "\n"))
      .catch((e) => socket.end(JSON.stringify({ ok: false, error: e?.message || String(e) }) + "\n"));
  });
});

control.listen(SOCKET_PATH, () => {
  // World-read/write so the non-root agent user can connect to the control
  // socket (the daemon is started as root by the container entrypoint).
  try {
    chmodSync(SOCKET_PATH, 0o666);
  } catch {}
});

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
process.on("exit", () => {
  try {
    rmSync(SOCKET_PATH);
  } catch {}
});
