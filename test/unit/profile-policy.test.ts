import { describe, expect, it } from "vitest";
import { diffProfiles, normalizeTools, profileHash, snapshotOf } from "../../src/policy/profile.js";
import { SENSITIVE, approvalReasons } from "../../src/policy/sensitivity.js";
import { TOOLS, adminCatalogOptions } from "../../src/tools/catalog.js";

const PARTNER = "sankhya_partner_get";
const PRODUCT = "sankhya_product_get";
const CONTRACT = "sankhya_contract_get";
const caps = adminCatalogOptions().caps;

describe("approvalReasons", () => {
  it("lets non-sensitive changes through at once", () => {
    expect(
      approvalReasons(undefined, [{ tool: PRODUCT, fields: ["codProd", "description"] }], caps),
    ).toEqual([]);
    expect(approvalReasons(undefined, [{ tool: PARTNER, fields: ["name"] }], caps)).toEqual([]);
  });

  it("holds a new personal or financial field, with the field named", () => {
    expect(
      approvalReasons(undefined, [{ tool: PARTNER, fields: ["name", "email"] }], caps),
    ).toEqual([`grants ${PARTNER}.email (personal)`]);
    expect(approvalReasons(undefined, [{ tool: CONTRACT, fields: ["prices"] }], caps)).toEqual([
      `grants ${CONTRACT}.prices (financial)`,
    ]);
  });

  it("does not hold what the profile already releases, nor any removal", () => {
    const before = [
      { tool: PARTNER, fields: ["name", "email"], masks: { email: "email" as const } },
    ];
    expect(approvalReasons(before, before, caps)).toEqual([]);
    expect(approvalReasons(before, [{ tool: PARTNER, fields: ["name"] }], caps)).toEqual([]);
    expect(approvalReasons(before, [], caps)).toEqual([]);
  });

  it("holds a weaker mask on a sensitive field, a child column included", () => {
    const before = [
      {
        tool: PARTNER,
        fields: ["contacts"],
        masks: { "contacts.email": "redact" as const },
      },
    ];
    const weaker = [
      { tool: PARTNER, fields: ["contacts"], masks: { "contacts.email": "email" as const } },
    ];
    expect(approvalReasons(before, weaker, caps)).toEqual([
      `weakens the mask on ${PARTNER}.contacts.email`,
    ]);
    const none = [{ tool: PARTNER, fields: ["contacts"] }];
    expect(approvalReasons(before, none, caps)).toHaveLength(1);
    const stronger = [
      { tool: PARTNER, fields: ["contacts"], masks: { "contacts.email": "redact" as const } },
    ];
    expect(approvalReasons(weaker, stronger, caps)).toEqual([]);
  });

  it("holds a higher record limit only on a tool that carries sensitive fields", () => {
    const before = [{ tool: PARTNER, fields: ["email"], maxRecords: 1 }];
    expect(
      approvalReasons(before, [{ tool: PARTNER, fields: ["email"], maxRecords: 3 }], caps),
    ).toEqual([`raises the record limit on ${PARTNER}`]);
    // no explicit limit means the tool's own cap, which is higher than 1
    expect(approvalReasons(before, [{ tool: PARTNER, fields: ["email"] }], caps)).toHaveLength(1);
    const plain = [{ tool: PRODUCT, fields: ["codProd"], maxRecords: 1 }];
    expect(
      approvalReasons(plain, [{ tool: PRODUCT, fields: ["codProd"], maxRecords: 50 }], caps),
    ).toEqual([]);
  });

  it("keeps SENSITIVE aligned with the catalog: every entry is a real column or child root", () => {
    for (const [tool, fields] of Object.entries(SENSITIVE)) {
      const entry = TOOLS.find((t) => t.name === tool);
      expect(entry, tool).toBeDefined();
      for (const f of Object.keys(fields)) {
        expect(entry?.columns, `${tool}.${f}`).toContain(f);
      }
    }
  });
});

describe("child columns", () => {
  it("derives the child collections each tool really returns", () => {
    const partner = TOOLS.find((t) => t.name === PARTNER);
    expect(partner?.children["contacts"]).toEqual(
      expect.arrayContaining(["email", "name", "codContato"]),
    );
    const contract = TOOLS.find((t) => t.name === CONTRACT);
    expect(Object.keys(contract?.children ?? {}).sort()).toEqual([
      "items",
      "occurrences",
      "prices",
    ]);
    expect(TOOLS.find((t) => t.name === PRODUCT)?.children).toEqual({});
  });

  it("only lists child collections whose root is a declared column", () => {
    for (const t of TOOLS) {
      for (const root of Object.keys(t.children))
        expect(t.columns, `${t.name}.${root}`).toContain(root);
    }
  });
});

describe("profileHash and diffProfiles", () => {
  const a = snapshotOf("d", [
    { tool: PRODUCT, fields: ["description", "codProd", "codProd"] },
    { tool: PARTNER, fields: ["name"], masks: { name: "last4" } },
  ]);
  const b = snapshotOf("d", [
    { tool: PARTNER, fields: ["name"], masks: { name: "last4" } },
    { tool: PRODUCT, fields: ["codProd", "description"] },
  ]);

  it("ignores order and duplicates, and tells different content apart", () => {
    expect(profileHash(a)).toBe(profileHash(b));
    expect(profileHash(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(profileHash(snapshotOf("other", a.tools))).not.toBe(profileHash(a));
    expect(profileHash(undefined)).toBe("");
    expect(normalizeTools(a.tools).map((t) => t.tool)).toEqual([PARTNER, PRODUCT].sort());
  });

  it("describes creation, additions, removals, masks and limits", () => {
    expect(diffProfiles(undefined, a)[0]).toBe("profile created");
    expect(diffProfiles(a, b)).toEqual([]);
    const c = snapshotOf("new text", [
      { tool: PRODUCT, fields: ["codProd", "reference"], maxRecords: 5 },
      { tool: PARTNER, fields: ["name"], masks: { name: "redact" } },
    ]);
    const lines = diffProfiles(a, c);
    expect(lines).toContain(`+ ${PRODUCT}: reference`);
    expect(lines).toContain(`- ${PRODUCT}: description`);
    expect(lines).toContain(`mask ${PARTNER}.name: last4 -> redact`);
    expect(lines).toContain(`limit ${PRODUCT}: tool default -> 5`);
    expect(lines.some((l) => l.startsWith("description:"))).toBe(true);
    expect(diffProfiles(a, undefined)).toEqual([
      "profile deleted",
      `- ${PARTNER}: name`,
      `- ${PRODUCT}: codProd, description`,
    ]);
  });
});
