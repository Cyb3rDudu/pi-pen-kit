/**
 * chisel shim worker — PATH-first wrapper around the real chisel binary.
 *
 * Same contract as the pi-netcat nc shim: the agent types a plain
 * `chisel server ...` / `chisel client ...`; the shim hands the process to
 * the pi-chisel daemon (which owns it and survives exec contexts and shim
 * death), then blocks so tool harnesses see a foreground process and
 * forwards SIGINT/SIGTERM into a real stop.
 *
 * Client invocations additionally self-register with the daemon's tunnel
 * registry: control URL and token come from PI_CHISEL_CONTROL /
 * PI_CHISEL_TOKEN, else from the daemon's info, else derived from the
 * destination host (registration failure is never fatal — the tunnel works
 * regardless, the registry just stays uninformed; chisel_connect mode=note
 * covers that case).
 */

import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { request as httpRequest } from "node:http";
import { existsSync, statSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { parseChiselArgs } from "./chisel-args.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const realBin = process.env.PI_CHISEL_REAL?.trim() || findRealBin();
const socketPath =
  process.env.PI_CHISEL_SOCKET?.trim() ||
  (process.env.XDG_STATE_HOME
    ? join(process.env.XDG_STATE_HOME, "pi-chisel", "daemon.sock")
    : join(homedir(), ".local", "state", "pi-chisel", "daemon.sock"));
const DAEMON_PATH = join(here, "pi-chisel-daemon.mjs");

function findRealBin() {
  const self = dirname(process.argv0 && process.argv0.startsWith("/") ? process.argv0 : here);
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir || dir === self || dir === here) continue;
    const p = join(dir, "chisel");
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
  return "chisel";
}

function socketExists() {
  try {
    return statSync(socketPath).isSocket();
  } catch {
    return false;
  }
}

async function ensureDaemon() {
  if (socketExists()) {
    try {
      await requestOnce("info");
      return;
    } catch {
      try {
        rmSync(socketPath);
      } catch {}
    }
  }
  mkdirSync(dirname(socketPath), { recursive: true });
  const child = spawn(process.execPath, [DAEMON_PATH], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, PI_CHISEL_SOCKET: socketPath },
  });
  child.unref();
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (socketExists()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`pi-chisel daemon did not create ${socketPath}`);
}

async function requestOnce(action, params = {}) {
  return new Promise((resolve, reject) => {
    const sock = createConnection(socketPath);
    let data = "";
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify({ action, ...params }) + "\n"));
    sock.on("data", (chunk) => (data += chunk));
    sock.on("error", reject);
    sock.on("end", () => {
      let res;
      try {
        res = JSON.parse(data || "{}");
      } catch (e) {
        reject(e);
        return;
      }
      if (res.ok === false) reject(new Error(res.error));
      else resolve(res);
    });
  });
}

async function request(action, params = {}) {
  await ensureDaemon();
  return requestOnce(action, params);
}

function controlRegister(info, parsed, pid) {
  const envUrl = process.env.PI_CHISEL_CONTROL?.trim();
  const envToken = process.env.PI_CHISEL_TOKEN?.trim();
  let url = envUrl || info?.control_url || "";
  if (!url && parsed.dest) {
    const host = String(parsed.dest).replace(/^[a-z+]+:\/\//i, "").split(":")[0];
    const port = Number(process.env.PI_CHISEL_CONTROL_PORT || 14442);
    if (host) url = `http://${host}:${port}/control`;
  }
  const token = envToken || info?.token || "";
  if (!url || !token) return Promise.resolve({ registered: false });
  const payload = JSON.stringify({
    token,
    event: "register",
    pid,
    dest: parsed.dest,
    tunnels: (parsed.tunnels || []).map((t) => t.spec),
    label: `shim ${process.argv.slice(1).join(" ")}`.slice(0, 120),
    source: "shim",
  });
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      resolve({ registered: false });
      return;
    }
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname,
        method: "POST",
        headers: { "content-type": "application/json" },
        timeout: 2000,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ registered: res.statusCode === 200 }));
      },
    );
    req.on("error", () => resolve({ registered: false }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ registered: false });
    });
    req.end(payload);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  let parsed;
  try {
    parsed = parseChiselArgs(argv);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }

  let info;
  try {
    info = await request("info");
  } catch {
    // No daemon reachable: exec the real binary in place (graceful degrade).
    const child = spawn(realBin, argv, { stdio: "inherit" });
    child.on("exit", (code) => process.exit(code ?? 1));
    return;
  }

  const childRes = await request("spawn_child", {
    bin: realBin,
    argv,
    mode: parsed.mode,
    port: parsed.port,
    dest: parsed.dest,
    tunnels: (parsed.tunnels || []).map((t) => t.spec),
    label: `shim ${argv.join(" ")}`.slice(0, 120),
  });
  const child = childRes.child;

  console.error(
    `pi-chisel ${parsed.mode} running under daemon (id ${child.id}, pid ${child.pid}, log ${child.log_path})`,
  );

  if (parsed.mode === "client") {
    controlRegister(info, parsed, child.pid).catch(() => {});
  }

  // Block like the nc shim does, polling the daemon for the child's state so
  // a tool harness sees a foreground process; forward signals into a stop.
  let stopping = false;
  const stopAndExit = async (code) => {
    if (stopping) return;
    stopping = true;
    try {
      await request("kill", { id: child.id });
    } catch {}
    process.exit(code);
  };
  process.on("SIGINT", () => stopAndExit(130));
  process.on("SIGTERM", () => stopAndExit(143));

  for (;;) {
    let status;
    try {
      status = await request("child_status", { id: child.id });
    } catch {
      // daemon vanished; chisel keeps running under init, we just stop waiting
      setTimeout(() => {}, 2_147_483_647);
      return;
    }
    if (!status.running) {
      console.error(
        `pi-chisel child ${child.id} exited (code ${status.exit_code ?? "n/a"}, signal ${status.exit_signal ?? "n/a"})`,
      );
      process.exit(status.exit_code ?? 0);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

main().catch((e) => {
  console.error(`pi-chisel shim: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
