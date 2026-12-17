import { describe, expect, it } from "vitest";
import {
  DENIED_SERVICES,
  SANKHYA_SERVICES,
  isReadOnlyServiceName,
  resolveService,
  type ServiceKey,
} from "../../src/sankhya/services.js";

describe("service allowlist (security #1)", () => {
  it("contains only read-only *.Get services", () => {
    for (const name of Object.values(SANKHYA_SERVICES)) {
      expect(name, name).toMatch(/\.Get$/);
      expect(isReadOnlyServiceName(name), name).toBe(true);
    }
  });

  it("never contains write services", () => {
    for (const name of Object.values(SANKHYA_SERVICES)) {
      expect(name).not.toMatch(/CreateEvent|UpdateEvent|DeleteEvent|receiveEvent/);
    }
  });

  it("rejects write and arbitrary service names", () => {
    for (const bad of [
      "AykoPartnerProfileSP.CreateEvent",
      "AykoPartnerProfileSP.UpdateEvent",
      "AykoInvoiceProfileSP.DeleteEvent",
      "MobileLoginSP.login",
      "AykoPartnerProfileSP.Get/../x",
      "AykoPartnerProfileSP.Get&serviceName=X",
      "",
    ]) {
      expect(isReadOnlyServiceName(bad), bad).toBe(false);
    }
  });

  it("keeps explicitly denied read services out of the allowlist", () => {
    for (const denied of Object.keys(DENIED_SERVICES)) {
      expect(Object.values(SANKHYA_SERVICES)).not.toContain(denied);
    }
    expect(Object.values(SANKHYA_SERVICES)).not.toContain("AykoEmployeePayslipSP.Get");
  });

  it("resolveService refuses unknown keys", () => {
    expect(() => resolveService("nope" as ServiceKey)).toThrow();
    expect(resolveService("product")).toBe("AykoProductRegistrationSP.Get");
  });
});
