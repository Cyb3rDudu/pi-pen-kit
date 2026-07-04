/**
 * Parse a subset of netcat listener-mode arguments.
 * Supports common forms emitted by LLM agents:
 *   nc -lvnp 4444
 *   nc -lnvp 4444
 *   nc -l -p 4444
 *   nc -l -s 0.0.0.0 -p 4444
 *   nc -lvn 0.0.0.0 4444
 *   nc -k -lvnp 4444
 *
 * Deliberately rejects client-mode and file-transfer invocations.
 */

export function parseNcArgs(argv) {
  let listen = false;
  let verbose = false;
  let keepOpen = false;
  let host = "0.0.0.0";
  let port;
  const positional = [];

  function readValue(argvIndex, flag) {
    if (argvIndex + 1 >= argv.length) {
      throw new Error(`missing value for -${flag}`);
    }
    return argv[argvIndex + 1];
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-p") {
      port = Number(readValue(i, "p"));
      i++;
      continue;
    }
    if (arg === "-s") {
      host = readValue(i, "s");
      i++;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const flags = arg.slice(1);
      for (let j = 0; j < flags.length; j++) {
        const flag = flags[j];
        if (flag === "l") listen = true;
        else if (flag === "v") verbose = true;
        else if (flag === "n") continue;
        else if (flag === "k") keepOpen = true;
        else if (flag === "p") {
          // Inline value: everything after 'p' in the flag string, e.g. -p4444
          const inline = flags.slice(j + 1);
          if (inline.length > 0) {
            port = Number(inline);
          } else {
            // No inline value — the port should be the next argv element.
            // e.g. "-lvnp 4444" → "4444" is at argv[i+1]
            // We consume it from the next positional by looking ahead.
            if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
              port = Number(argv[i + 1]);
              i++; // consume the port arg
            } else {
              throw new Error(`missing port for -p`);
            }
          }
          break;
        } else if (flag === "s") {
          // Inline value: everything after 's' in the flag string, e.g. -s0.0.0.0
          const inline = flags.slice(j + 1);
          if (inline.length > 0) {
            host = inline;
          } else {
            // Fallback: next positional arg
            host = readValue(i, "s");
            i++;
          }
          break;
        } else {
          throw new Error(`unsupported nc flag: -${flag}`);
        }
      }
      continue;
    }
    positional.push(arg);
  }

  // Resolve positional host/port (e.g. "nc -lvn 0.0.0.0 4444")
  if (positional.length === 1 && port === undefined) {
    port = Number(positional[0]);
  } else if (positional.length >= 2 && port === undefined) {
    host = positional[positional.length - 2];
    port = Number(positional[positional.length - 1]);
  }

  if (!listen) throw new Error("only listener mode is supported");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid port: ${port}`);
  }

  return { listen, verbose, keepOpen, host, port };
}
