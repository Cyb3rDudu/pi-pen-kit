# pi-chisel

Pi extension wrapping [chisel](https://github.com/jpillora/chisel) TCP-over-HTTP
tunnels for agent-driven pivots, built on the pi-netcat daemon pattern.

## Why this exists

An agent with a foothold on a box wants to run `nxc`/`impacket` tools from the
operator host against an internal network (AD, SMB, LDAP) the host cannot route
to. The answer is always a chisel tunnel — but a bare `chisel client …` run
through `sliver_exec`/`nc_exec` blocks the exec context, dies with it, and
leaves nobody (including the next agent turn) knowing which port tunnels where.

pi-chisel makes tunnels **owned, registered, and observable**:

```
Pi (halo, control node)                kali-halo (broker)              box (GN01…)
──────────────────────    ─────────────────────────────────    ─────────────────────
chisel_serve        ──▶  daemon owns `chisel server --reverse`
chisel_connect      ──▶  returns exact client command      ──▶  nohup chisel client …
                                                             │ self-register (HTTP+token)
chisel_tunnels      ◀──  tunnel registry: R:3891 → DC:389  ◀──┘
chisel_probe        ◀──  TCP health check of local ports
nxc ldap://localhost:3891 ──▶ R:3891 ──▶ DC01:389
```

**Both directions, endpoint always kali.** chisel has two sides and the
extension supports both with kali as the end where your tools run:

- **kali as chisel SERVER** — `chisel_serve` (reverse mode). You are the server;
  a box runs the client and its `R:` ports become listeners on kali.
- **kali as chisel CLIENT** — `chisel_client_start`. A chisel server exists
  elsewhere (box, VPS); kali dials it and the `R:` ports become listeners on
  kali. Useful when you want to reach a far side through an existing server.

In both cases `nxc`/`impacket`/etc. run **on kali** against localhost ports.

Three planes, mirroring the kit's existing topology:

| Plane | Where | Transport |
|---|---|---|
| Extension → daemon | halo → kali-halo | SSH-forwarded loopback port → unix socket (`PI_CHISEL_DAEMON`, systemd user tunnel unit on halo, same as pi-netcat) |
| Box → daemon (control) | box → kali (same host as the tunnel endpoint) | HTTP POST with shared token (boxes can't SSH back); URL derived from the `dest` host the agent passes |
| Box → server (data) | box → kali-halo | the chisel tunnel itself |

## Components

| Path | Purpose |
|---|---|
| `index.ts` | Pi extension tools + `/chisel` command |
| `assets/pi-chisel-daemon.mjs` | Broker daemon: owns chisel servers, tunnel registry, control channel |
| `assets/chisel` | Executable PATH-first `chisel` shim (same contract as the `nc` shim) |
| `assets/chisel-shim.mjs` | Shim worker: daemon-owned spawn, self-registration, signal forwarding |
| `assets/chisel-args.mjs` | Argument parser + remote command builder (shared) |
| `deploy/pi-chisel.service` | Kali-side systemd unit for the daemon |

## Setup

### kali-halo (broker)

```bash
npm install -g @jpillora/chisel          # or distro package; daemon finds it via PATH
sudo mkdir -p /home/dudu/.local/share/pi-chisel
sudo cp ../assets/pi-chisel-daemon.mjs /home/dudu/.local/share/pi-chisel/
sudo cp ../deploy/pi-chisel.service /etc/systemd/system/
# Control channel binds 0.0.0.0 by default (per-engagement addresses like
# tun0 never live in config — the URL boxes dial is derived from the dest
# host in chisel_connect). Optional overrides only:
#   PI_CHISEL_CONTROL_PORT=14442
sudo systemctl daemon-reload && sudo systemctl enable --now pi-chisel
```

The control token is generated on first start into `/var/lib/pi-chisel/token`
(0600) and handed out by the tools — no manual secret needed. If you drive
pi from another box than the one holding the route (halo), mirror the
pi-netcat-tunnel pattern: an SSH tunnel to the daemon socket plus
`PI_CHISEL_DAEMON=127.0.0.1:<port>` (already wired in nix-conf for halo).

### Boxes (optional, for shim parity)

Copy `assets/chisel*` and `assets/chisel-args.mjs` to the box and prepend the
directory to `PATH`. Agents can then type `chisel …` verbatim on the box and
get daemon ownership + registration. Without the shim (or without node), the
generated command from `chisel_connect` still works — it needs only `chisel`
and `curl` on the box.

## Tools

| Tool | Purpose |
|---|---|
| `chisel_info` | Daemon status, control channel, shim dir |
| `chisel_serve` | Start a managed `chisel server --reverse` on the broker host (kali = SERVER; boxes connect) |
| `chisel_client_start` | Start a managed `chisel client` on the broker host (kali = CLIENT dialing a remote chisel server; R: ports become local listeners on kali) |
| `chisel_client_list` / `chisel_client_stop` | List / stop managed clients on kali |
| `chisel_servers` / `chisel_serve_stop` | List / stop servers |
| `chisel_connect` | Build the exact one-shot client command for the box (`mode=command`) or pre-register a manual one (`mode=note`) |
| `chisel_tunnels` | Tunnel registry, `probe: true` TCP-checks each local port |
| `chisel_clients` / `chisel_close` | Registry management |
| `chisel_probe` | TCP-connect a local R: port to verify end-to-end reachability |
| `chisel_logs` | Tail captured `chisel -v` logs (server / adopted child) |
| `chisel_events` | Lifecycle events with cursor |

## Scenario: nxc against AD through a pivot

```text
1. chisel_serve { port: 9999 }
2. sliver_exec on GN01 with the command from:
   chisel_connect {
     dest: "http://10.10.15.211:9999",
     tunnels: ["R:3891:192.168.100.1:389", "R:6361:192.168.100.1:636", "R:4451:192.168.100.1:445"],
     label: "gn01→ad"
   }
3. chisel_tunnels { probe: true }     → R:3891/R:6361/R:4451 alive=true
4. nxc ldaps://127.0.0.1:6361 -u gabby.t -p '…'
```

The command from step 2 backgrounds via `nohup`, registers itself with the
broker (curl, token in env — engagement-scoped value, visible in box `ps`,
which is acceptable for lab scope), and outlives the exec context.

## Shim behaviour (agent habit safety-net)

Same contract as the `nc` shim: a PATH-first `chisel` wrapper catches agents
that just type `chisel server …` / `chisel client …` in any exec context —
locally on the broker host or on a box. The daemon adopts the process (PID
verified against `/proc/*/cmdline`, so PID reuse can't poison the registry),
the shim blocks and forwards SIGINT/SIGTERM into a real stop. If node or the
daemon is unavailable, the shim degrades to exec'ing the real binary in place.

## Environment

| Variable | Meaning |
|---|---|
| `PI_CHISEL_DISABLE` | Don't load the extension |
| `PI_CHISEL_DAEMON` | `host:port` of a managed daemon (e.g. SSH tunnel to kali); never falls back to a local daemon |
| `PI_CHISEL_SOCKET` | Explicit daemon socket path (managed; no local spawn) |
| `PI_CHISEL_DIR` | State/log base dir (default `~/.local/state/pi-chisel`) |
| `PI_CHISEL_BIN` | chisel binary the daemon spawns (default `chisel`) |
| `PI_CHISEL_REAL` | Real binary behind the shim |
| `PI_CHISEL_CONTROL_BIND/_PORT` | Box-facing control channel bind (default 0.0.0.0:14442 in the unit; the box-facing URL is derived per chisel_connect from the dest host, or overridden via the `control_url` tool param) |
| `PI_CHISEL_TOKEN` / `PI_CHISEL_TOKEN_FILE` | Control token (auto-generated + persisted if unset) |

## Tests

```bash
npm test   # parser, command builder (real sh -n round-trips), daemon integration with stub binary
```
