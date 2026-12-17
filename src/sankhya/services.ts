/**
 * The ONLY place that decides which Ayko Connect services this server may call.
 *
 * Read-only by construction (ADR-0003): every entry must be a `*.Get` service. Tool input
 * never influences the service name; tools reference a key of this table.
 * Changes here require security review (CODEOWNERS) and keep test/security/allowlist.test.ts green.
 */
export const SANKHYA_SERVICES = {
  businessGroup: "AykoBusinessGroupProfileSP.Get",
  contact: "AykoContactProfileSP.Get",
  contract: "AykoContractRegistrationSP.Get",
  contractMeasurement: "AykoContractMeasurementSP.Get",
  contractVendorLink: "AykoContractVendorLinkSP.Get",
  employeeHierarchy: "AykoEmployeeHierarchySP.Get",
  employee: "AykoEmployeeProfileSP.Get",
  integrationEvent: "AykoEventProfileSP.Get",
  invoice: "AykoInvoiceProfileSP.Get",
  leadership: "AykoLeadershipProfileSP.Get",
  opportunity: "AykoOpportunityProfileSP.Get",
  partner: "AykoPartnerProfileSP.Get",
  product: "AykoProductRegistrationSP.Get",
  seller: "AykoSellerProfileSP.Get",
  service: "AykoServiceRegistrationSP.Get",
  user: "AykoUserProfileSP.Get",
  userRelationship: "AykoUserRelationshipSP.Get",
  contractorLink: "AykoVinculoPJProfileSP.Get",
} as const;

/**
 * Existing add-on read services that must NOT be reachable, with the reason.
 * AykoEmployeePayslipSP.Get returns the payslip PDF (base64): restricted data, huge payloads.
 */
export const DENIED_SERVICES = {
  "AykoEmployeePayslipSP.Get": "payslip PDF is restricted data",
} as const;

export type ServiceKey = keyof typeof SANKHYA_SERVICES;

const READ_ONLY_SERVICE_NAME = /^Ayko[A-Za-z]+SP\.Get$/;
const ALLOWED = new Set<string>(Object.values(SANKHYA_SERVICES));

export function isReadOnlyServiceName(name: string): boolean {
  return READ_ONLY_SERVICE_NAME.test(name);
}

/** Resolves a key to its service name; throws if the table was tampered with at runtime. */
export function resolveService(key: ServiceKey): string {
  const name = SANKHYA_SERVICES[key];
  if (!ALLOWED.has(name) || !isReadOnlyServiceName(name)) {
    throw new Error(`Service is not allowed: ${key}`);
  }
  return name;
}
