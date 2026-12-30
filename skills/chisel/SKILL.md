---
name: chisel
description: "Tunneling skill for the pi-chisel extension: reaching internal networks through a pivot box when attack box cannot route there. Covers both directions (attack box as chisel server, attack box as chisel client), the chisel_connect command generator, tunnel registry probes, and the nxc/impacket workflow against tunnelled ports. Use this skill whenever the task is about pivoting, port forwarding, or running attack box tools against a routed-inaccessible network."
license: private
metadata:
  category: security
  scope: chisel
---

# Tunneling — pi-chisel

pi-chisel wraps [chisel](https://github.com/jpillora/chisel) (TCP-over-HTTP)
behind a **broker daemon that runs on the attack box**. Tools run on the attack box against local
ports; the tunnel carries them into the target network.

## The one rule — and the detail that bites

**The endpoint is always the attack box.** Whatever the direction, the port your tools
connect to (`nxc ldap://127.0.0.1:3891`) is a local listener on the **attack box**, and
the daemon that owns the chisel processes also runs on the **attack box**.

> ⚠️ **`R:`-ports land on the ATTACK BOX, not the operator host.** Your bash
runs on the operator host. Verify a tunnel on the attack box (`ss -tlnp` /
daemon logs over SSH) or via `chisel_probe` / `chisel_tunnels {probe:true}`
(these run in the daemon on the attack box) — never "locally" on the
operator host. And the **`dest` host is the attack box's VPN/tun address**
(whatever the target box can reach it on), not its LAN IP and not the
operator host. If the chisel server binds wrong or `dest` carries the LAN
IP → box timeout, registry stays empty. (The concrete host/path mapping for
this harness is in `pt-environment`.)

## Two directions, pick by who dials

| Situation | Tool | Who dials whom | `R:` ports land on |
|---|---|---|---|
| You have a foothold box; the attack box cannot route to the target net | `chisel_serve` | **box connects to the attack box** (attack box = server) | attack box |
| A chisel server already exists somewhere (box, VPS); the attack box should consume it | `chisel_client_start` | **attack box connects to remote** (attack box = client) | attack box |

The common HTB case is the first: a foothold box is dual-homed into an
internal network the attack box cannot reach.

## Workflow — attack box as server (the usual case)

```
1. chisel_serve { port: 9999 }
      → chisel server --reverse on the attack box; returns id, port, client_auth

2. chisel_connect {
     dest: "http://<ATTACK-BOX-VPN-IP>:9999",       # address the box can reach — NOT the LAN IP
     tunnels: ["R:3891:<target-ip>:389",
               "R:6361:<target-ip>:636",           # LDAPS — prefer this, see below
               "R:4451:<target-ip>:445"],
     label: "pivot→ad"
   }
      → returns one `nohup chisel client …` command
      → RUN IT ON THE BOX via sliver_exec / nc_exec

3. chisel_tunnels { probe: true }
      → registry shows the client + per-tunnel alive=true/false (TCP probe!)

4. nxc ldaps://127.0.0.1:6361 -u <user> -p '<pass>'
      → runs on the attack box, through the tunnel
```

### Which tunnels to request

- **Tunnel the service you actually use.** For AD LDAP auth use `R:…:636`
  (LDAPS) and point nxc at `ldaps://127.0.0.1:6361` — a plain-LDAP success and
  an LDAPS success are different claims; don't mix them up in reports.
- **One local port per remote port.** Local port is free to pick (`3891`,
  `6361`, `4451`); the remote side must be the exact service host:port.
- **`R:socks`** gives a SOCKS5 proxy on the attack box (e.g. `chisel_connect { tunnels:
  ["R:socks"] }` → `proxychains` for tools that don't take a port).
  `R:socks` needs the server started with socks5 (chisel_serve `socks5: true`).

### Working recipe (verified end-to-end)

The path that worked on a dual-homed foothold box → internal AD network:

```
1. chisel_serve { port: 9999 }                       # server on the attack box
2. chisel_connect { dest:"http://<ATTACK-BOX-VPN-IP>:9999",  # VPN/tun IP the box can reach
                    tunnels:["R:6361:<target-ip>:636"] }   → command
3. On the box: deploy the chisel binary (upload/execute) and start the command
4. chisel_tunnels { probe: true }                    # R:6361 alive=true on the attack box
5. nxc ldaps://127.0.0.1:6361 -u <user> -p '<pass>'
```

**Version match for the box binary:** the safest trick is **the same binary
for server & client** — the attack box's `chisel` as server, and that exact
binary (via `msf_session_upload` from the attack-box path, or SSH + shared
folder) on the box as client. Avoids profile/version mismatches between
chisel builds.

```bash
# Binary from the attack box to a shared folder the box can fetch:
#   (exact host/path mapping — see pt-environment)
# On the box: msf_session_upload local_path=<attack-box-path>/chisel remote_path=/tmp/chisel
```

## Workflow — attack box as client (outbound)

Use when a chisel server already exists somewhere and attack box should dial it:

```
1. chisel_client_start {
     dest: "http://<remote-server>:9999",
     tunnels: ["R:3891:10.0.0.5:389"],
     auth: "user:pass"            # if the remote server requires it
   }
2. chisel_client_list          → running, log_path
3. chisel_client_stop { client_id: "cl3" }
```

chisel `R:` still means "listener on the dialing side" → listeners land on
attack box, same consumption pattern as above.

## Verification discipline

- **Never assume a tunnel works because the process started.** Always
  `chisel_tunnels { probe: true }` (or `chisel_probe { port }`) — `alive` is a
  real TCP connect on the attack box. A registered client with `alive:false` means the
  far side is not answering.
- If a client registered but a probe is dead: `chisel_logs { kind: "server",
  id: "<server_id>" }` (auth handshake, tunnel open errors) and the client log
  on the box (`/tmp/pi-chisel-client.log` by default).
- `chisel_connect mode=note` pre-registers a tunnel you started by hand
  (without self-registration) so `chisel_tunnels` still knows it.

## Details that bite

- **`dest` host must be an address the box can reach the attack box on** — the tun0/VPN
  address (e.g. `10.10.15.211` — the VPN interface address), not the LAN IP. The control channel URL is
  derived from the `dest` host, so a wrong host breaks self-registration too
  (tunnel works, registry never hears of it → `chisel_tunnels` empty).
  Optional override: `chisel_connect { control_url: "http://host:14442/control" }`.
- **`chisel_serve` auth**: the returned `client_auth` (`user:pass`) is added
  automatically by `chisel_connect` when `dest` matches a managed server —
  don't hand-roll it.
- **Tunnel ports bind on the attack box only** (`127.0.0.1` for `R:`). Tools on
  the operator host (e.g. a browser) cannot use them directly — run the tool on
  the attack box.
- **`chisel_serve` requires the `chisel` binary on the attack box**; `chisel_connect`'s
  generated box command needs only `chisel` + `curl` on the box.
- **Cleanup**: `chisel_serve_stop` / `chisel_client_stop` for the attack box-side
  processes; `chisel_close { client_id }` un-registers a box client (and kills
  it only if it is a local chisel process — a remote box process must be
  killed on the box).
- **Kill the box-side client when the engagement ends** — the nohup'd chisel
  client survives exec contexts by design.

## Tool map

| Tool | Purpose |
|---|---|
| `chisel_info` | daemon status, control bind, chisel binary, counts |
| `chisel_serve` / `chisel_servers` / `chisel_serve_stop` | attack box = server (boxes connect) |
| `chisel_client_start` / `chisel_client_list` / `chisel_client_stop` | attack box = client (attack box dials out) |
| `chisel_connect` | build the box command (`mode=command`) or pre-register (`mode=note`) |
| `chisel_tunnels` / `chisel_probe` | registry + TCP health probes |
| `chisel_clients` / `chisel_close` | registry management |
| `chisel_logs` / `chisel_events` | logs (server/client) + lifecycle events |
| `/chisel [status\|reconnect\|disconnect]` | session-level control |
