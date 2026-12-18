import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { productGet } from "../../src/tools/product.js";

interface Fixture {
  records: { raw: Record<string, unknown>; expected: Record<string, unknown> }[];
}
const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/product-get.quality.json", import.meta.url), "utf8"),
) as Fixture;

describe("sankhya_product_get projection (recorded from Quality)", () => {
  it("has real records to check", () => {
    expect(fixture.records.length).toBeGreaterThanOrEqual(3);
  });

  it.each(fixture.records.map((r) => [r.raw["CODPROD"], r] as const))(
    "projects CODPROD %s exactly as seen end to end",
    (_code, record) => {
      expect(productGet.project(record.raw, {})).toEqual(record.expected);
    },
  );
});
