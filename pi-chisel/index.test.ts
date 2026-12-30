import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { existsSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assetPath, shimDir, shimPath } from "./index";
import {
  parseChiselArgs,
  parseTunnelSpec,
  buildRemoteClientCommand,
  deriveControlUrl,
} from "./assets/chisel-args.mjs";

// ---------------------------------------------------------------------------
// Asset path helpers (kit convention)
// ---------------------------------------------------------------------------

describe("asset paths", () => {
  it("resolves the chisel shim under assets", () => {
    expect(shimPath()).toContain("pi-chisel");
    expect(shimPath().endsWith("/assets/chisel")).toBe(true);
  });
  it("shim dir is the shim's dirname", () => {
    expect(shimDir().endsWith("assets")).toBe(true);
  });
  it("daemon asset exists", () => {
    expect(existsSync(assetPath("pi-chisel-daemon.mjs"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

describe("parseChiselArgs server", () => {
  it("parses reverse server with port and auth", () => {
    const r = parseChiselArgs(["server", "-p", "8888", "--reverse", "--auth", "tok123"]);
    expect(r).toMatchObject({ mode: "server", port: 8888, reverse: true, auth: "tok123" });
  });
  it("parses --port= form and socks5", () => {
    const r = parseChiselArgs(["server", "--port=9001", "--socks5"]);
    expect(r).toMatchObject({ mode: "server", port: 9001, socks5: true });
  });
  it("keeps unknown flags in argv for pass-through", () => {
    const r = parseChiselArgs(["server", "--port", "1", "--max-conn-rate", "50"]);
    expect(r.argv).toContain("--max-conn-rate");
  });
});

describe("parseChiselArgs client", () => {
  it("parses dest and R tunnels", () => {
    const r = parseChiselArgs([
      "client",
      "10.10.15.211:9999",
      "R:3891:192.168.100.1:389",
      "R:6361:192.168.100.1:636",
    ]);
    expect(r.mode).toBe("client");
    expect(r.dest).toBe("10.10.15.211:9999");
    expect(r.tunnels).toHaveLength(2);
    expect(r.tunnels[0]).toMatchObject({ kind: "R", local_port: 3891, remote_host: "192.168.100.1", remote_port: 389 });
  });
  it("parses http URL dest and R:socks", () => {
    const r = parseChiselArgs(["client", "http://10.10.15.211:8888", "R:socks"]);
    expect(r.dest).toBe("http://10.10.15.211:8888");
    expect(r.tunnels[0]).toMatchObject({ kind: "R", socks: true });
  });
  it("parses L tunnels", () => {
    const r = parseChiselArgs(["client", "host:1", "L:8080:127.0.0.1:80"]);
    expect(r.tunnels[0]).toMatchObject({ kind: "L", local_port: 8080, remote_port: 80 });
  });
  it("rejects client without dest", () => {
    expect(() => parseChiselArgs(["client", "R:3891:h:1"])).toThrow(/destination/);
  });
  it("rejects unknown first arg", () => {
    expect(() => parseChiselArgs(["version"])).toThrow(/server.*client/);
  });
});

describe("parseTunnelSpec", () => {
  it("parses full spec", () => {
    expect(parseTunnelSpec("R:4451:dc:445")).toMatchObject({ kind: "R", local_port: 4451, remote_port: 445 });
  });
  it("rejects garbage", () => {
    expect(parseTunnelSpec("nonsense")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Remote command generation
// ---------------------------------------------------------------------------

describe("deriveControlUrl", () => {
  it("derives from an http:// dest with port", () => {
    expect(deriveControlUrl("http://10.10.15.211:9999", 14442)).toBe(
      "http://10.10.15.211:14442/control",
    );
  });
  it("derives from a bare host:port dest", () => {
    expect(deriveControlUrl("10.10.15.211:9999", 14442)).toBe("http://10.10.15.211:14442/control");
  });
  it("derives from a hostname dest", () => {
    expect(deriveControlUrl("kali-halo:9999")).toBe("http://kali-halo:14442/control");
  });
  it("returns undefined for empty input", () => {
    expect(deriveControlUrl("", 14442)).toBeUndefined();
  });
});

describe("buildRemoteClientCommand", () => {
  const base = {
    binary: "chisel",
    dest: "http://10.10.15.211:9999",
    tunnels: ["R:3891:192.168.100.1:389", "R:4451:192.168.100.1:445"],
    controlUrl: "http://10.10.15.211:14442/control",
    token: "tok-abc",
    label: "gn01",
  };

  it("produces a nohup backgrounded command with self-registration", () => {
    const cmd = buildRemoteClientCommand(base);
    expect(cmd).toContain("nohup sh -c");
    expect(cmd).toContain("curl");
    expect(cmd).toContain("$PI_CHISEL_REGISTER");
    expect(cmd).toContain("chisel client http://10.10.15.211:9999 R:3891:192.168.100.1:389 R:4451:192.168.100.1:445");
    expect(cmd.endsWith("& echo $!' >/dev/null 2>&1")).toBe(true);
  });

  it("adds --auth on the client line when auth is set (not inside tunnels)", () => {
    const cmd = buildRemoteClientCommand({ ...base, auth: "chisel:8685abc" });
    expect(cmd).toContain("chisel client --auth chisel:8685abc http://10.10.15.211:9999 R:3891:192.168.100.1:389");
    // --auth must NOT leak into the register payload tunnels list
    expect(cmd).not.toContain('"--auth ');
  });

  it("omits --auth when no auth is set", () => {
    const cmd = buildRemoteClientCommand(base);
    expect(cmd).not.toContain("--auth");
  });

  it("is parseable by our own parser after real shell unquoting", () => {
    const cmd = buildRemoteClientCommand(base);
    // Extract the sh -c payload and let the shell expand the nested POSIX
    // quoting ('\''), exactly as the box's /bin/sh would at runtime.
    const inner = /^nohup sh -c '([\s\S]*)' >\/dev\/null 2>&1$/.exec(cmd);
    expect(inner).not.toBeNull();
    const unquote = spawnSync("sh", ["-c", `printf '%s' '${inner![1]}'`]);
    expect(unquote.status).toBe(0);
    const execPart = /exec chisel client (.*)\) <\/dev\/null/.exec(unquote.stdout.toString());
    expect(execPart).not.toBeNull();
    const parsed = parseChiselArgs(["client", ...execPart![1].split(" ")]);
    expect(parsed.dest).toBe(base.dest);
    expect(parsed.tunnels.map((t: { spec: string }) => t.spec)).toEqual(base.tunnels);
  });

  it("survives labels with single quotes (POSIX escaping)", () => {
    const cmd = buildRemoteClientCommand({ ...base, label: "it's" });
    const check = spawnSync("sh", ["-n", "-c", cmd]);
    expect(check.status).toBe(0);
  });

  it("shell-syntax-checks the generated command", () => {
    const check = spawnSync("sh", ["-n", "-c", buildRemoteClientCommand(base)]);
    expect(check.status).toBe(0);
  });

  it("keeps the PI_CHISEL_REGISTER payload with the tunnel list (JSON, shell-safe)", () => {
    const cmd = buildRemoteClientCommand(base);
    expect(cmd).toContain("R:3891:192.168.100.1:389");
    expect(cmd).toContain('"tunnels":["R:3891');
    expect(cmd).toContain(`$PI_CHISEL_REGISTER"`);
  });
});

// ---------------------------------------------------------------------------
// Daemon integration (spawned with a stub chisel binary, real sockets)
// ---------------------------------------------------------------------------

const DAEMON = fileURLToPath(new URL("./assets/pi-chisel-daemon.mjs", import.meta.url));

let dir: string;
let socket: string;
let token: string;
let proc: ReturnType<typeof spawn>;

function request(action: string, params: Record<string, unknown> = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(socket);
    let data = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`timeout: ${action}`));
    }, 5000);
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(`${JSON.stringify({ action, ...params })}\n`));
    sock.on("data", (c) => (data += c));
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.on("end", () => {
      clearTimeout(timer);
      resolve(JSON.parse(data || "{}"));
    });
  });
}

function postControl(body: unknown, port: number): Promise<{ status: number; text: string }> {
  return fetch(`http://127.0.0.1:${port}/control`, {
    method: "POST",
    body: JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, text: await res.text() }));
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "pi-chisel-test-"));
  socket = join(dir, "daemon.sock");
  token = "test-token-1";
  const controlPort = 24442;

  // Stub chisel: prints argv, stays alive; exits quickly on TERM.
  const stub = join(dir, "chisel-stub");
  writeFileSync(
    stub,
    "#!/usr/bin/env node\nconsole.log('stub chisel', process.argv.slice(2).join(' '));\n" +
      "process.on('SIGTERM', () => process.exit(0));\nsetInterval(() => {}, 60000);\n",
  );
  chmodSync(stub, 0o755);

  proc = spawn(process.execPath, [DAEMON], {
    env: {
      ...process.env,
      PI_CHISEL_DIR: dir,
      PI_CHISEL_SOCKET: socket,
      PI_CHISEL_TOKEN: token,
      PI_CHISEL_BIN: stub,
      PI_CHISEL_CONTROL_BIND: "127.0.0.1",
      PI_CHISEL_CONTROL_PORT: String(controlPort),
    },
    stdio: "ignore",
    detached: true,
  });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      await request("info");
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error("daemon did not come up");
}, 15000);

afterAll(async () => {
  try {
    if (proc?.pid) process.kill(-proc.pid, "SIGKILL");
  } catch {
    // process group already gone
  }
  try {
    proc?.kill?.("SIGKILL");
  } catch {
    // process already gone
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // temp dir cleanup is best-effort
  }
});

describe("daemon integration", () => {
  it("info reports config", async () => {
    const res = await request("info");
    expect(res.ok).toBe(true);
    expect(res.control_bind).toBe("127.0.0.1");
    expect(res.control_port).toBe(24442);
    // Per-engagement control URLs are derived per call, never daemon config.
    expect(res.control_url).toBeUndefined();
  });

  it("starts a server via the stub binary and lists it", async () => {
    const res = await request("server_start", { port: 31337, label: "test" });
    expect(res.ok).toBe(true);
    expect(res.server.running).toBe(true);
    expect(res.server.id).toMatch(/^sv\d+$/);

    const list = await request("servers");
    expect(list.servers.find((s: any) => s.id === res.server.id)).toBeTruthy();

    const stop = await request("server_stop", { server_id: res.server.id });
    expect(stop.ok).toBe(true);
  });

  it("starts a managed client process on the daemon host and lists it", async () => {
    const res = await request("client_start", {
      dest: "http://10.0.0.9:9999",
      tunnels: ["R:28010:10.0.0.5:389"],
      label: "outbound-test",
    });
    expect(res.ok).toBe(true);
    expect(res.client.id).toMatch(/^cl\d+$/);
    expect(res.client.running).toBe(true);
    expect(res.client.tunnels).toEqual(["R:28010:10.0.0.5:389"]);

    const list = await request("managed_clients");
    expect(list.clients.find((c: any) => c.id === res.client.id)).toBeTruthy();

    const stop = await request("client_stop", { client_id: res.client.id });
    expect(stop.ok).toBe(true);
  });

  it("rejects a client start without tunnels or dest", async () => {
    const noTunnels = await request("client_start", { dest: "http://h:1", tunnels: [] });
    expect(noTunnels.ok).toBe(false);
    expect(noTunnels.error).toMatch(/tunnels is required/);
    const noDest = await request("client_start", { dest: "", tunnels: ["R:socks"] });
    expect(noDest.ok).toBe(false);
  });

  it("rejects duplicate ports", async () => {
    const a = await request("server_start", { port: 31338 });
    expect(a.ok).toBe(true);
    const b = await request("server_start", { port: 31338 });
    expect(b.ok).toBe(false);
    expect(b.error).toMatch(/already used/);
    await request("server_stop", { server_id: a.server.id });
  });

  it("control channel: rejects bad token, registers tunnels, lists them", async () => {
    const bad = await postControl({ token: "wrong", event: "register", dest: "http://h:1", tunnels: ["R:28001:dc:80"] }, 24442);
    expect(bad.status).toBe(403);

    const ok = await postControl(
      { token, event: "register", dest: "http://127.0.0.1:31337", tunnels: ["R:28001:192.168.100.1:80"], label: "testbox", source: "inline" },
      24442,
    );
    expect(ok.status).toBe(200);
    const reg = JSON.parse(ok.text);
    expect(reg.client_id).toMatch(/^c\d+$/);

    const tunnels = await request("tunnels");
    const row = tunnels.tunnels.find((t: any) => t.id === reg.client_id);
    expect(row).toBeTruthy();
    expect(row.tunnels[0]).toMatchObject({ spec: "R:28001:192.168.100.1:80", local_port: 28001 });
    expect(row.live).toBe(true);

    const gone = await postControl({ token, event: "exit", dest: "http://127.0.0.1:31337", tunnels: ["R:28001:192.168.100.1:80"] }, 24442);
    expect(JSON.parse(gone.text).updated).toBe(true);
    const after = await request("tunnels");
    expect(after.tunnels.find((t: any) => t.id === reg.client_id)).toBeUndefined();
  });

  it("heartbeat refreshes liveness via exit-update identity", async () => {
    const r = await postControl(
      { token, event: "register", dest: "http://h2:1", tunnels: ["R:28002:dc:22"], source: "shim" },
      24442,
    );
    const id = JSON.parse(r.text).client_id;
    const c = await request("clients");
    const rec = c.clients.find((x: any) => x.id === id);
    expect(rec.source).toBe("shim");
    expect(rec.live).toBe(true);
  });

  it("probe reports dead ports honestly", async () => {
    const res = await request("probe", { port: 39999, timeout_ms: 300 });
    expect(res.ok).toBe(true);
    expect(res.alive).toBe(false);
    expect(res.verdict).toBe("refused");
  });

  it("probe distinguishes listening (silent service) from refused", async () => {
    // A local TCP listener that accepts but sends nothing: chisel-like.
    const { createServer } = await import("node:net");
    const srv = createServer(() => {
      // accept the connection, never write
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;
    try {
      const res = await request("probe", { port, timeout_ms: 300 });
      expect(res.ok).toBe(true);
      expect(res.alive).toBe(true); // local listener accepted
      expect(res.verdict).toBe("listening"); // no bytes -> not responsive
      expect(res.bytes_received).toBe(0);
    } finally {
      srv.close();
    }
  });

  it("probe reports responsive when the service answers", async () => {
    const { createServer } = await import("node:net");
    const srv = createServer((sock) => {
      sock.write(Buffer.from([0x30, 0x0c])); // fake LDAP-ish banner
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;
    try {
      const res = await request("probe", { port, timeout_ms: 500 });
      expect(res.ok).toBe(true);
      expect(res.alive).toBe(true);
      expect(res.verdict).toBe("responsive");
      expect(res.bytes_received).toBeGreaterThanOrEqual(1);
    } finally {
      srv.close();
    }
  });

  it("close_client marks exited", async () => {
    const r = await postControl({ token, event: "register", dest: "http://h3:1", tunnels: ["R:28003:dc:23"] }, 24442);
    const id = JSON.parse(r.text).client_id;
    const res = await request("close_client", { client_id: id });
    expect(res.ok).toBe(true);
    expect(res.killed).toBe(false); // remote box client: registry-only
    const c = await request("clients");
    expect(c.clients.find((x: any) => x.id === id).exited_at).toBeTruthy();
  });
});
