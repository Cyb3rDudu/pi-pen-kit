import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSpoilerLookup, readEmbargo, writeEmbargo, clearEmbargo } from "./index";

describe("spoiler pattern", () => {
  it("blocks answer-revealing queries", () => {
    expect(isSpoilerLookup("htb doubletake writeup")).toBe(true);
    expect(isSpoilerLookup("HTB DoubleTake Walkthrough")).toBe(true);
    expect(isSpoilerLookup("doubletake user.txt flag location")).toBe(true);
    expect(isSpoilerLookup("htb solution for zentara deploy")).toBe(true);
    expect(isSpoilerLookup("machine write-up 2026")).toBe(true);
    expect(isSpoilerLookup("spoiler: doubletake root")).toBe(true);
  });

  it("lets vulnerability research through", () => {
    expect(isSpoilerLookup("CVE-2026-41567 docker archive api")).toBe(false);
    expect(isSpoilerLookup("musl crypt 256 byte asterisk openssh")).toBe(false);
    expect(isSpoilerLookup("docker 29.5.0 security advisory")).toBe(false);
    expect(isSpoilerLookup("zentara.htb nginx version banner")).toBe(false);
    expect(isSpoilerLookup("man xz tar extraction symlink")).toBe(false);
  });
});

describe("embargo state", () => {
  let dir: string;
  let file: string;
  const origEnv = process.env.PI_HTB_EMBARGO_FILE;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "htb-embargo-"));
    file = join(dir, "state.json");
    process.env.PI_HTB_EMBARGO_FILE = file;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (origEnv === undefined) delete process.env.PI_HTB_EMBARGO_FILE;
    else process.env.PI_HTB_EMBARGO_FILE = origEnv;
  });

  it("writes, reads, and clears state", () => {
    expect(readEmbargo(file)).toBeNull();
    const state = writeEmbargo("doubletake", file);
    expect(state.machine).toBe("doubletake");
    expect(existsSync(file)).toBe(true);
    const back = readEmbargo(file);
    expect(back?.machine).toBe("doubletake");
    expect(Date.parse(back!.expires_at)).toBeGreaterThan(Date.now());
    expect(clearEmbargo(file)).toBe(true);
    expect(readEmbargo(file)).toBeNull();
    expect(existsSync(file)).toBe(false);
  });

  it("treats expired state as inactive and cleans up", () => {
    writeEmbargo("oldbox", file);
    // Rewind the state into the past.
    const fs = require("node:fs") as typeof import("node:fs");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    raw.expires_at = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(readEmbargo(file)).toBeNull();
    expect(existsSync(file)).toBe(false);
  });

  it("survives garbage files", () => {
    const fs = require("node:fs") as typeof import("node:fs");
    fs.writeFileSync(file, "not json at all");
    expect(readEmbargo(file)).toBeNull();
  });
});