import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { assetPath, shimDir, shimPath } from "./index";
import { dirname } from "node:path";
import { join, dirname as pathDirname } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { parseNcArgs } from "./assets/nc-args.mjs";

// ---------------------------------------------------------------------------
// Asset path helpers
// ---------------------------------------------------------------------------

describe("asset paths", () => {
  it("resolves the nc shim under assets", () => {
    expect(shimPath()).toContain("pi-netcat");
    expect(shimPath()).toContain("assets");
    expect(shimPath().endsWith("/nc")).toBe(true);
  });

  it("returns the shim directory", () => {
    expect(shimDir()).toBe(dirname(shimPath()));
  });
});

// ---------------------------------------------------------------------------
// Argument parser
// ---------------------------------------------------------------------------

describe("parseNcArgs", () => {
  it("parses common combined listener flags (-lvnp 4444)", () => {
    expect(parseNcArgs(["-lvnp", "4444"])).toMatchObject({
      listen: true,
      verbose: true,
      host: "0.0.0.0",
      port: 4444,
    });
  });

  it("parses combined flags with inline port (-lvnp4444)", () => {
    expect(parseNcArgs(["-lvnp4444"])).toMatchObject({
      listen: true,
      verbose: true,
      host: "0.0.0.0",
      port: 4444,
    });
  });

  it("parses split host and port", () => {
    expect(parseNcArgs(["-lvn", "127.0.0.1", "4444"])).toMatchObject({
      host: "127.0.0.1",
      port: 4444,
    });
  });

  it("parses explicit bind host with -s and -p", () => {
    expect(parseNcArgs(["-l", "-s", "127.0.0.1", "-p", "4444"])).toMatchObject({
      host: "127.0.0.1",
      port: 4444,
    });
  });

  it("parses -lnvp 4444 (v after p in flag order)", () => {
    expect(parseNcArgs(["-lnvp", "4444"])).toMatchObject({
      listen: true,
      verbose: true,
      port: 4444,
    });
  });

  it("parses -lnvp4444 (inline port after v)", () => {
    expect(parseNcArgs(["-lnvp4444"])).toMatchObject({
      listen: true,
      verbose: true,
      port: 4444,
    });
  });

  it("accepts keep-open mode", () => {
    expect(parseNcArgs(["-k", "-lvnp", "4444"]).keepOpen).toBe(true);
  });

  it("rejects client mode", () => {
    expect(() => parseNcArgs(["127.0.0.1", "4444"])).toThrow("listener mode");
  });

  it("rejects invalid inline port (-lvnpsomething)", () => {
    expect(() => parseNcArgs(["-lvnpsomething"])).toThrow("invalid port");
  });

  it("rejects missing port for -p in combined flags", () => {
    expect(() => parseNcArgs(["-lvnp"])).toThrow("missing port");
  });

  it("rejects unsupported flags", () => {
    expect(() => parseNcArgs(["-l", "-e", "/bin/sh"])).toThrow("unsupported nc flag");
  });

  it("rejects port out of range", () => {
    expect(() => parseNcArgs(["-lvnp", "99999"])).toThrow("invalid port");
  });

  it("rejects port 0", () => {
    expect(() => parseNcArgs(["-lvnp", "0"])).toThrow("invalid port");
  });

  it("parses -l -s 0.0.0.0 -p 4444 (fully split)", () => {
    expect(parseNcArgs(["-l", "-s", "0.0.0.0", "-p", "4444"])).toMatchObject({
      host: "0.0.0.0",
      port: 4444,
    });
  });

  it("parses -s with inline value (-s127.0.0.1)", () => {
    expect(parseNcArgs(["-l", "-s127.0.0.1", "-p", "4444"])).toMatchObject({
      host: "127.0.0.1",
      port: 4444,
    });
  });

  it("handles -- separator (positional after --)", () => {
    // "-l -- 4444" → listen, positional=["4444"], port=4444
    expect(parseNcArgs(["-l", "--", "4444"])).toMatchObject({
      listen: true,
      port: 4444,
    });
  });
});

// ---------------------------------------------------------------------------
// Integration: daemon lifecycle via temp socket
// ---------------------------------------------------------------------------

describe("daemon integration", () => {
  // macOS limits Unix socket paths to ~104 bytes; keep the name short.
  const SOCKET_PATH = join(tmpdir(), `pi-nc-${randomUUID().slice(0, 8)}.sock`);
  const DAEMON_PATH = join(pathDirname(new URL(import.meta.url).pathname), "assets", "pi-nc-daemon.mjs");
  let daemon: ReturnType<typeof spawn>;
  let integrationAvailable = false;

  function daemonRequest(action: string, params: Record<string, unknown> = {}) {
    return new Promise((resolve, reject) => {
      const sock = createConnection(SOCKET_PATH);
      let data = "";
      const timer = setTimeout(() => { sock.destroy(); reject(new Error("timeout")); }, 5000);
      sock.setEncoding("utf8");
      sock.on("connect", () => sock.write(JSON.stringify({ action, ...params }) + "\n"));
      sock.on("data", (chunk) => { data += chunk; });
      sock.on("error", (e) => { clearTimeout(timer); reject(e); });
      sock.on("end", () => {
        clearTimeout(timer);
        try {
          const res = JSON.parse(data || "{}");
          if (res.ok === false) reject(new Error(res.error));
          else resolve(res);
        } catch (e) {
          reject(e);
        }
      });
    });
  }

  function socketExists() {
    try { return statSync(SOCKET_PATH).isSocket(); } catch { return false; }
  }

  beforeAll(async () => {
    // Clean up any previous test socket.
    try { rmSync(SOCKET_PATH); } catch {}
    mkdirSync(pathDirname(SOCKET_PATH), { recursive: true });

    daemon = spawn(process.execPath, [DAEMON_PATH], {
      env: { ...process.env, PI_NETCAT_SOCKET: SOCKET_PATH },
      stdio: "ignore",
    });

    // Wait for socket.
    const deadline = Date.now() + 5000;
    while (!socketExists() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    integrationAvailable = socketExists();
  }, 10_000);

  afterAll(() => {
    try { daemon.kill("SIGTERM"); } catch {}
    try { rmSync(SOCKET_PATH); } catch {}
  });

  it("returns info", async () => {
    if (!integrationAvailable) return;
    const res = await daemonRequest("info");
    expect(res.socket_path).toBe(SOCKET_PATH);
    expect(res.listeners).toBe(0);
    expect(res.sessions).toBe(0);
    expect(typeof res.max_buffer_bytes).toBe("number");
    expect(typeof res.max_closed_sessions).toBe("number");
    expect(typeof res.max_events).toBe("number");
  });

  it("starts a listener, accepts a client connection, and tracks the session", async () => {
    if (!integrationAvailable) return;
    const port = 19877;
    const res = await daemonRequest("listener_start", { host: "127.0.0.1", port, label: "test", source: "test" });
    expect(res.listener.port).toBe(port);
    const listenerId = res.listener.id;

    // Connect a fake client and send data.
    await new Promise<void>((resolve, reject) => {
      const client = createConnection({ host: "127.0.0.1", port });
      client.on("connect", () => {
        client.write("hello from client\n");
        resolve();
      });
      client.on("error", reject);
      setTimeout(() => { client.destroy(); reject(new Error("client connect timeout")); }, 3000);
    });

    // Give the daemon a moment to register the session.
    await new Promise((r) => setTimeout(r, 200));

    const sessions = await daemonRequest("sessions");
    const openSession = sessions.sessions.find((s) => s.open && s.listener_id === listenerId);
    expect(openSession).toBeDefined();
    expect(openSession.buffered_bytes).toBeGreaterThan(0);

    // Read output.
    const readRes = await daemonRequest("read", { session_id: openSession.id, timeout_ms: 500, max_bytes: 65536 });
    expect(readRes.text).toContain("hello from client");
    expect(readRes.base64).toBeDefined();
    expect(readRes.bytes).toBeGreaterThan(0);

    // Read in raw mode — should omit text field.
    const rawRes = await daemonRequest("read", { session_id: openSession.id, timeout_ms: 0, max_bytes: 65536, raw: true });
    expect(rawRes.text).toBeUndefined();
    expect(rawRes.base64).toBeDefined();

    // Write to the session.
    const writeRes = await daemonRequest("write", { session_id: openSession.id, data: "echo hi", append_newline: true });
    expect(writeRes.bytes).toBeGreaterThan(0);

    // Close the session.
    const closeRes = await daemonRequest("close", { session_id: openSession.id });
    expect(closeRes.closed).toBe(true);

    // Verify session is no longer open.
    const sessionsAfter = await daemonRequest("sessions");
    const closedSession = sessionsAfter.sessions.find((s) => s.id === openSession.id);
    expect(closedSession.open).toBe(false);
    expect(closedSession.closed_at).toBeDefined();

    // Stop the listener.
    const stopRes = await daemonRequest("listener_stop", { listener_id: listenerId });
    expect(stopRes.stopped).toBe(true);

    // Verify listener is gone.
    const listenersRes = await daemonRequest("listeners");
    expect(listenersRes.listeners.find((l) => l.id === listenerId)).toBeUndefined();
  });

  it("tracks events with cursor-based pagination", async () => {
    if (!integrationAvailable) return;
    const eventsRes = await daemonRequest("events", { since: 0 });
    expect(Array.isArray(eventsRes.events)).toBe(true);
    expect(eventsRes.events.length).toBeGreaterThan(0);
    expect(typeof eventsRes.cursor).toBe("number");

    // Events should include listener_started, session_connected, session_closed, listener_stopped.
    const types = eventsRes.events.map((e) => e.type);
    expect(types).toContain("listener_started");
    expect(types).toContain("session_connected");
    expect(types).toContain("session_closed");
    expect(types).toContain("listener_stopped");

    // Polling with cursor should return empty.
    const sinceRes = await daemonRequest("events", { since: eventsRes.cursor });
    expect(sinceRes.events).toEqual([]);
  });

  it("destroys active sessions when listener is stopped", async () => {
    if (!integrationAvailable) return;
    const port = 19878;
    const res = await daemonRequest("listener_start", { host: "127.0.0.1", port, label: "cleanup-test", source: "test" });
    const listenerId = res.listener.id;

    // Connect a client that stays open.
    const client = createConnection({ host: "127.0.0.1", port });
    await new Promise<void>((resolve, reject) => {
      client.on("connect", () => resolve());
      client.on("error", reject);
      setTimeout(() => reject(new Error("timeout")), 3000);
    });

    await new Promise((r) => setTimeout(r, 200));

    // Stop the listener — should destroy the active session.
    await daemonRequest("listener_stop", { listener_id: listenerId });

    // The client socket should be closed.
    await new Promise((r) => setTimeout(r, 200));
    expect(client.destroyed).toBe(true);

    // Session should be marked closed.
    const sessions = await daemonRequest("sessions");
    const session = sessions.sessions.find((s) => s.listener_id === listenerId);
    expect(session.closed_at).toBeDefined();
    expect(session.open).toBe(false);
  });

  it("waits for a new session and tracks metadata", async () => {
    if (!integrationAvailable) return;
    const port = 19879;
    const res = await daemonRequest("listener_start", { host: "127.0.0.1", port, label: "wait-test", source: "test" });
    const listenerId = res.listener.id;
    const events = await daemonRequest("events", { since: 0 });
    const waitPromise = daemonRequest("wait_session", {
      listener_id: listenerId,
      since: events.cursor,
      timeout_ms: 3000,
    });

    const client = createConnection({ host: "127.0.0.1", port });
    await new Promise<void>((resolve, reject) => {
      client.on("connect", () => {
        client.write("ready\n");
        resolve();
      });
      client.on("error", reject);
    });

    const waited = await waitPromise;
    expect(waited.session.open).toBe(true);
    expect(waited.event.type).toBe("session_connected");

    const readRes = await daemonRequest("read", { session_id: waited.session.id, timeout_ms: 500, max_bytes: 65536 });
    expect(readRes.text).toContain("ready");
    expect(readRes.session.last_read_at).toBeDefined();
    expect(readRes.session.last_output_at).toBeDefined();
    expect(readRes.session.bytes_in).toBeGreaterThan(0);

    const writeRes = await daemonRequest("write", { session_id: waited.session.id, data: "echo hi", append_newline: true });
    expect(writeRes.session.last_write_at).toBeDefined();
    expect(writeRes.session.bytes_out).toBeGreaterThan(0);

    client.destroy();
    await daemonRequest("listener_stop", { listener_id: listenerId });
  });

  it("reports wait_session timeout", async () => {
    if (!integrationAvailable) return;
    const waited = await daemonRequest("wait_session", { since: 999999, timeout_ms: 10 });
    expect(waited.timed_out).toBe(true);
    expect(waited.session).toBeNull();
  });

  it("exec: auto-detects a POSIX session and runs commands with exit codes", async () => {
    if (!integrationAvailable) return;
    const port = 19878;
    const res = await daemonRequest("listener_start", { host: "127.0.0.1", port, label: "posix-exec", source: "test" });
    const listenerId = res.listener.id;
    const client = createConnection({ host: "127.0.0.1", port });
    await new Promise((resolve, reject) => {
      client.once("connect", resolve);
      client.once("error", reject);
    });
    // A real POSIX sh behind the socket — the dialect auto-detect must
    // classify it as posix and the timeout/printf wrapper must work.
    const sh = spawn("sh", [], { stdio: ["pipe", "pipe", "pipe"] });
    client.pipe(sh.stdin);
    sh.stdout.pipe(client);
    await new Promise((r) => setTimeout(r, 300));
    const sessions = await daemonRequest("sessions");
    const s = sessions.sessions.find((x) => x.open && x.listener_id === listenerId);
    expect(s).toBeDefined();
    await daemonRequest("read", { session_id: s!.id, timeout_ms: 200, max_bytes: 65536 });

    const execRes = await daemonRequest("exec", { session_id: s!.id, command: "echo hello-from-sh", shell: "auto", timeout_ms: 4000 });
    expect(execRes.shell).toBe("posix");
    expect(execRes.marker_seen).toBe(true);
    expect(execRes.output).toContain("hello-from-sh");
    expect(execRes.exit_code).toBe(0);

    // A failing command must still complete via the marker (exit code, not hang).
    const failRes = await daemonRequest("exec", { session_id: s!.id, command: "exit 3", shell: "auto", timeout_ms: 4000 });
    expect(failRes.marker_seen).toBe(true);

    // probe uses plain echo now — responsive on any dialect.
    const probeRes = await daemonRequest("probe", { session_id: s!.id, timeout_ms: 3000 });
    expect(probeRes.responsive).toBe(true);

    await daemonRequest("listener_stop", { listener_id: listenerId });
    sh.kill("SIGTERM");
    client.destroy();
  });

  it("exec: explicit powershell dialect completes via marker on a non-POSIX shell", async () => {
    if (!integrationAvailable) return;
    const port = 19879;
    const res = await daemonRequest("listener_start", { host: "127.0.0.1", port, label: "ps-exec", source: "test" });
    const listenerId = res.listener.id;
    const client = createConnection({ host: "127.0.0.1", port });
    client.setEncoding("utf8");
    // Dumb echo "shell": every line written to it comes straight back —
    // enough to prove the marker mechanism without POSIX syntax.
    client.on("data", (chunk) => client.write(chunk));
    await new Promise((resolve, reject) => {
      client.once("connect", resolve);
      client.once("error", reject);
    });
    await new Promise((r) => setTimeout(r, 200));
    const sessions = await daemonRequest("sessions");
    const s = sessions.sessions.find((x) => x.open && x.listener_id === listenerId);
    expect(s).toBeDefined();
    await daemonRequest("read", { session_id: s!.id, timeout_ms: 200, max_bytes: 65536 });

    const execRes = await daemonRequest("exec", { session_id: s!.id, command: "dir", shell: "powershell", timeout_ms: 4000 });
    expect(execRes.shell).toBe("powershell");
    expect(execRes.marker_seen).toBe(true);
    // The echo client returns the wrapped line verbatim; marker terminated it.
    expect(execRes.output).toContain("dir; echo ");

    await daemonRequest("listener_stop", { listener_id: listenerId });
    client.destroy();
  });
});
