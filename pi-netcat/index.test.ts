import { describe, expect, it } from "vitest";
import { assetPath, shimDir, shimPath } from "./index";
import { dirname } from "node:path";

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
