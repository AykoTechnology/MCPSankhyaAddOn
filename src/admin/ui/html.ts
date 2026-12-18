/**
 * Server-side HTML with one rule: every dynamic value goes through `esc`. There is no inline
 * script, no inline style and no third-party asset, so the CSP can forbid all of them.
 */
const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function esc(value: unknown): string {
  // Only primitives are rendered; an object is never stringified into the page.
  const text =
    typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean" || typeof value === "bigint"
        ? String(value)
        : value instanceof Date
          ? value.toISOString()
          : "";
  return text.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);
}

export interface Viewer {
  name: string;
  upn: string;
  csrf: string;
  role: "admin" | "user";
  /** Has an active MCP user, so "My tokens" applies. */
  canTokens: boolean;
}

function navFor(viewer: Viewer): readonly { href: string; label: string }[] {
  return [
    ...(viewer.role === "admin"
      ? [
          { href: "/", label: "Overview" },
          { href: "/users", label: "Users" },
          { href: "/groups", label: "Groups" },
          { href: "/profiles", label: "Profiles" },
          { href: "/approvals", label: "Approvals" },
          { href: "/ops", label: "Operations" },
        ]
      : []),
    ...(viewer.canTokens ? [{ href: "/tokens", label: "My tokens" }] : []),
  ];
}

export function layout(
  title: string,
  active: string,
  viewer: Viewer | undefined,
  body: string,
): string {
  const nav = viewer
    ? `<nav aria-label="Main">${navFor(viewer)
        .map(
          (n) =>
            `<a href="${n.href}"${n.href === active || (n.href !== "/" && active.startsWith(`${n.href}/`)) ? ' aria-current="page"' : ""}>${esc(n.label)}</a>`,
        )
        .join("")}</nav>
      <form class="signout" method="post" action="/auth/logout">
        <input type="hidden" name="csrf" value="${esc(viewer.csrf)}">
        <span>${esc(viewer.name || viewer.upn)}</span>
        <button type="submit" class="btn">Sign out</button>
      </form>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="dark light">
<title>${esc(title)} · MCP Sankhya admin</title>
<link rel="stylesheet" href="/assets/admin.css">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header>
<a class="brand" href="/" aria-label="AYKO — MCP Sankhya admin"><picture><source media="(prefers-color-scheme: light)" srcset="/assets/ayko-wordmark-preto.svg"><img src="/assets/ayko-wordmark-branco.svg" alt="AYKO" width="118" height="30"></picture><span class="sig">MCP Sankhya <span class="tag">admin</span></span></a>${nav}</header>
<main id="main">
<h1>${esc(title)}</h1>
${body}
</main>
</body>
</html>`;
}

export function table(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  if (rows.length === 0) return '<p class="muted">Nothing to show.</p>';
  const head = headers.map((h) => `<th scope="col">${esc(h)}</th>`).join("");
  const body = rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("");
  return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

/** A cell that is already safe HTML built from `esc` (links, tags). Only used inside this module's callers. */
export class Html {
  constructor(readonly value: string) {}
}

/** Table whose cells may be `Html` (pre-escaped markup) or plain values (escaped here). */
export function richTable(
  headers: readonly string[],
  rows: readonly (readonly unknown[])[],
): string {
  if (rows.length === 0) return '<p class="muted">Nothing to show.</p>';
  const cell = (c: unknown): string => (c instanceof Html ? c.value : esc(c));
  const head = headers.map((h) => `<th scope="col">${esc(h)}</th>`).join("");
  const body = rows.map((r) => `<tr>${r.map((c) => `<td>${cell(c)}</td>`).join("")}</tr>`).join("");
  return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

export const FONT_FILES: Readonly<Record<string, { family: string; weight: string }>> = {
  "konnect-500.woff2": { family: "Konnect", weight: "500" },
  "konnect-600.woff2": { family: "Konnect", weight: "600" },
  "konnect-700.woff2": { family: "Konnect", weight: "700" },
  "konnect-800.woff2": { family: "Konnect", weight: "800" },
  "satoshi-variable.woff2": { family: "Satoshi", weight: "300 900" },
};

/** @font-face rules for the font files that are actually present (never a 404 on the page). */
export function fontFaces(present: readonly string[]): string {
  return present
    .filter((f) => f in FONT_FILES)
    .map((f) => {
      const { family, weight } = FONT_FILES[f] as { family: string; weight: string };
      return `@font-face { font-family: '${family}'; font-weight: ${weight}; font-style: normal; font-display: swap; src: url('/assets/fonts/${f}') format('woff2'); }`;
    })
    .join("\n");
}

/** Components on top of the AYKO tokens (TOKENS_CSS). Only tokens: no colour literals here. */
export const COMPONENTS_CSS = `
* { box-sizing: border-box; }
html { background: var(--color-bg-canvas); }
body { margin: 0; font: var(--font-body-weight) var(--font-body-size)/var(--font-body-line-height) var(--font-ui); color: var(--color-text-body); background: var(--color-bg-canvas); }
a { color: var(--color-text-link); }
a:hover { color: var(--color-text-link-hover); }
:focus-visible { outline: var(--focus-outline); outline-offset: var(--focus-offset); }
.skip { position: absolute; left: var(--space-2); top: -100px; background: var(--color-action-primary); color: var(--color-action-primary-fg); padding: var(--space-2) var(--space-4); border-radius: var(--radius-md); z-index: 10; }
.skip:focus { top: var(--space-2); }
header { display: flex; align-items: center; gap: var(--space-4); padding: var(--space-3) var(--space-6); min-height: var(--topbar-h); background: var(--color-bg-frame); border-bottom: 1px solid var(--color-border-default); flex-wrap: wrap; }
.brand { display: flex; align-items: center; color: var(--color-text-primary); text-decoration: none; }
.brand img { display: block; }
.sig { margin-left: var(--space-8); padding-left: var(--space-8); border-left: 1px solid var(--color-border-strong); font: 600 var(--font-body-sm-size)/1 var(--font-heading); letter-spacing: var(--tracking-heading); }
.tag { display: inline-block; font: var(--font-micro-weight) var(--font-micro-size)/var(--font-micro-line-height) var(--font-ui); letter-spacing: var(--tracking-label); text-transform: uppercase; padding: 0 var(--space-2); border: 1px solid var(--color-border-strong); border-radius: var(--radius-xs); color: var(--color-text-secondary); }
.tag.warn { color: var(--color-risk-high-fg); background: var(--color-risk-high-bg); border-color: var(--color-risk-high-fg); }
.tag.info { color: var(--color-risk-low-fg); background: var(--color-risk-low-bg); border-color: var(--color-risk-low-fg); }
nav { display: flex; gap: var(--space-1); margin-left: var(--space-4); }
nav a { color: var(--color-text-body); text-decoration: none; padding: var(--space-2) var(--space-3); border-radius: var(--radius-md); font: 600 var(--font-caption-size)/1 var(--font-heading); letter-spacing: var(--tracking-label); text-transform: uppercase; border-left: 3px solid transparent; }
nav a:hover { background: var(--color-bg-raised); }
nav a[aria-current="page"] { background: var(--color-bg-selected); color: var(--color-text-primary); border-left-color: var(--color-border-selected); }
.signout { margin-left: auto; display: flex; gap: var(--space-3); align-items: center; color: var(--color-text-secondary); font-size: var(--font-caption-size); }
main { max-width: var(--content-max); margin: 0 auto; padding: var(--space-8) var(--space-6); }
h1, h2, h3 { font-family: var(--font-heading); letter-spacing: var(--tracking-heading); color: var(--color-text-primary); margin: 0; }
h1 { font-size: var(--font-h1-size); line-height: var(--font-h1-line-height); font-weight: var(--font-h1-weight); margin-bottom: var(--space-6); }
h2 { font-size: var(--font-h2-size); line-height: var(--font-h2-line-height); font-weight: var(--font-h2-weight); margin: var(--space-8) 0 var(--space-3); }
h3 { font-size: var(--font-h3-size); line-height: var(--font-h3-line-height); font-weight: var(--font-h3-weight); margin: 0 0 var(--space-2); }
.scroll { overflow-x: auto; }
.scroll + form, .scroll + p { margin-top: var(--space-4); }
table { width: 100%; border-collapse: collapse; background: var(--color-bg-surface); border: 1px solid var(--color-border-default); border-radius: var(--radius-md); }
th, td { text-align: left; padding: var(--space-3) var(--space-4); border-bottom: 1px solid var(--color-border-subtle); vertical-align: top; }
th { color: var(--color-text-secondary); font: 600 var(--font-micro-size)/1.4 var(--font-heading); letter-spacing: var(--tracking-label); text-transform: uppercase; background: var(--color-bg-frame); }
td { font-size: var(--font-body-sm-size); }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: var(--space-4); margin-bottom: var(--space-6); }
.card { background: var(--color-bg-surface); border: 1px solid var(--color-border-default); border-radius: var(--radius-xl); padding: var(--space-4) var(--space-5); color: var(--color-text-secondary); }
.card b { display: block; font: var(--font-h1-weight) var(--font-h1-size)/1.1 var(--font-heading); color: var(--color-text-primary); }
.muted { color: var(--color-text-secondary); }
.btn, button { font: 600 var(--font-body-sm-size)/1 var(--font-ui); min-height: var(--control-h-sm); padding: var(--space-2) var(--space-4); border: 1px solid var(--color-border-control); border-radius: var(--radius-md); background: transparent; color: var(--color-text-primary); cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; }
.btn:hover, button:hover { background: var(--color-bg-raised); color: var(--color-text-primary); }
.btn.primary { background: var(--color-action-primary); border-color: var(--color-action-primary); color: var(--color-action-primary-fg); }
.btn.primary:hover { background: var(--color-action-primary-hover); }
.btn.primary:active { background: var(--color-action-primary-press); }
form.inline { display: flex; gap: var(--space-3); align-items: center; flex-wrap: wrap; margin: var(--space-3) 0; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.actions { display: flex; gap: var(--space-3); align-items: center; margin-top: var(--space-6); flex-wrap: wrap; }
.center { max-width: 26rem; margin: var(--space-16) auto; text-align: center; }
.notice { padding: var(--space-3) var(--space-4); border-radius: var(--radius-md); border: 1px solid var(--color-border-strong); background: var(--color-bg-surface); margin-bottom: var(--space-4); }
.btn.danger { border-color: var(--color-danger-border); color: var(--color-danger-fg); }
.notice.error { border-color: var(--color-danger-border); background: var(--color-danger-bg); color: var(--color-danger-fg); }
.notice.ok { border-color: var(--color-status-success); background: var(--color-status-success-bg); color: var(--color-status-success); }
.field label, .limit label { display: block; font: 600 var(--font-caption-size)/1.4 var(--font-heading); letter-spacing: var(--tracking-label); text-transform: uppercase; color: var(--color-text-secondary); margin-bottom: var(--space-1); }
input[type="text"], input[type="number"], textarea, select { font: inherit; width: 100%; min-height: var(--control-h); padding: var(--space-2) var(--space-3); color: var(--color-text-primary); background: var(--color-bg-raised); border: 1px solid var(--color-border-control); border-radius: var(--radius-md); }
input[readonly] { color: var(--color-text-secondary); }
select { width: auto; min-width: 8.5rem; min-height: var(--control-h-sm); }
input[type="number"] { width: 8rem; }
.field { margin-bottom: var(--space-4); max-width: 40rem; }
fieldset.tool { border: 1px solid var(--color-border-default); border-radius: var(--radius-xl); background: var(--color-bg-surface); padding: var(--space-4) var(--space-5); margin: 0 0 var(--space-4); }
fieldset.tool legend { font: 600 var(--font-body-size)/1.3 var(--font-mono); color: var(--color-text-primary); padding: 0 var(--space-2); }
.cols { display: grid; grid-template-columns: repeat(auto-fill, minmax(24rem, 1fr)); gap: var(--space-4) var(--space-8); margin: var(--space-3) 0; }
.col { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: var(--space-1) var(--space-3); min-height: var(--control-h-sm); }
.col .name { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; min-width: 0; }
.col label { margin: 0; cursor: pointer; }
code + .tag, .tag + .tag { margin-left: var(--space-2); }
.col input[type="checkbox"] { width: 1.1rem; height: 1.1rem; accent-color: var(--color-action-primary); }
.col code, code { font: var(--font-mono-weight) var(--font-mono-size)/var(--font-mono-line-height) var(--font-mono); color: var(--color-text-primary); }
.secret { display: block; padding: var(--space-4); background: var(--color-bg-raised); border: 1px solid var(--color-border-selected); border-radius: var(--radius-md); word-break: break-all; user-select: all; font-size: var(--font-body-size); }
.col .doc { grid-column: 2 / 4; font-size: var(--font-caption-size); color: var(--color-text-secondary); }
.limit { display: flex; align-items: center; gap: var(--space-3); border-top: 1px solid var(--color-border-subtle); padding-top: var(--space-3); }
.limit label { margin: 0; }
@media (max-width: 640px) { main { padding: var(--space-5) var(--space-4); } header { padding: var(--space-3) var(--space-4); } .sig { margin-left: var(--space-4); padding-left: var(--space-4); } }
`;
