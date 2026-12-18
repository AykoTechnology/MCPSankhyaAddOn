import { Html, esc, richTable } from "./html.js";

export const MAX_ASSIGN_FORM_BYTES = 2048;

const csrfField = (csrf: string): string =>
  `<input type="hidden" name="csrf" value="${esc(csrf)}">`;

/** "Assign a profile": only profiles that exist and are not already assigned are offered. */
export function assignForm(csrf: string, action: string, available: readonly string[]): string {
  if (available.length === 0) {
    return '<p class="muted">Every existing profile is already assigned here (or no profile exists yet).</p>';
  }
  return `<form method="post" action="${esc(action)}" class="inline">
${csrfField(csrf)}
<label for="assign-profile" class="visually-hidden">Profile</label>
<select id="assign-profile" name="profile" required>${available
    .map((p) => `<option value="${esc(p)}">${esc(p)}</option>`)
    .join("")}</select>
<button type="submit" class="btn primary">Assign profile</button>
</form>`;
}

/** Table of assigned profiles with a remove button on the rows that can be removed here. */
export function assignedTable(
  csrf: string,
  rows: readonly { name: string; note: string; removeAction?: string }[],
  profileLink: (name: string) => Html,
): string {
  return richTable(
    ["Profile", "Assigned", ""],
    rows.map((r) => [
      profileLink(r.name),
      r.note,
      r.removeAction
        ? new Html(
            `<form method="post" action="${esc(r.removeAction)}">${csrfField(csrf)}<input type="hidden" name="profile" value="${esc(r.name)}"><button type="submit" class="btn">Remove</button></form>`,
          )
        : "",
    ]),
  );
}

/** Enable/disable. An account the directory sync disabled is restored in Entra, not here. */
export function statusForm(
  csrf: string,
  action: string,
  user: { status: string; disabledReason: string | null },
): string {
  if (user.status === "disabled" && user.disabledReason === "entra") {
    return '<p class="notice">Disabled by the directory sync (the account left the Entra groups or was disabled there). Restore it in Entra; the next sync enables it again.</p>';
  }
  const disabling = user.status === "active";
  return `<form method="post" action="${esc(action)}">${csrfField(csrf)}
<input type="hidden" name="status" value="${disabling ? "disabled" : "active"}">
<button type="submit" class="btn${disabling ? "" : " primary"}">${disabling ? "Disable this user" : "Enable this user"}</button>
<span class="muted">${disabling ? "They can no longer use any token, and keep their profiles if re-enabled." : "Their profiles and unrevoked tokens work again."}</span>
</form>`;
}

export const NOTICES: Readonly<Record<string, string>> = {
  assigned: "Profile assigned.",
  unassigned: "Profile removed.",
  status: "User updated.",
  revoked: "Token revoked.",
  held: "Held for approval: a second administrator must approve this change before it applies.",
  approved: "Change approved and applied.",
  rejected: "Change rejected.",
  withdrawn: "Request withdrawn.",
  deleted: "Profile deleted.",
};
