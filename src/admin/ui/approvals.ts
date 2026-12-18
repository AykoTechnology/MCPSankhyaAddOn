import { diffProfiles, snapshotOf, type ProfileSnapshot } from "../../policy/profile.js";
import type { ChangeRequest, ProfileView } from "../service.js";
import { Html, esc, richTable } from "./html.js";

export const MAX_DECISION_FORM_BYTES = 2048;
export const MAX_NOTE_CHARS = 300;

const when = (v: Date | string | null): string =>
  v === null ? "" : (v instanceof Date ? v.toISOString() : v).slice(0, 16).replace("T", " ");

const lines = (items: readonly string[]): string =>
  items.length === 0
    ? '<p class="muted">No difference.</p>'
    : `<ul>${items.map((l) => `<li><code>${esc(l)}</code></li>`).join("")}</ul>`;

const link = (href: string, label: string): Html =>
  new Html(`<a href="${esc(href)}">${esc(label)}</a>`);

export function approvalList(requests: readonly ChangeRequest[]): string {
  return richTable(
    ["Profile", "Requested by", "At", "Why it was held", "Status"],
    requests.map((r) => [
      link(`/approvals/${r.id}`, r.profileName),
      r.requestedBy,
      when(r.requestedAt),
      r.reasons.join("; "),
      r.status,
    ]),
  );
}

/** What the request would change, against the profile as it is now. */
export function approvalDetail(
  csrf: string,
  request: ChangeRequest,
  current: ProfileView | undefined,
  viewerSubject: string,
  stale: boolean,
): string {
  const before: ProfileSnapshot | undefined = current
    ? snapshotOf(current.description, current.tools)
    : undefined;
  const after = snapshotOf(request.description, request.tools);
  const own = request.requestedSubject === viewerSubject;
  const pending = request.status === "pending";
  const form = (verb: "approve" | "reject", label: string, cls: string): string =>
    `<form method="post" action="/approvals/${esc(request.id)}/${verb}" class="inline">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<label class="visually-hidden" for="note-${verb}">Note</label>
<input type="text" id="note-${verb}" name="note" maxlength="${MAX_NOTE_CHARS}" placeholder="Note (optional)" autocomplete="off">
<button type="submit" class="btn ${cls}">${esc(label)}</button></form>`;
  const actions = !pending
    ? `<p class="muted">Decided ${esc(request.status)}${request.decidedBy ? ` by ${esc(request.decidedBy)}` : ""} on ${esc(when(request.decidedAt))}.${request.note ? ` Note: ${esc(request.note)}` : ""}</p>`
    : own
      ? `<p class="notice">You requested this change, so another administrator must approve it. You can withdraw it.</p>${form("reject", "Withdraw request", "")}`
      : stale
        ? `<p class="notice error" role="alert">The profile changed after this request was written. It can no longer be approved: reject it and ask for a new one.</p>${form("reject", "Reject", "danger")}`
        : `${form("approve", "Approve and apply", "primary")}${form("reject", "Reject", "danger")}`;
  return `<dl>
<dt>Profile</dt><dd><code>${esc(request.profileName)}</code></dd>
<dt>Requested by</dt><dd>${esc(request.requestedBy)} · ${esc(when(request.requestedAt))}</dd>
<dt>Why it was held</dt><dd>${lines(request.reasons)}</dd>
</dl>
<h2>Change</h2>
${lines(diffProfiles(before, after))}
${actions}`;
}

export function historyPage(
  name: string,
  rows: readonly {
    id: number;
    at: Date | string;
    actor: string;
    action: string;
    before: ProfileSnapshot | undefined;
    after: ProfileSnapshot | undefined;
    via: string | undefined;
    requestedBy: string | undefined;
  }[],
): string {
  if (rows.length === 0) return '<p class="muted">No recorded changes.</p>';
  return `<p class="muted">Newest first. Entries made before history was recorded show no detail.</p>${rows
    .map(
      (r) => `<section class="hist"><h2>${esc(when(r.at))} · ${esc(r.action)}</h2>
<p class="muted">by ${esc(r.requestedBy ?? r.actor)}${r.via ? ` · approved by ${esc(r.via)}` : ""}</p>
${r.after !== undefined || r.before !== undefined ? lines(diffProfiles(r.before, r.after)) : '<p class="muted">No detail.</p>'}
</section>`,
    )
    .join(
      "",
    )}<p class="actions"><a class="btn" href="/profiles/${esc(encodeURIComponent(name))}">Back to the profile</a></p>`;
}

export const ACTION_FILTER = /^[a-z][a-z._]{0,39}$/;

export function opsPage(
  summary: {
    usersByStatus: Record<string, number>;
    tokensExpiringSoon: number;
    tokensNeverUsed: number;
    lastSyncAt: Date | string | null;
    pendingApprovals: number;
    loginDenied24h: number;
    topActions: readonly { action: string; n: number }[];
  },
  audit: readonly {
    id: number;
    at: Date | string;
    actor: string;
    action: string;
    target: string;
    detail: unknown;
  }[],
  filter: string | undefined,
  nextBefore: number | undefined,
): string {
  const card = (label: string, value: unknown): string =>
    `<div class="card"><b>${esc(value)}</b>${esc(label)}</div>`;
  const detail = (d: unknown): string => {
    const text = JSON.stringify(d ?? {});
    return text.length > 160 ? `${text.slice(0, 160)}…` : text;
  };
  const q = (extra: Record<string, string>): string =>
    `/ops?${new URLSearchParams({ ...(filter ? { action: filter } : {}), ...extra }).toString()}`;
  return `<p class="muted">Read-only. Usage of the MCP data plane (calls, latency, errors, circuit breaker) is in the OpenTelemetry metrics and the audit stream, not in this database.</p>
<div class="cards">${card("Active users", summary.usersByStatus["active"] ?? 0)}${card("Disabled users", summary.usersByStatus["disabled"] ?? 0)}${card("Tokens expiring in 7 days", summary.tokensExpiringSoon)}${card("Tokens never used", summary.tokensNeverUsed)}${card("Pending approvals", summary.pendingApprovals)}${card("Denied sign-ins, 24 h", summary.loginDenied24h)}</div>
<p class="muted">Last directory sync: ${esc(summary.lastSyncAt ? when(summary.lastSyncAt) : "never")}</p>
<h2>Most frequent actions, 7 days</h2>
${richTable(
  ["Action", "Count"],
  summary.topActions.map((t) => [link(q({ action: t.action }), t.action), t.n]),
)}
<h2>Audit${filter ? ` · ${esc(filter)}` : ""}</h2>
<form method="get" action="/ops" class="inline"><label class="visually-hidden" for="action">Action</label>
<input type="text" id="action" name="action" maxlength="40" value="${esc(filter ?? "")}" placeholder="e.g. profile.save" autocomplete="off">
<button type="submit" class="btn">Filter</button>${filter ? ' <a class="btn" href="/ops">Clear</a>' : ""}</form>
${richTable(
  ["When", "Actor", "Action", "Target", "Detail"],
  audit.map((a) => [when(a.at), a.actor, a.action, a.target, detail(a.detail)]),
)}
${nextBefore !== undefined ? `<p class="actions"><a class="btn" href="${esc(q({ before: String(nextBefore) }))}">Older</a></p>` : ""}`;
}
