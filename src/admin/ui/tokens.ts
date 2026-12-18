import { DEFAULT_TOKEN_DAYS, MAX_TOKEN_DAYS } from "../../auth/tokens.js";
import { MAX_ACTIVE_TOKENS } from "../service.js";
import { Html, esc, richTable } from "./html.js";

export const MAX_TOKEN_FORM_BYTES = 2048;

export interface TokenRow {
  id: string;
  label: string;
  prefix: string;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  last_used_at: Date | string | null;
  created_at: Date | string;
}

const iso = (v: Date | string | null): string =>
  v === null ? "never" : `${new Date(v).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export function tokenStatus(row: TokenRow, now = Date.now()): "active" | "revoked" | "expired" {
  if (row.revoked_at !== null) return "revoked";
  return new Date(row.expires_at).getTime() <= now ? "expired" : "active";
}

const tag = (status: string): Html =>
  new Html(`<span class="tag${status === "active" ? " info" : ""}">${esc(status)}</span>`);

/** Token table. `revokeAction` builds the POST target of each row's revoke button. */
export function tokenTable(
  csrf: string,
  rows: readonly TokenRow[],
  revokeAction: (tokenId: string) => string,
  now = Date.now(),
): string {
  return richTable(
    ["Label", "Prefix", "Expires", "Last used", "Status", ""],
    rows.map((r) => {
      const status = tokenStatus(r, now);
      return [
        r.label,
        new Html(`<code>${esc(r.prefix)}…</code>`),
        iso(r.expires_at),
        iso(r.last_used_at),
        tag(status),
        status === "active"
          ? new Html(
              `<form method="post" action="${esc(revokeAction(r.id))}"><input type="hidden" name="csrf" value="${esc(csrf)}"><button type="submit" class="btn">Revoke</button></form>`,
            )
          : "",
      ];
    }),
  );
}

export function createTokenForm(csrf: string, active: number, label = "", error?: string): string {
  const full = active >= MAX_ACTIVE_TOKENS;
  return `${error ? `<div class="notice error" role="alert">${esc(error)}</div>` : ""}
<form class="editor" method="post" action="/tokens">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<div class="field"><label for="label">Label</label>
<input type="text" id="label" name="label" value="${esc(label)}" maxlength="80" required autocomplete="off">
<p class="muted">What the token is for, e.g. "second brain" or "laptop".</p></div>
<div class="field"><label for="days">Valid for (days)</label>
<input type="number" id="days" name="days" min="1" max="${esc(MAX_TOKEN_DAYS)}" value="${esc(DEFAULT_TOKEN_DAYS)}" required>
<p class="muted">At most ${esc(MAX_TOKEN_DAYS)} days. You have ${esc(active)} of ${esc(MAX_ACTIVE_TOKENS)} active tokens.</p></div>
<div class="actions"><button type="submit" class="btn primary"${full ? " disabled" : ""}>Create token</button></div>
</form>`;
}

/** Shown once, in the response to the POST that created it. It is not stored and has no URL. */
export function revealedToken(token: string, label: string, expiresAt: string): string {
  return `<div class="notice ok" role="status">Token created. Copy it now: it is shown only once and cannot be recovered.</div>
<p class="muted">${esc(label)} · expires ${esc(iso(expiresAt))}</p>
<p><code class="secret" id="token">${esc(token)}</code></p>
<p class="muted">Send it as <code>Authorization: Bearer &lt;token&gt;</code> to the MCP endpoint. It carries only the access your profiles give you, and it stops working when you revoke it, it expires or your account is disabled.</p>
<p class="actions"><a class="btn primary" href="/tokens">Back to my tokens</a></p>`;
}
