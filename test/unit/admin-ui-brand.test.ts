import { describe, expect, it } from "vitest";
import { LOGO_BLACK, LOGO_WHITE, TOKENS_CSS } from "../../src/admin/ui/brand.js";
import { COMPONENTS_CSS, FONT_FILES, fontFaces } from "../../src/admin/ui/html.js";
import { SENSITIVE } from "../../src/admin/ui/profiles.js";
import { toolCatalog } from "../../src/tools/catalog.js";

/** WCAG 2.2 relative luminance / contrast, the formula the design package uses. */
function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

function tokens(block: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of block.matchAll(/--([a-z0-9-]+):\s*(#[0-9A-Fa-f]{6})\s*;/g)) {
    out.set(m[1] as string, (m[2] as string).toUpperCase());
  }
  return out;
}

const split = TOKENS_CSS.indexOf("@media (prefers-color-scheme: light)");
const dark = tokens(TOKENS_CSS.slice(0, split));
const light = new Map([...dark, ...tokens(TOKENS_CSS.slice(split))]);

// Pairs the admin UI actually renders: [foreground token, background token, minimum ratio].
const PAIRS: [string, string, number][] = [
  ["color-text-primary", "color-bg-canvas", 4.5],
  ["color-text-body", "color-bg-canvas", 4.5],
  ["color-text-body", "color-bg-surface", 4.5],
  ["color-text-secondary", "color-bg-surface", 4.5],
  ["color-text-secondary", "color-bg-frame", 4.5],
  ["color-text-primary", "color-bg-raised", 4.5],
  ["color-text-primary", "color-bg-selected", 4.5],
  ["color-text-link", "color-bg-canvas", 4.5],
  ["color-text-link", "color-bg-surface", 4.5],
  ["color-action-primary-fg", "color-action-primary", 4.5],
  ["color-action-primary-fg", "color-action-primary-hover", 4.5],
  ["color-action-primary-fg", "color-action-primary-press", 4.5],
  ["color-danger-fg", "color-bg-surface", 4.5],
  ["color-risk-high-fg", "color-bg-surface", 4.5],
  ["color-risk-low-fg", "color-bg-surface", 4.5],
  ["color-status-success", "color-bg-surface", 4.5],
  // Non-text: focus ring and control borders need 3:1 (WCAG 1.4.11).
  ["color-focus-ring", "color-bg-canvas", 3],
  ["color-focus-ring", "color-bg-surface", 3],
  ["color-border-control", "color-bg-surface", 3],
];

describe("AYKO tokens in the admin UI", () => {
  it.each([
    ["dark", dark],
    ["light", light],
  ] as const)("keeps every rendered text/background pair accessible (%s)", (_name, theme) => {
    for (const [fg, bg, min] of PAIRS) {
      const a = theme.get(fg);
      const b = theme.get(bg);
      expect(a, fg).toBeDefined();
      expect(b, bg).toBeDefined();
      expect(contrast(a as string, b as string), `${fg} on ${bg}`).toBeGreaterThanOrEqual(min);
    }
  });

  it("matches the design package: violet action with black text on dark, deep violet on light", () => {
    expect(dark.get("color-action-primary")).toBe("#B063FF");
    expect(dark.get("color-action-primary-fg")).toBe("#000000");
    expect(light.get("color-action-primary")).toBe("#6E1FD6");
    expect(light.get("color-action-primary-fg")).toBe("#FFFFFF");
    expect(dark.get("color-focus-ring")).toBe("#31FCF3");
  });

  it("uses tokens only: no colour literal, no inline-style hook in the component CSS", () => {
    expect(COMPONENTS_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(COMPONENTS_CSS).not.toMatch(/rgba?\(/);
    expect(COMPONENTS_CSS).not.toContain("url(");
    expect(TOKENS_CSS).not.toContain("url(");
  });

  it("ships the official wordmarks as inert vector files", () => {
    for (const svg of [LOGO_WHITE, LOGO_BLACK]) {
      expect(svg.startsWith("<svg")).toBe(true);
      expect(svg).not.toMatch(/<script|foreignObject|href=|javascript:|<style|\son\w+\s*=/i);
      expect(svg).toContain('viewBox="0 0 761.84 194.2"');
    }
    expect(LOGO_WHITE).toContain('fill="#FFFFFF"');
    expect(LOGO_BLACK).not.toContain('fill="#FFFFFF"');
  });
});

describe("webfonts", () => {
  it("declares only the fixed, licensed files that are present", () => {
    expect(fontFaces([])).toBe("");
    const css = fontFaces(["konnect-700.woff2", "satoshi-variable.woff2", "evil.woff2", "../x"]);
    expect(css).toContain("font-family: 'Konnect'");
    expect(css).toContain("font-family: 'Satoshi'");
    expect(css).not.toContain("evil");
    expect(css).not.toContain("..");
    expect(css).toContain("font-display: swap");
    expect(Object.keys(FONT_FILES).every((f) => /^[a-z0-9-]+\.woff2$/.test(f))).toBe(true);
  });
});

describe("sensitive-field flags", () => {
  it("only name columns that exist in the tool catalog", () => {
    const catalog = toolCatalog();
    for (const [tool, fields] of Object.entries(SENSITIVE)) {
      expect(catalog.has(tool), tool).toBe(true);
      for (const field of Object.keys(fields))
        expect(catalog.get(tool), `${tool}.${field}`).toContain(field);
    }
  });
});
