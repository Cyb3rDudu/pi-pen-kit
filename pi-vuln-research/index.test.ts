import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractCves, parseNmapXml, pocSearch, stripAnsi } from "./index";

describe("stripAnsi", () => {
  it("removes color and erase-line sequences", () => {
    expect(stripAnsi("\u001b[0;32mApache\u001b[K\u001b[0m httpd")).toBe("Apache httpd");
    expect(stripAnsi("\u001b[31mred\u001b[39m")).toBe("red");
  });
  it("leaves plain text untouched", () => {
    expect(stripAnsi("linux/local/47923.txt")).toBe("linux/local/47923.txt");
  });
});

describe("extractCves", () => {
  const nvdFixture = {
    vulnerabilities: [
      {
        cve: {
          id: "CVE-2026-142748",
          published: "2026-11-02T10:00:00.000",
          lastModified: "2026-11-03T10:00:00.000",
          descriptions: [
            { lang: "de", value: "deutsche Beschreibung" },
            { lang: "en", value: "Unauthenticated RCE in classic ASP.NET on IIS 10 via WinSxS carrier paths." },
          ],
          metrics: {
            cvssMetricV31: [
              {
                cvssData: { baseScore: 9.8, vectorString: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" },
              },
            ],
          },
          configurations: [
            {
              nodes: [
                {
                  cpeMatch: [
                    { criteria: "cpe:2.3:a:microsoft:iis:10.0:*:*:*:*:*:*:*" },
                    { criteria: "cpe:2.3:microsoft:iis:10.0:*:*:*:*:*:*:*" },
                  ],
                },
              ],
            },
          ],
        },
      },
      { cve: {} },
    ],
  };

  it("extracts id, english description, cvss, and cpe matches", () => {
    const cves = extractCves(nvdFixture);
    expect(cves).toHaveLength(1); // empty cve object is skipped
    const c = cves[0];
    expect(c.id).toBe("CVE-2026-142748");
    expect(c.description).toContain("Unauthenticated RCE");
    expect(c.cvss?.score).toBe(9.8);
    expect(c.cvss?.version).toBe("3.1");
    expect(c.cpeMatch.some((x) => x.startsWith("cpe:2.3:a:microsoft:iis"))).toBe(true);
  });

  it("handles empty and malformed responses", () => {
    expect(extractCves({})).toEqual([]);
    expect(extractCves(null)).toEqual([]);
    expect(extractCves({ vulnerabilities: "nope" })).toEqual([]);
  });
});

describe("parseNmapXml", () => {
  const xml = `<?xml version="1.0"?>
<nmaprun>
  <host>
    <ports>
      <port protocol="tcp" portid="22">
        <state state="open"/>
        <service name="ssh" product="OpenSSH" version="10.6" extrainfo="Ubuntu"/>
      </port>
      <port protocol="tcp" portid="443">
        <state state="open"/>
        <service name="https" product="IIS" version="10.0" extrainfo="Classic ASP.NET"/>
      </port>
      <port protocol="tcp" portid="3389">
        <state state="closed"/>
        <service name="msrdp"/>
      </port>
      <port protocol="udp" portid="53">
        <state state="open"/>
        <service name="domain"/>
      </port>
    </ports>
  </host>
</nmaprun>`;

  it("extracts open tcp/udp services with product and version", () => {
    const findings = parseNmapXml(xml);
    expect(findings).toHaveLength(3);
    const https = findings.find((f) => f.port === 443);
    expect(https?.product).toBe("IIS");
    expect(https?.version).toBe("10.0");
    expect(https?.extrainfo).toBe("Classic ASP.NET");
    const ssh = findings.find((f) => f.port === 22);
    expect(ssh?.product).toBe("OpenSSH");
  });

  it("skips closed ports", () => {
    const findings = parseNmapXml(xml);
    expect(findings.find((f) => f.port === 3389)).toBeUndefined();
  });

  it("handles empty xml", () => {
    expect(parseNmapXml("")).toEqual([]);
  });
});

describe("pocSearch degradation", () => {
  const origHost = process.env.PI_VULN_TOOLS_HOST;
  const origCache = process.env.PI_VULN_CACHE_DIR;

  beforeEach(() => {
    // No remote runtime; the agent host has no local searchsploit/nuclei either,
    // so every source must degrade to "unavailable" instead of throwing.
    process.env.PI_VULN_TOOLS_HOST = "";
    process.env.PI_VULN_CACHE_DIR = mkdtempSync(join(tmpdir(), "pi-vuln-test-"));
  });

  afterEach(() => {
    if (origHost === undefined) delete process.env.PI_VULN_TOOLS_HOST;
    else process.env.PI_VULN_TOOLS_HOST = origHost;
    if (origCache === undefined) delete process.env.PI_VULN_CACHE_DIR;
    else process.env.PI_VULN_CACHE_DIR = origCache;
  });

  it("returns unavailable notes when no tool runtime exists", async () => {
    const result = await pocSearch("CVE-2026-142748", "cve");
    expect(result.runtime).toBe("none");
    expect(result.sources.length).toBeGreaterThan(0);
    for (const s of result.sources) {
      expect(["unavailable", "error", "empty", "ok"]).toContain(s.status);
    }
    expect(result.sources.every((s) => s.status === "unavailable")).toBe(true);
  });
});