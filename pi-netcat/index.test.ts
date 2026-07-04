import { describe, expect, it } from "vitest";
import { assetPath, shimDir, shimPath } from "./index";
import { dirname } from "node:path";
import { parseNcArgs } from "./assets/nc-args.mjs";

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

describe("parseNcArgs", () => {
  it("parses common combined listener flags", () => {
    expect(parseNcArgs(["-lvnp", "4444"])).toMatchObject({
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

  it("accepts keep-open mode", () => {
    expect(parseNcArgs(["-k", "-lvnp", "4444"]).keepOpen).toBe(true);
  });

  it("rejects client mode", () => {
    expect(() => parseNcArgs(["127.0.0.1", "4444"])).toThrow("listener mode");
  });
});
