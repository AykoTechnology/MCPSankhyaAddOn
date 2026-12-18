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
}

const NAV: readonly { href: string; label: string }[] = [
  { href: "/", label: "Overview" },
  { href: "/users", label: "Users" },
  { href: "/profiles", label: "Profiles" },
];

export function layout(
  title: string,
  active: string,
  viewer: Viewer | undefined,
  body: string,
): string {
  const nav = viewer
    ? `<nav aria-label="Main">${NAV.map(
        (n) =>
          `<a href="${n.href}"${n.href === active ? ' aria-current="page"' : ""}>${esc(n.label)}</a>`,
      ).join("")}</nav>
      <form class="signout" method="post" action="/auth/logout">
        <input type="hidden" name="csrf" value="${esc(viewer.csrf)}">
        <span>${esc(viewer.name || viewer.upn)}</span>
        <button type="submit">Sign out</button>
      </form>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)} · MCP Sankhya admin</title>
<link rel="stylesheet" href="/assets/admin.css">
</head>
<body>
<header><strong>MCP Sankhya</strong> <span class="tag">admin</span>${nav}</header>
<main>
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
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export const CSS = `
:root { color-scheme: light dark; --fg: #1b1f24; --bg: #fff; --mut: #5b6570; --line: #d0d7de; --acc: #0b5fff; }
@media (prefers-color-scheme: dark) { :root { --fg: #e6edf3; --bg: #0d1117; --mut: #8b949e; --line: #30363d; --acc: #4c8dff; } }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); }
header { display: flex; align-items: center; gap: 1rem; padding: .75rem 1.25rem; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
.tag { font-size: .75rem; padding: .1rem .45rem; border: 1px solid var(--line); border-radius: 999px; color: var(--mut); }
nav { display: flex; gap: .25rem; margin-left: 1rem; }
nav a { color: var(--fg); text-decoration: none; padding: .25rem .6rem; border-radius: 6px; }
nav a[aria-current="page"] { background: var(--line); font-weight: 600; }
.signout { margin-left: auto; display: flex; gap: .6rem; align-items: center; color: var(--mut); }
main { max-width: 64rem; margin: 0 auto; padding: 1.25rem; }
h1 { font-size: 1.4rem; margin: .25rem 0 1rem; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: .45rem .6rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--mut); font-weight: 600; font-size: .85rem; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: .75rem; margin-bottom: 1.25rem; }
.card { border: 1px solid var(--line); border-radius: 8px; padding: .75rem 1rem; }
.card b { display: block; font-size: 1.6rem; }
.muted { color: var(--mut); }
button, .btn { font: inherit; padding: .35rem .8rem; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: var(--fg); cursor: pointer; text-decoration: none; display: inline-block; }
.btn.primary { background: var(--acc); border-color: var(--acc); color: #fff; }
.center { max-width: 26rem; margin: 5rem auto; text-align: center; }
`;
