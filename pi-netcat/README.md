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
| `nc_listener_stop` | Stop a listener |
| `nc_sessions` | List connected reverse-shell sessions |
| `nc_read` | Drain buffered output from a session |
| `nc_write` | Write input to a session |
| `nc_close` | Close a session |

## Workflow

1. Ensure `pi-netcat/assets` is first in `PATH`.
2. Let the agent start a listener normally:

   ```bash
   nc -lvnp 4444
   ```

3. When a reverse shell connects, call `nc_sessions`.
4. Use `nc_read` to collect output.
5. Use `nc_write` to send commands. It appends a newline by default.
6. Use `nc_close` or `nc_listener_stop` for cleanup.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PI_NETCAT_SOCKET` | `$TMPDIR/pi-netcat/pi-netcat.sock` | Unix socket used by the daemon, shim, and Pi tools |
| `PI_NETCAT_MAX_BUFFER_BYTES` | `1048576` | Per-session output buffer cap |
| `PI_NETCAT_DISABLE` | unset | Any non-empty value disables the Pi extension |

## Notes

- This does not attach to arbitrary existing `nc` processes. It works because
  the controlled shim owns the listener from the beginning.
- The daemon is local only and listens on a Unix socket. The TCP listeners you
  create are still exposed according to the host and port you bind.
- Reverse shells do not have reliable command-completion markers. Prefer
  timeout-based reads and explicit commands such as `printf` markers when you
  need deterministic output boundaries.
