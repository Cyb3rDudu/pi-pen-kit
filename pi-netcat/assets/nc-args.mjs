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
          const inline = flags.slice(j + 1);
          port = Number(inline || readValue(i, "p"));
          if (!inline) i++;
          break;
        } else if (flag === "s") {
          const inline = flags.slice(j + 1);
          host = inline || readValue(i, "s");
          if (!inline) i++;
          break;
        } else {
          throw new Error(`unsupported nc flag: -${flag}`);
        }
      }
      continue;
    }
    positional.push(arg);
  }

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
