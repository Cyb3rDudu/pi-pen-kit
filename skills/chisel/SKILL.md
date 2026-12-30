---
name: chisel
description: "Tunneling skill for the pi-chisel extension: reaching internal networks through a pivot box when kali cannot route there. Covers both directions (kali as chisel server, kali as chisel client), the chisel_connect command generator, tunnel registry probes, and the nxc/impacket workflow against tunnelled ports. Use this skill whenever the task is about pivoting, port forwarding, or running kali tools against a routed-inaccessible network."
license: private
metadata:
  category: security
  scope: chisel
---

# Tunneling — pi-chisel

pi-chisel wraps [chisel](https://github.com/jpillora/chisel) (TCP-over-HTTP)
behind a **broker daemon that runs on kali**. Tools run on kali against local
ports; the tunnel carries them into the target network.

## The one rule — and the detail that bites

**The endpoint is always kali.** Whatever the direction, the port your tools
connect to (`nxc ldap://127.0.0.1:3891`) is a local listener on **kali**, and
the daemon that owns the chisel processes also runs on **kali**.

> ⚠️ **`R:`-ports land on KALI, not halo.** Your bash runs on halo. Verify a
tunnel with `ss -tlnp` / the daemon logs **via `ssh kali-halo`** (or
`chisel_probe`/`chisel_tunnels {probe:true}`, die im Daemon auf kali laufen) —
nie „lokal" auf halo prüfen. Und der **`dest`-Host ist kali's tun0/HTB-VPN-IP**
(`ssh kali-halo 'ip -o -4 addr show dev tun0'`), nicht `192.168.1.200` (LAN)
und nicht halo. Wenn die Box kann: sie muss kali auf der tun0 erreichen.
Läuft der chisel-Server auf kali falsch gebunden oder haste ein `dest` mit
LAN-IP → Box-Timeout, Registry bleibt leer.

## Two directions, pick by who dials

| Situation | Tool | Who dials whom | `R:` ports land on |
|---|---|---|---|
| You have a foothold box; kali cannot route to the target net | `chisel_serve` | **box connects to kali** (kali = server) | kali |
| A chisel server already exists somewhere (box, VPS); kali should consume it | `chisel_client_start` | **kali connects to remote** (kali = client) | kali |

The common HTB case is the first: a foothold (GN01, …) is dual-homed into a
network kali cannot reach (AD 192.168.100.0/24, …).

## Workflow — kali as server (the usual case)

```
1. chisel_serve { port: 9999 }
      → chisel server --reverse on kali; returns id, port, client_auth

2. chisel_connect {
     dest: "http://10.10.15.211:9999",              # kali's tun0/VPN address — NOT 192.168.1.x
     tunnels: ["R:3891:192.168.100.1:389",
               "R:6361:192.168.100.1:636",         # LDAPS — prefer this, see below
               "R:4451:192.168.100.1:445"],
     label: "gn01→ad"
   }
      → returns one `nohup chisel client …` command
      → RUN IT ON THE BOX via sliver_exec / nc_exec

3. chisel_tunnels { probe: true }
      → registry shows the client + per-tunnel alive=true/false (TCP probe!)

4. nxc ldaps://127.0.0.1:6361 -u gabby.t -p '…'
      → runs on kali, through the tunnel
```

### Which tunnels to request

- **Tunnel the service you actually use.** For AD LDAP auth use `R:…:636`
  (LDAPS) and point nxc at `ldaps://127.0.0.1:6361` — a plain-LDAP success and
  an LDAPS success are different claims; don't mix them up in reports.
- **One local port per remote port.** Local port is free to pick (`3891`,
  `6361`, `4451`); the remote side must be the exact service host:port.
- **`R:socks`** gives a SOCKS5 proxy on kali (e.g. `chisel_connect { tunnels:
  ["R:socks"] }` → `proxychains` for tools that don't take a port).
  `R:socks` needs the server started with socks5 (chisel_serve `socks5: true`).

### Working recipe (verified end-to-end)

Der Weg, der auf einer Dual-Homed-Box (z.B. GN01 → AD) funktioniert hat:

```
1. chisel_serve { port: 9999 }                       # Server auf KALI
2. chisel_connect { dest:"http://<KALI-tun0>:9999",  # tun0-IP! (ssh kali-halo 'ip -o -4 addr show dev tun0')
                    tunnels:["R:6361:192.168.100.1:636"] }   → Command
3. Auf der Box: chisel-Binary deployen (upload/execute) und den Command starten
4. chisel_tunnels { probe: true }                    # R:6361 alive=true auf kali
5. nxc ldaps://127.0.0.1:6361 -u <user> -p '<pass>'
```

**Versions-Match beim Box-Binary:** der sicherste Trick ist **dasselbe Binary
für Server & Client** — kali `/usr/bin/chisel` als Server, und genau dieses
Binary (per `msf_session_upload local_path=/mnt/halo/chisel` oder
`ssh kali-halo` + Shared Folder) auf der Box als Client. Vermeidet
default-Profil-/Version-Mismatches zwischen den chisel-Builds.

```bash
# Binary von kali nach halo (falls nötig), dann in den Shared Folder fürs Target:
scp dudu@192.168.1.200:/usr/bin/chisel ~/shared/kali/chisel
# > auf der Box: msf_session_upload local_path=/mnt/halo/chisel  (KALI-Pfad!)
```

## Workflow — kali as client (outbound)

Use when a chisel server already exists somewhere and kali should dial it:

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
kali, same consumption pattern as above.

## Verification discipline

- **Never assume a tunnel works because the process started.** Always
  `chisel_tunnels { probe: true }` (or `chisel_probe { port }`) — `alive` is a
  real TCP connect on kali. A registered client with `alive:false` means the
  far side is not answering.
- If a client registered but a probe is dead: `chisel_logs { kind: "server",
  id: "<server_id>" }` (auth handshake, tunnel open errors) and the client log
  on the box (`/tmp/pi-chisel-client.log` by default).
- `chisel_connect mode=note` pre-registers a tunnel you started by hand
  (without self-registration) so `chisel_tunnels` still knows it.

## Details that bite

- **`dest` host must be an address the box can reach kali on** — the tun0/VPN
  address (e.g. `10.10.15.211`), not the LAN IP. The control channel URL is
  derived from the `dest` host, so a wrong host breaks self-registration too
  (tunnel works, registry never hears of it → `chisel_tunnels` empty).
  Optional override: `chisel_connect { control_url: "http://host:14442/control" }`.
- **`chisel_serve` auth**: the returned `client_auth` (`user:pass`) is added
  automatically by `chisel_connect` when `dest` matches a managed server —
  don't hand-roll it.
- **Tunnel ports bind on kali only** (`127.0.0.1` for `R:`). Tools on halo
  (bladebro/browser) cannot use them directly — run the tool on kali.
- **`chisel_serve` requires the `chisel` binary on kali**; `chisel_connect`'s
  generated box command needs only `chisel` + `curl` on the box.
- **Cleanup**: `chisel_serve_stop` / `chisel_client_stop` for the kali-side
  processes; `chisel_close { client_id }` un-registers a box client (and kills
  it only if it is a local chisel process — a remote box process must be
  killed on the box).
- **Kill the box-side client when the engagement ends** — the nohup'd chisel
  client survives exec contexts by design.

## Tool map

| Tool | Purpose |
|---|---|
| `chisel_info` | daemon status, control bind, chisel binary, counts |
| `chisel_serve` / `chisel_servers` / `chisel_serve_stop` | kali = server (boxes connect) |
| `chisel_client_start` / `chisel_client_list` / `chisel_client_stop` | kali = client (kali dials out) |
| `chisel_connect` | build the box command (`mode=command`) or pre-register (`mode=note`) |
| `chisel_tunnels` / `chisel_probe` | registry + TCP health probes |
| `chisel_clients` / `chisel_close` | registry management |
| `chisel_logs` / `chisel_events` | logs (server/client) + lifecycle events |
| `/chisel [status\|reconnect\|disconnect]` | session-level control |
