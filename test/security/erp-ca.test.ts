import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkServerIdentity, rootCertificates } from "node:tls";
import { request } from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDispatcher } from "../../src/sankhya/http.js";
import { erpTrustStore, loadExtraCa } from "../../src/sankhya/trust.js";
import { testConfig } from "../helpers.js";

/**
 * The ERP sits behind a reverse proxy whose certificate comes from an internal CA (AD CS). The data plane
 * trusts that CA for the ERP connection only, and certificate verification is never switched off.
 * The certificates are generated here with the openssl CLI; nothing about them is a real credential.
 */
function haveOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const dir = mkdtempSync(join(tmpdir(), "erp-ca-"));
const f = (name: string): string => join(dir, name);
const run = (...args: string[]): void => {
  execFileSync("openssl", args, { stdio: "ignore", cwd: dir });
};

function makeCa(name: string): void {
  run(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    `${name}.key`,
    "-out",
    `${name}.crt`,
    "-days",
    "3650",
    "-subj",
    `/CN=${name}`,
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign",
  );
}

function makeLeaf(name: string, ca: string, sans: string): void {
  run(
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    `${name}.key`,
    "-out",
    `${name}.csr`,
    "-subj",
    "/CN=erp-proxy",
  );
  writeFileSync(f(`${name}.ext`), `subjectAltName=${sans}\nbasicConstraints=CA:FALSE\n`);
  run(
    "x509",
    "-req",
    "-in",
    `${name}.csr`,
    "-CA",
    `${ca}.crt`,
    "-CAkey",
    `${ca}.key`,
    "-CAcreateserial",
    "-out",
    `${name}.crt`,
    "-days",
    "3650",
    "-extfile",
    `${name}.ext`,
  );
}

describe.runIf(haveOpenssl())("trusting an internal CA for the ERP connection", () => {
  let server: Server;
  let url: URL;

  beforeAll(async () => {
    mkdirSync(dir, { recursive: true });
    makeCa("corp-ca");
    makeCa("other-ca");
    // The proxy certificate: a wildcard, as issued by the corporate CA.
    makeLeaf("proxy", "corp-ca", "DNS:*.app.ayko.local,DNS:localhost");
    server = createServer(
      { key: readFileSync(f("proxy.key")), cert: readFileSync(f("proxy.crt")) },
      (_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end('{"ok":true}');
      },
    );
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    url = new URL(`https://localhost:${(server.address() as AddressInfo).port}/`);
  });

  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  afterEach(() => vi.useRealTimers());

  const dispatcherWith = (caFile?: string) =>
    createDispatcher(testConfig(caFile ? { SANKHYA_CA_FILE: caFile } : {}));

  it("fails the TLS handshake without the corporate CA (nothing is trusted by default)", async () => {
    await expect(request(url, { dispatcher: dispatcherWith() })).rejects.toThrow(
      /self.signed|unable to (get|verify)|certificate/i,
    );
  });

  it("succeeds once the corporate CA is configured", async () => {
    const res = await request(url, { dispatcher: dispatcherWith(f("corp-ca.crt")) });
    expect(res.statusCode).toBe(200);
    expect(await res.body.json()).toEqual({ ok: true });
  });

  it("does not trust a different CA, even with a CA file set (verification stays on)", async () => {
    await expect(request(url, { dispatcher: dispatcherWith(f("other-ca.crt")) })).rejects.toThrow(
      /self.signed|unable to (get|verify)|certificate/i,
    );
  });

  it("adds the corporate CA to the public roots instead of replacing them", () => {
    const store = erpTrustStore(loadExtraCa(f("corp-ca.crt")));
    expect(store).toHaveLength(rootCertificates.length + 1);
    expect(store.slice(0, rootCertificates.length)).toEqual(rootCertificates);
    expect(store.at(-1)).toContain("BEGIN CERTIFICATE");
  });

  it("accepts a bundle with more than one certificate (root plus intermediates)", () => {
    writeFileSync(
      f("bundle.crt"),
      `${readFileSync(f("corp-ca.crt"), "utf8")}\n${readFileSync(f("other-ca.crt"), "utf8")}`,
    );
    expect(loadExtraCa(f("bundle.crt"))).toHaveLength(2);
  });

  it("matches the wildcard name of the corporate certificate", () => {
    // Pure name check, no DNS: erp.app.ayko.local is covered by *.app.ayko.local, a.b.app.ayko.local is not.
    const cert = new X509Certificate(readFileSync(f("proxy.crt")));
    const peer = {
      subject: { CN: "erp-proxy" },
      subjectaltname: cert.subjectAltName ?? "",
    } as never;
    expect(checkServerIdentity("erp.app.ayko.local", peer)).toBeUndefined();
    expect(checkServerIdentity("a.b.app.ayko.local", peer)).toBeInstanceOf(Error);
    expect(checkServerIdentity("erp.other.local", peer)).toBeInstanceOf(Error);
  });

  describe("the file is validated at startup, loudly", () => {
    const put = (name: string, text: string): string => {
      writeFileSync(f(name), text);
      return f(name);
    };

    it("refuses a relative path, a missing file and an empty file", () => {
      expect(() => loadExtraCa("ca.crt")).toThrow(/absolute/);
      expect(() => loadExtraCa(f("missing.crt"))).toThrow(/cannot be read/);
      expect(() => loadExtraCa(put("empty.crt", ""))).toThrow(/no PEM certificate/);
      expect(() => loadExtraCa(put("junk.crt", "not a certificate"))).toThrow(/no PEM certificate/);
    });

    it("refuses a file that carries a private key (public certificates only)", () => {
      const withKey = `${readFileSync(f("corp-ca.crt"), "utf8")}\n${readFileSync(f("corp-ca.key"), "utf8")}`;
      expect(() => loadExtraCa(put("with-key.pem", withKey))).toThrow(/private key/);
    });

    it("refuses a block that is not a valid certificate", () => {
      const bogus = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
      expect(() => loadExtraCa(put("bogus.crt", bogus))).toThrow(/not a valid X\.509/);
    });

    it("refuses an expired certificate instead of failing on the first call", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2200-01-01T00:00:00Z"));
      expect(() => loadExtraCa(f("corp-ca.crt"))).toThrow(/expired or not yet valid/);
    });

    it("refuses an oversized file and too many certificates", () => {
      expect(() => loadExtraCa(put("big.crt", "x".repeat(300 * 1024)))).toThrow(/cannot be read/);
      const one = readFileSync(f("corp-ca.crt"), "utf8");
      expect(() => loadExtraCa(put("many.crt", one.repeat(11)))).toThrow(/more than 10/);
    });

    it("never echoes the file content in an error", () => {
      const secretLike =
        "-----BEGIN PRIVATE KEY-----\nTOPSECRETKEYMATERIAL\n-----END PRIVATE KEY-----\n";
      try {
        loadExtraCa(put("leak.pem", secretLike));
      } catch (e) {
        expect((e as Error).message).not.toContain("TOPSECRETKEYMATERIAL");
      }
    });

    it("stops the process start-up (createDispatcher throws) instead of falling back to no extra CA", () => {
      expect(() => dispatcherWith(f("missing.crt"))).toThrow(/cannot be read/);
    });
  });
});

describe("SANKHYA_CA_FILE configuration", () => {
  it("is optional and absent by default", () => {
    expect(testConfig().sankhya.caFile).toBeUndefined();
  });

  it("must be an absolute path", () => {
    expect(() => testConfig({ SANKHYA_CA_FILE: "ca.crt" })).toThrow(/absolute/);
    expect(testConfig({ SANKHYA_CA_FILE: "/etc/erp-ca/ca.crt" }).sankhya.caFile).toBe(
      "/etc/erp-ca/ca.crt",
    );
  });

  it("never turns certificate verification off anywhere in src", () => {
    let hits = "";
    try {
      hits = execFileSync(
        "grep",
        ["-rEn", "rejectUnauthorized\\s*:\\s*false|NODE_TLS_REJECT_UNAUTHORIZED", "src"],
        {
          encoding: "utf8",
        },
      );
    } catch {
      // grep exits 1 when nothing matches: that is the expected outcome.
    }
    expect(hits).toBe("");
  });
});
