import { type Grants, MASK_KINDS, type MaskKind } from "../../policy/grants.js";
import { SENSITIVE } from "../../policy/sensitivity.js";
import { FIELD_DOCS } from "../../resources/glossary.js";
import { TOOLS } from "../../tools/catalog.js";
import type { ProfileToolInput, ProfileView } from "../service.js";
import { Html, esc } from "./html.js";

export { SENSITIVE };

export const MAX_PROFILE_FORM_BYTES = 32 * 1024;

export class FormError extends Error {}

/** Turns the posted form into the exact input AdminService.saveProfile validates again. */
export function parseProfileForm(form: URLSearchParams): {
  mode: "new" | "edit";
  name: string;
  description: string;
  tools: ProfileToolInput[];
} {
  const mode = form.get("mode") === "edit" ? "edit" : "new";
  const name = (form.get("name") ?? "").trim();
  const description = (form.get("description") ?? "").trim();
  if (description.length > 300) throw new FormError("Description is limited to 300 characters.");

  const fieldsByTool = new Map<string, string[]>();
  for (const value of form.getAll("f")) {
    const i = value.indexOf("|");
    if (i < 1) throw new FormError("Malformed field selection.");
    const tool = value.slice(0, i);
    const column = value.slice(i + 1);
    fieldsByTool.set(tool, [...(fieldsByTool.get(tool) ?? []), column]);
  }

  const tools: ProfileToolInput[] = [];
  for (const [tool, fields] of fieldsByTool) {
    const masks: Record<string, MaskKind> = {};
    for (const [key, value] of form.entries()) {
      if (!key.startsWith(`mask.${tool}|`) || value === "") continue;
      const field = key.slice(`mask.${tool}|`.length);
      // A mask on a field the profile does not grant is a form artefact, not a decision: drop it.
      if (!fields.includes(field.split(".")[0] ?? field)) continue;
      masks[field] = value as MaskKind;
    }
    const raw = (form.get(`max.${tool}`) ?? "").trim();
    let maxRecords: number | undefined;
    if (raw !== "") {
      if (!/^\d{1,3}$/.test(raw)) throw new FormError(`Record limit for ${tool} must be a number.`);
      maxRecords = Number(raw);
    }
    tools.push({ tool, fields, masks, ...(maxRecords !== undefined ? { maxRecords } : {}) });
  }
  return { mode, name, description, tools };
}

const tagFor = (kind: "personal" | "financial" | undefined): string =>
  kind === undefined
    ? ""
    : `<span class="tag warn">${kind === "personal" ? "personal data" : "financial"}</span>`;

const maskSelect = (name: string, label: string, current: MaskKind | undefined): string =>
  `<select name="${esc(name)}" aria-label="Mask for ${esc(label)}">
<option value="">no mask</option>${MASK_KINDS.map(
    (k) => `<option value="${k}"${current === k ? " selected" : ""}>${k}</option>`,
  ).join("")}</select>`;

export interface FormState {
  mode: "new" | "edit";
  name: string;
  description: string;
  tools: readonly ProfileToolInput[];
}

/** Editor. Only the columns a tool declares are offered: the page cannot widen the code. */
export function profileForm(
  csrf: string,
  state: FormState,
  error?: string,
  extra: { pending?: boolean; assigned?: boolean } = {},
): string {
  const granted = new Map(state.tools.map((t) => [t.tool, t]));
  const sections = TOOLS.map((tool) => {
    const g = granted.get(tool.name);
    const docs = FIELD_DOCS[tool.name] ?? {};
    const sensitive = SENSITIVE[tool.name] ?? {};
    const rows = tool.columns.map((column) => {
      const on = g?.fields.includes(column) ?? false;
      const id = `${tool.name}-${column}`;
      return `<div class="col">
<input type="checkbox" id="${esc(id)}" name="f" value="${esc(`${tool.name}|${column}`)}"${on ? " checked" : ""}>
<span class="name"><label for="${esc(id)}"><code>${esc(column)}</code></label>${tagFor(sensitive[column])}</span>
${maskSelect(`mask.${tool.name}|${column}`, column, g?.masks?.[column])}
<span class="doc">${esc(docs[column] ?? "")}</span>
</div>`;
    });
    // Masks on child collections (contacts.email): one row per child column the tool declares.
    const children = Object.entries(tool.children).flatMap(([root, cols]) =>
      cols.map((col) => {
        const key = `${root}.${col}`;
        const disabled = !(g?.fields.includes(root) ?? false);
        return `<div class="col"><span></span><span class="name"><code>${esc(key)}</code><span class="tag info">child column</span>${tagFor(sensitive[root])}</span>
${maskSelect(`mask.${tool.name}|${key}`, key, g?.masks?.[key])}
<span class="doc">${esc(disabled ? `Applies when ${root} is granted.` : "")}</span></div>`;
      }),
    );
    return `<fieldset class="tool"><legend>${esc(tool.name)}</legend>
<div class="cols">${rows.join("\n")}${children.join("\n")}</div>
<div class="limit"><label for="max-${esc(tool.name)}">Max records</label>
<input type="number" id="max-${esc(tool.name)}" name="max.${esc(tool.name)}" min="1" max="${esc(Math.min(100, tool.maxRecords))}" value="${esc(g?.maxRecords ?? "")}">
<span class="muted">empty = the tool's own limit (${esc(tool.maxRecords)})</span></div>
</fieldset>`;
  });
  const editing = state.mode === "edit";
  return `${error ? `<div class="notice error" role="alert">${esc(error)}</div>` : ""}
<form class="editor" method="post" action="/profiles">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<input type="hidden" name="mode" value="${state.mode}">
<div class="field"><label for="name">Name</label>
<input type="text" id="name" name="name" value="${esc(state.name)}" maxlength="63" pattern="[a-z0-9][a-z0-9\\-]{1,62}" required${editing ? " readonly" : ""} autocomplete="off">
<p class="muted">Lowercase letters, digits and dashes.${editing ? " A profile cannot be renamed." : ""}</p></div>
<div class="field"><label for="description">Description</label>
<input type="text" id="description" name="description" value="${esc(state.description)}" maxlength="300" autocomplete="off"></div>
<p class="muted">A tool is granted when at least one of its fields is ticked. A user who holds several profiles gets the union of fields, the smallest record limit and the strictest mask.</p>
${sections.join("\n")}
<p class="muted">Changes that grant personal or financial data, weaken a mask or raise a record limit are held until a second administrator approves them.</p>
<div class="actions"><button type="submit" class="btn primary"${extra.pending ? " disabled" : ""}>${editing ? "Save profile" : "Create profile"}</button>
<a class="btn" href="/profiles">Cancel</a>${editing ? ` <a class="btn" href="/profiles/${esc(encodeURIComponent(state.name))}/history">History</a>` : ""}</div>
</form>${
    editing
      ? extra.assigned
        ? '<p class="muted">This profile is assigned: remove its assignments before deleting it.</p>'
        : `<form method="post" action="/profiles/${esc(encodeURIComponent(state.name))}/delete" class="inline">
<input type="hidden" name="csrf" value="${esc(csrf)}"><button type="submit" class="btn danger">Delete profile</button></form>`
      : ""
  }`;
}

/** Read-only summary of what a user effectively receives: the preview of the editor's result. */
export function accessTable(grants: Grants): string {
  if (grants.size === 0) {
    return '<p class="notice">No tools: this user has no profile, or its profiles grant nothing. Access is denied by default.</p>';
  }
  const rows = TOOLS.filter((t) => grants.has(t.name)).map((t) => {
    const g = grants.get(t.name);
    if (!g) return "";
    const sensitive = SENSITIVE[t.name] ?? {};
    const fields = t.columns
      .filter((c) => g.fields.has(c))
      .map((c) => {
        const mask = g.masks[c];
        return `<code>${esc(c)}</code>${mask ? ` <span class="tag info">${esc(mask)}</span>` : ""}${tagFor(sensitive[c])}`;
      })
      .join("<br>");
    const children = Object.entries(g.masks)
      .filter(([k]) => k.includes("."))
      .map(([k, m]) => `<code>${esc(k)}</code> <span class="tag info">${esc(m)}</span>`)
      .join("<br>");
    const limit = Math.min(g.maxRecords ?? t.maxRecords, t.maxRecords);
    return `<tr><td><code>${esc(t.name)}</code></td><td>${fields}${children ? `<br>${children}` : ""}</td><td>${esc(limit)}</td></tr>`;
  });
  return `<div class="scroll"><table><thead><tr><th scope="col">Tool</th><th scope="col">Fields</th><th scope="col">Max records</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
}

export const link = (href: string, label: string): Html =>
  new Html(`<a href="${esc(href)}">${esc(label)}</a>`);

export const emptyProfile = (): FormState => ({
  mode: "new",
  name: "",
  description: "",
  tools: [],
});

export const toFormState = (p: ProfileView): FormState => ({ mode: "edit", ...p });
