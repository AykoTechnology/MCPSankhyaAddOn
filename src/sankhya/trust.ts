import { X509Certificate } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { rootCertificates } from "node:tls";

const MAX_BYTES = 256 * 1024;
const MAX_CERTS = 10;
const PEM_CERT = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g;

/**
 * Extra certificate authorities for the ERP connection only (an internal CA, for example AD CS).
 * The file holds PUBLIC certificates: a private key in it is refused. Every certificate must parse
 * and be inside its validity period, so an expired root fails at startup, loudly, instead of as a
 * TLS error on the first call. Errors name the problem, never the content of the file.
 */
export function loadExtraCa(path: string): string[] {
  if (!isAbsolute(path)) throw new Error("SANKHYA_CA_FILE must be an absolute path.");
  let text: string;
  try {
    if (statSync(path).size > MAX_BYTES) throw new Error("too large");
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error("SANKHYA_CA_FILE cannot be read (missing, unreadable or larger than 256 KiB).");
  }
  if (/PRIVATE KEY/.test(text)) {
    throw new Error(
      "SANKHYA_CA_FILE must hold public certificates only; it contains a private key.",
    );
  }
  const pems = text.match(PEM_CERT) ?? [];
  if (pems.length === 0) throw new Error("SANKHYA_CA_FILE holds no PEM certificate.");
  if (pems.length > MAX_CERTS)
    throw new Error(`SANKHYA_CA_FILE holds more than ${MAX_CERTS} certificates.`);

  const now = Date.now();
  for (const [i, pem] of pems.entries()) {
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(pem);
    } catch {
      throw new Error(`SANKHYA_CA_FILE certificate #${i + 1} is not a valid X.509 certificate.`);
    }
    if (Date.parse(cert.validFrom) > now || Date.parse(cert.validTo) < now) {
      throw new Error(`SANKHYA_CA_FILE certificate #${i + 1} is expired or not yet valid.`);
    }
  }
  return pems;
}

/** The public roots plus the extra authorities. Used only by the ERP client, never process-wide. */
export function erpTrustStore(extra: string[]): string[] {
  return [...rootCertificates, ...extra];
}
