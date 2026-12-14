# pi-netcat

Pi extension and `nc` shim for reverse shells that need to stay usable across
agent tool calls.

## Why this exists

LLMs naturally start listeners with commands like:

```bash
nc -lvnp 4444
```

If that is the system `nc`, Pi has no reliable way to attach to the process
later. Its stdin/stdout belong to the shell invocation that started it. This
package makes `nc` controllable by replacing it with a PATH-first shim.

The shim starts a local daemon, registers the listener, and keeps all connected
reverse-shell sockets in daemon memory. Pi tools can then list sessions, read
buffered output, write commands, and close sessions.

## Components

| Path | Purpose |
|---|---|
| `index.ts` | Pi extension tools for controlling listeners and sessions |
| `assets/nc` | Executable `nc` compatibility shim |
| `assets/pi-nc-daemon.mjs` | Local Unix-socket daemon that owns listeners and shell sockets |

## Setup

Install dependencies:

```bash
cd pi-netcat
npm install
```

Register the extension with Pi by adding the package path to
`~/.pi/agent/settings.json`:

```json
{
  "packages": [
    "../../src/pi-pen-kit/pi-netcat"
  ]
}
```

Put the shim directory first in the environment used by Pi shell commands:

```bash
export PATH="/path/to/pi-pen-kit/pi-netcat/assets:$PATH"
```

After that, when the agent runs `nc -lvnp 4444`, it runs
`pi-netcat/assets/nc` instead of the system netcat.

## Supported shim invocations

The shim intentionally supports the listener forms agents usually emit:

```bash
nc -lvnp 4444
nc -lnvp 4444
nc -l -p 4444
nc -l -s 0.0.0.0 -p 4444
nc -lvn 0.0.0.0 4444
nc -k -lvnp 4444
```

Unsupported client-mode or file-transfer-style `nc` usage exits with a short
usage error. Add compatibility only as needed.

## Tools

| Tool | Purpose |
|---|---|
| `nc_info` | Show daemon status and the shim path to prepend to `PATH` |
| `nc_listener_start` | Start a controlled TCP listener directly from Pi |
| `nc_listeners` | List controlled listeners |
| `nc_listener_stop` | Stop a listener and close its active sessions |
| `nc_sessions` | List connected reverse-shell sessions (open and recently closed) |
| `nc_wait_session` | Wait for a new session event after triggering a shell |
| `nc_read` | Drain buffered output from a session |
| `nc_write` | Write input to a session |
| `nc_interrupt` | Send Ctrl-C or Ctrl-D to a stuck foreground process |
| `nc_probe` | Check whether a session is command-responsive |
| `nc_exec` | Run one command with a completion marker (POSIX, cmd.exe, PowerShell) |
| `nc_close` | Close a session |
| `nc_events` | Retrieve daemon events (listener/session lifecycle) |

## Workflow

1. Ensure `pi-netcat/assets` is first in `PATH`.
2. Let the agent start a listener normally:

   ```bash
   nc -lvnp 4444
   ```

3. When a reverse shell connects, Pi shows a notification automatically.
4. Use `nc_sessions` to find the session ID.
5. Use `nc_read` to collect the initial prompt.
6. Prefer `nc_exec` for commands. It appends a unique completion marker;
   on POSIX sessions it also wraps the command with a remote `timeout` and
   reports the exit code.
7. Use `nc_interrupt` then `nc_probe` if a session is open but not responding.
8. Use `nc_close` or `nc_listener_stop` for cleanup.

### Triggering shells

Reverse-shell trigger commands often hang or time out because the HTTP request
or command that launched the shell stays attached to it. That is expected. The
success signal is the `session_connected` notification or `nc_wait_session`,
not the trigger command's exit status.

Recommended sequence:

```text
nc_listener_start
trigger the reverse shell with a short HTTP/tool timeout
nc_wait_session
nc_read
nc_exec
```

### Command execution

`nc_exec` is the safer default for shell commands because raw `nc_write` can
leave the shell stuck in foreground programs such as `curl`, `mysql`, `ssh`, or
another `nc`.

**Shell dialects:** `nc_exec` accepts `shell: auto|posix|cmd|powershell`
(default `auto`). `auto` fingerprints the session once — by echoing a line
that expands differently per dialect — caches the result on the session, then
wraps commands accordingly: POSIX gets the `timeout`/`sh -c`/exit-code wrapper,
cmd.exe uses `command & echo MARKER`, PowerShell uses `command; echo MARKER`.
Windows sessions therefore work out of the box; an explicit `shell` value
overrides (and caches) the detection. `nc_probe` uses plain `echo` and is
cross-shell safe.

```json
{
  "session_id": "s1",
  "command": "whoami && id && hostname",
  "remote_timeout_seconds": 10,
  "timeout_ms": 12000
}
```

If a session becomes unresponsive:

1. Run `nc_interrupt` with `signal: "interrupt"`.
2. Run `nc_probe`.
3. If probe times out, close the session and spawn a fresh shell.

### Connection notifications

After the extension starts, a lightweight poll loop watches the daemon for
`session_connected` and `session_closed` events. When a reverse shell connects,
Pi displays an info notification with the remote address and session ID. When a
session closes, a warning notification appears.

### Binary-safe reads

By default, `nc_read` returns `text` (UTF-8) and `base64` fields. For binary
payloads, pass `raw: true` to omit the `text` field and return only `base64`
and `bytes`:

```json
{ "session_id": "s1", "raw": true }
```

### Event history

Use `nc_events` (with an optional `since` cursor) to query listener/session
lifecycle events stored in the daemon. Each call returns events after the given
cursor and a new cursor value for pagination.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PI_NETCAT_SOCKET` | `$TMPDIR/pi-netcat/pi-netcat.sock` | Unix socket used by the daemon, shim, and Pi tools |
| `PI_NETCAT_MAX_BUFFER_BYTES` | `1048576` | Per-session output buffer cap |
| `PI_NETCAT_MAX_CLOSED_SESSIONS` | `100` | Max closed sessions kept in memory for visibility |
| `PI_NETCAT_MAX_EVENTS` | `500` | Max lifecycle events kept in the daemon |
| `PI_NETCAT_DISABLE` | unset | Any non-empty value disables the Pi extension |

## Notes

- This does not attach to arbitrary existing `nc` processes. It works because
  the controlled shim owns the listener from the beginning.
- The daemon is local only and listens on a Unix socket. The TCP listeners you
  create are still exposed according to the host and port you bind.
- Reverse shells do not have reliable prompts. Prefer `nc_exec` when you need
  deterministic command boundaries and exit codes.
- Closed sessions are retained (up to `PI_NETCAT_MAX_CLOSED_SESSIONS`) for
  visibility but are pruned when the limit is exceeded.
- `nc_listener_stop` destroys all active sockets on that listener immediately.

## Smoke test

```bash
export PI_NETCAT_SOCKET=$(mktemp -u).sock
# Terminal 1: start listener
node assets/nc -lvnp 4444
# Terminal 2: connect with a real client netcat, not the shim
echo "hello" | /usr/bin/nc 127.0.0.1 4444
# Terminal 1 should show verbose output; Pi tools can then list/read sessions.
```
