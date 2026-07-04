#!/usr/bin/env node
import { createServer } from "node:net";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const SOCKET_PATH = process.env.PI_NETCAT_SOCKET || join(tmpdir(), "pi-netcat", "pi-netcat.sock");
const MAX_BUFFER_BYTES = Number(process.env.PI_NETCAT_MAX_BUFFER_BYTES || 1024 * 1024);
const MAX_CLOSED_SESSIONS = Number(process.env.PI_NETCAT_MAX_CLOSED_SESSIONS || 100);
const MAX_EVENTS = Number(process.env.PI_NETCAT_MAX_EVENTS || 500);

/** @type {Map<string, { id: string, host: string, port: number, label: string, source: string, created_at: string, server: import("node:net").Server }>} */
const listeners = new Map();
/** @type {Map<string, { id: string, listener_id: string, remote: string, connected_at: string, closed_at?: string, socket: import("node:net").Socket, chunks: Buffer[], buffered: number }>} */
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
    buffered_bytes: s.buffered,
    open: !s.closed_at && !s.socket.destroyed,
  };
}

function appendOutput(session, chunk) {
  const buf = Buffer.from(chunk);
  session.chunks.push(buf);
  session.buffered += buf.length;

  while (session.buffered > MAX_BUFFER_BYTES && session.chunks.length > 0) {
    const removed = session.chunks.shift();
    session.buffered -= removed?.length || 0;
  }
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
      if (session.closed_at || session.socket.destroyed) throw new Error(`session is closed: ${req.session_id}`);
      const text = String(req.data ?? "") + (req.append_newline === false ? "" : "\n");
      session.socket.write(text);
      return { ok: true, session: sessionSummary(session), bytes: Buffer.byteLength(text) };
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

control.listen(SOCKET_PATH);

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
process.on("exit", () => {
  try {
    rmSync(SOCKET_PATH);
  } catch {}
});
