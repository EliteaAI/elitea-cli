import { createHash } from "node:crypto";
import { stringify } from "yaml";
import { stableJson } from "./authoring.js";
import { usageError } from "./errors.js";

/**
 * Pure helpers of `schedules …` and `webhooks …` (story #7978): row kinds, the create and edit
 * bodies, the update diff, the platform's refusal bodies and the table cells. No I/O.
 *
 * One table holds both: a schedule runs on a cron (an agent, a pipeline or a toolkit index), a
 * webhook is the same row with `trigger_kind: webhook`. A file is what `get -o json|yaml` prints:
 * the platform's object plus `cli: {kind, url}`.
 */

type Doc = Record<string, unknown>;

const isObject = (v: unknown): v is Doc => Boolean(v) && typeof v === "object" && !Array.isArray(v);

export type ScheduleKind = "schedule" | "webhook";

export const RUN_STATUSES = ["running", "success", "failed", "skipped", "blocked", "waiting_for_approval"] as const;
export const RUN_TRIGGERS = ["cron", "manual", "test", "webhook"] as const;
export const WEBHOOK_TYPES = ["github", "gitlab", "custom"] as const;
/** Run states that end a `--wait`. */
export const FINAL_STATUSES = new Set(["success", "failed", "skipped", "blocked"]);
/** The door's body cap and the sample run's (models/pd/schedule_run.py MAX_PAYLOAD_BYTES). */
export const MAX_PAYLOAD_BYTES = 512 * 1024;

export interface ScheduleVariable {
  name: string;
  value: string;
}

/** A row of the list, and (with more fields) the detail answer. */
export interface ScheduleRow {
  id: number;
  name: string;
  description?: string | null;
  entity_type: string;
  application_id?: number | null;
  toolkit_id?: number | null;
  index_name?: string | null;
  entity_name?: string | null;
  version_id?: number | null;
  version_name?: string | null;
  run_mode?: string | null;
  prompt?: string | null;
  variables?: ScheduleVariable[];
  cron?: string | null;
  timezone?: string | null;
  expires_at?: string | null;
  enabled: boolean;
  disabled_reason?: string | null;
  owner?: { id: number; name?: string | null };
  created_by?: number;
  next_run?: string | null;
  last_run?: string | null;
  last_run_status?: string | null;
  last_run_reason?: string | null;
  approval_rule?: string;
  trigger_kind?: string;
  webhook_type?: string | null;
  gitlab_auth_method?: string | null;
  webhook_url?: string | null;
  previous_secret_until?: string | null;
  last_delivery_at?: string | null;
  last_delivery_outcome?: string | null;
  running_runs?: number | null;
  run_cap?: number | null;
  allowed_actions?: string[];
  [key: string]: unknown;
}

export interface ScheduleRun {
  id: number;
  trigger: string;
  status: string;
  reason?: string | null;
  conversation_id?: number | null;
  requested_by?: number | null;
  started_at?: string | null;
  finished_at?: string | null;
  duration_ms?: number | null;
  version_id?: number | null;
  version_label?: string | null;
  tokens?: number | null;
  cost_usd?: number | null;
  [key: string]: unknown;
}

export interface RunEvent {
  at?: string | null;
  kind?: string;
  text?: string;
  level?: string;
}

export interface RunDetail extends ScheduleRun {
  principal_label?: string | null;
  decider_id?: number | null;
  approval_rule?: string | null;
  approval_expires_at?: string | null;
  summary?: { duration_ms?: number | null; tokens?: number | null; cost_usd?: number | null };
  events?: RunEvent[];
}

export const kindOf = (row: Pick<ScheduleRow, "trigger_kind">): ScheduleKind => (row.trigger_kind === "webhook" ? "webhook" : "schedule");
export const groupOf = (kind: ScheduleKind) => (kind === "webhook" ? "webhooks" : "schedules");
export const label = (kind: ScheduleKind) => (kind === "webhook" ? "Webhook" : "Schedule");

/** The other group's hint (AC: names resolve only among their own kind). */
export function otherKindHint(row: ScheduleRow): string {
  const actual = kindOf(row);
  return `'${row.name}' is a ${actual}; use elitea-cli ${groupOf(actual)} …`;
}

/** The UI page of one schedule or webhook. */
export const scheduleUrl = (baseUrl: string, projectId: number, id: number) => `${baseUrl}/app/${projectId}/settings/schedules/${id}`;

/** A webhook's full delivery URL: the environment's base URL + the platform's path. */
export function webhookUrl(baseUrl: string, row: Pick<ScheduleRow, "webhook_url">): string | undefined {
  return row.webhook_url ? `${baseUrl}${row.webhook_url}` : undefined;
}

// ---------------------------------------------------------------------------------------------
// table cells
// ---------------------------------------------------------------------------------------------

/** "2026-12-12 02:00" in UTC from an ISO time; "" for none. The platform answers UTC ISO strings. */
export function shortTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso.replace(/\+00:00Z$/, "Z"));
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 16).replace("T", " ");
}

/** "2026-12-12 02:00 Europe/Berlin": a UTC time shown in the schedule's own zone. */
export function zonedTime(iso: string | null | undefined, timezone: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso.replace(/\+00:00Z$/, "Z"));
  if (Number.isNaN(d.getTime()) || !timezone) return shortTime(iso);
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")} ${timezone}`;
  } catch {
    return shortTime(iso);
  }
}

/** agent:<name>/<version>, pipeline:<name>/<version> or index:<toolkit>/<index> (AC-1). */
export function targetLabel(row: ScheduleRow): string {
  if (row.entity_type === "toolkit_index") return `index:${row.entity_name ?? row.toolkit_id ?? "?"}/${row.index_name ?? "?"}`;
  const name = row.entity_name ?? row.application_id ?? "?";
  const version = row.version_name ?? (row.version_id ? String(row.version_id) : "(deleted version)");
  return `${row.entity_type}:${name}/${version}`;
}

/** on, paused, or off (<disabled_reason>) (AC-1). */
export function stateLabel(row: Pick<ScheduleRow, "enabled" | "disabled_reason">): string {
  if (row.enabled) return "on";
  return row.disabled_reason ? `off (${row.disabled_reason})` : "paused";
}

export function lastDelivery(row: ScheduleRow): string {
  if (!row.last_delivery_at) return "";
  return `${shortTime(row.last_delivery_at)} ${row.last_delivery_outcome ?? ""}`.trim();
}

export function runningLabel(row: ScheduleRow): string {
  if (row.running_runs === undefined && row.run_cap === undefined) return "";
  return `${row.running_runs ?? 0}/${row.run_cap ?? "?"}`;
}

export const ownerLabel = (row: ScheduleRow) => row.owner?.name ?? (row.owner ? String(row.owner.id) : "");

/** True when the caller is a schedules admin: only they get `change_owner` (utils/schedule_access.py). */
export const seesAllOwners = (rows: ScheduleRow[]) => rows.some((r) => r.allowed_actions?.includes("change_owner"));

export function durationLabel(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const costLabel = (usd: number | null | undefined) => (usd === null || usd === undefined ? "" : `$${usd.toFixed(usd < 0.01 && usd > 0 ? 4 : 2)}`);

// ---------------------------------------------------------------------------------------------
// files: create bodies
// ---------------------------------------------------------------------------------------------

/** Set by the server (or by `get -o json`): ignored in an update file (AC-11). */
export const SERVER_FIELDS = [
  "id",
  "uuid",
  "owner",
  "created_by",
  "updated_by",
  "created_at",
  "updated_at",
  "next_run",
  "last_run",
  "last_run_status",
  "last_run_reason",
  "last_conversation_id",
  "last_delivery_at",
  "last_delivery_outcome",
  "running_runs",
  "run_cap",
  "webhook_url",
  "previous_secret_until",
  "disabled_reason",
  "allowed_actions",
  "secret",
  "cli",
  "entity_name",
  "version_name",
  "approval_confirmed_by",
  "approval_confirmed_at",
  "run_without_asking_allowed",
  "needs_reconfirm",
  "signed",
  "recommended",
  "warnings",
  "governance_notice",
  "risk_ack",
] as const;

/** Fields an edit (PUT) may change (models/pd/entity_schedule.py ScheduleEdit). */
export const EDIT_FIELDS = ["name", "description", "version_id", "run_mode", "prompt", "variables", "cron", "timezone", "expires_at", "approval_rule"] as const;

/** Fields that name what runs or how: changing them needs a new schedule (AC-12). */
const FIXED_FIELDS = ["entity_type", "application_id", "toolkit_id", "index_name", "trigger_kind", "webhook_type", "gitlab_auth_method"] as const;

/** Names given in place of ids: resolved by the command before the body is sent (AC-7). */
export interface FileNames {
  agent?: string;
  pipeline?: string;
  toolkit?: string;
  version?: string;
}

/** The names a file gives in place of ids; checked, removed from `doc`. */
export function takeNames(doc: Doc, source: string): FileNames {
  const names: FileNames = {};
  for (const key of ["agent", "pipeline", "toolkit", "version"] as const) {
    if (doc[key] === undefined) continue;
    const v = doc[key];
    if (typeof v !== "string" && typeof v !== "number") throw usageError(`${source}: ${key} must be a name or an id`);
    names[key] = String(v);
    delete doc[key];
  }
  if (names.agent !== undefined && names.pipeline !== undefined) throw usageError(`${source}: give agent or pipeline, not both`);
  if ((names.agent !== undefined || names.pipeline !== undefined) && names.toolkit !== undefined) {
    throw usageError(`${source}: a schedule runs an agent, a pipeline or a toolkit index, not two of them`);
  }
  return names;
}

/**
 * `expires_at` of a file as the date the platform takes: a plain `YYYY-MM-DD`, or the stored time a
 * `get -o yaml` file carries (YAML may read it as a Date), read as a day in the schedule's zone —
 * the same rule as `expiresDate`, so a round trip shows no change.
 */
function fileDate(v: unknown, source: string, timezone?: unknown): unknown {
  if (v === null || v === undefined) return v;
  const zone = typeof timezone === "string" ? timezone : undefined;
  if (v instanceof Date) return expiresDate(v.toISOString(), zone);
  if (typeof v !== "string") throw usageError(`${source}: expires_at must be a date, YYYY-MM-DD`);
  return expiresDate(v, zone);
}

/**
 * The create body of a file (AC-7, AC-9): the platform's own create body, with the server fields
 * of a `get -o yaml` file left out. `type` is accepted for `webhook_type`. `kind` sets
 * `trigger_kind`; a file of the other kind exits 2 before anything is sent (AC-8).
 */
export function createBody(input: Doc, kind: ScheduleKind, source: string): Doc {
  const doc = structuredClone(input);
  if (doc.type !== undefined) {
    if (doc.webhook_type !== undefined && doc.webhook_type !== doc.type) throw usageError(`${source}: give type or webhook_type, not both`);
    doc.webhook_type = doc.type;
    delete doc.type;
  }
  if (doc.index !== undefined) {
    if (doc.index_name !== undefined && doc.index_name !== doc.index) throw usageError(`${source}: give index or index_name, not both`);
    doc.index_name = doc.index;
    delete doc.index;
  }
  const trigger = doc.trigger_kind ?? (doc.webhook_type !== undefined ? "webhook" : undefined);
  if (kind === "schedule" && trigger === "webhook") throw usageError("Use elitea-cli webhooks create for a webhook");
  if (kind === "webhook" && trigger === "cron") throw usageError("Use elitea-cli schedules create for a schedule");
  for (const key of SERVER_FIELDS) delete doc[key];
  // A get file of a cron row has these as null; the platform refuses webhook fields on a cron row.
  for (const key of ["webhook_type", "gitlab_auth_method", "toolkit_id", "index_name", "application_id", "version_id", "run_mode", "prompt", "description", "expires_at"]) {
    if (doc[key] === null) delete doc[key];
  }
  if (kind === "webhook") {
    for (const key of ["cron", "timezone", "expires_at"]) if (doc[key] === null) delete doc[key];
    doc.trigger_kind = "webhook";
    if (doc.webhook_type !== undefined && !WEBHOOK_TYPES.includes(doc.webhook_type as never)) {
      throw usageError(`${source}: type must be one of ${WEBHOOK_TYPES.join(", ")}`);
    }
  } else {
    doc.trigger_kind = "cron";
  }
  if ("expires_at" in doc) doc.expires_at = fileDate(doc.expires_at, source, doc.timezone);
  if ("enabled" in doc && typeof doc.enabled !== "boolean") throw usageError(`${source}: enabled must be true or false`);
  if (doc.variables !== undefined) doc.variables = fileVariables(doc.variables, source);
  return doc;
}

/** `variables` of a file: a list of {name, value} (values as text, as the platform stores them). */
export function fileVariables(v: unknown, source: string): ScheduleVariable[] {
  if (v === null) return [];
  if (isObject(v)) return Object.entries(v).map(([name, value]) => ({ name, value: String(value ?? "") }));
  if (!Array.isArray(v)) throw usageError(`${source}: variables must be a list of {name, value}`);
  return v.map((item, i) => {
    if (!isObject(item) || typeof item.name !== "string" || !item.name) throw usageError(`${source}: variables[${i}] needs a name`);
    return { name: item.name, value: item.value === undefined || item.value === null ? "" : String(item.value) };
  });
}

/** The entity kind a create body names, after the names are resolved. */
export function entityKindOf(body: Doc, names: FileNames): string | undefined {
  if (names.toolkit !== undefined) return "toolkit_index";
  if (names.pipeline !== undefined) return "pipeline";
  if (names.agent !== undefined) return "agent";
  return typeof body.entity_type === "string" ? body.entity_type : undefined;
}

// ---------------------------------------------------------------------------------------------
// files: update (AC-11, AC-12)
// ---------------------------------------------------------------------------------------------

/** The editable view of a row: the fields an edit may change, in a fixed order. */
export function editableView(row: Doc): Doc {
  const view: Doc = {};
  for (const key of EDIT_FIELDS) {
    if (!(key in row)) continue;
    view[key] = key === "expires_at" ? expiresDate(row.expires_at as string | null, row.timezone as string | null) : row[key];
  }
  return view;
}

/**
 * The stop date as the user sees and writes it: the day in the schedule's zone. The server stores
 * 23:59:59 of that day in the zone, as UTC (utils/schedule_timing.py end_of_day), so in UTC it can
 * fall on the next day west of Greenwich.
 */
export function expiresDate(iso: string | null | undefined, timezone: string | null | undefined): string | null {
  if (!iso) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  return zonedTime(iso, timezone).slice(0, 10) || iso.slice(0, 10);
}

const sortedVariables = (v: unknown) =>
  (Array.isArray(v) ? (v as ScheduleVariable[]) : []).map((x) => ({ name: x.name, value: String(x.value ?? "") })).sort((a, b) => a.name.localeCompare(b.name));

function same(key: string, a: unknown, b: unknown): boolean {
  if (key === "variables") return stableJson(sortedVariables(a)) === stableJson(sortedVariables(b));
  const norm = (v: unknown) => (v === undefined || v === "" ? null : v);
  return stableJson(norm(a)) === stableJson(norm(b));
}

export interface UpdatePlan {
  /** Fields to send, only the changed ones. */
  changes: Doc;
  /** The view of the row before and after (for --dry-run). */
  before: Doc;
  after: Doc;
}

/**
 * What a `get -o yaml` file changes (AC-11): server fields are ignored, variables compare by name,
 * fields left out keep their value. `enabled` and the fields that name the target exit 2 (AC-12).
 */
export function updatePlan(row: ScheduleRow, input: Doc, source: string, newVersionId?: number): UpdatePlan {
  const doc = structuredClone(input);
  const kind = kindOf(row);
  if (doc.type !== undefined && doc.webhook_type === undefined) doc.webhook_type = doc.type;
  delete doc.type;
  if ("enabled" in doc && doc.enabled !== row.enabled) {
    throw usageError(`Use elitea-cli ${groupOf(kind)} pause or resume to switch a ${kind} on or off`);
  }
  delete doc.enabled;
  for (const key of FIXED_FIELDS) {
    if (!(key in doc)) continue;
    const now = (row as Doc)[key] ?? (key === "trigger_kind" ? "cron" : null);
    if (!same(key, now, doc[key])) throw usageError(`${key} cannot be changed; create a new ${kind}`);
    delete doc[key];
  }
  if (isObject(doc.owner) && row.owner && doc.owner.id !== undefined && doc.owner.id !== row.owner.id) {
    throw usageError(`owner cannot be changed; create a new ${kind}`);
  }
  for (const key of SERVER_FIELDS) delete doc[key];
  if (newVersionId !== undefined) doc.version_id = newVersionId;
  if ("variables" in doc) doc.variables = fileVariables(doc.variables, source);
  if ("expires_at" in doc) doc.expires_at = fileDate(doc.expires_at, source, doc.timezone ?? row.timezone);
  const unknown = Object.keys(doc).filter((k) => !(EDIT_FIELDS as readonly string[]).includes(k));
  if (unknown.length) throw usageError(`${source}: unknown field${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")} (fields an update can change: ${EDIT_FIELDS.join(", ")})`);
  if (kind === "webhook") {
    for (const key of ["cron", "timezone", "expires_at"]) {
      if (key in doc && doc[key] !== null) throw usageError(`${source}: a webhook has no ${key}`);
      delete doc[key];
    }
  }
  const before = editableView(row);
  const changes: Doc = {};
  for (const [key, value] of Object.entries(doc)) {
    if (!same(key, before[key], value)) changes[key] = value;
  }
  if (kind === "webhook") for (const key of ["cron", "timezone", "expires_at"]) delete before[key];
  return { changes, before, after: { ...before, ...changes } };
}

/** YAML for the editor and the dry-run diff, with variables sorted by name. */
export function viewYaml(view: Doc): string {
  const shown = { ...view };
  if (Array.isArray(shown.variables)) shown.variables = sortedVariables(shown.variables);
  return stringify(shown, { lineWidth: 0 });
}

/** What `edit` opens: the row's own fields (as `get -o yaml`), the editable ones first. */
export function editorText(row: ScheduleRow, kind: ScheduleKind): string {
  const view = editableView(row as Doc);
  if (kind === "webhook") for (const key of ["cron", "timezone", "expires_at"]) delete view[key];
  const head = [
    `# ${label(kind)} '${row.name}' (${row.id}): change the fields below and save; close without saving to cancel.`,
    `# Switch it on or off with elitea-cli ${groupOf(kind)} pause|resume, not here.`,
  ];
  return `${head.join("\n")}\n${viewYaml(view)}`;
}

/**
 * A sha256 of what an update compares (AC-13): the editable fields and `enabled`. `get -o json|yaml`
 * writes it as `cli.read_sha256`; a row whose sha differs was saved by someone since.
 */
export function rowMark(row: ScheduleRow): string {
  const view = { ...editableView(row as Doc), enabled: row.enabled, variables: sortedVariables(row.variables) };
  return createHash("sha256").update(stableJson(view)).digest("hex");
}

// ---------------------------------------------------------------------------------------------
// the platform's refusals
// ---------------------------------------------------------------------------------------------

/** A Schedules refusal body: `{code, error, field?, …extra}` (utils/schedule_service.py refusal). */
export interface Refusal {
  status: number;
  code?: string;
  error?: string;
  field?: string;
  body: Doc;
}

export function parseRefusal(status: number, raw: string): Refusal {
  let body: Doc = {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isObject(parsed)) body = parsed;
  } catch {
    // Not JSON: the generic error path reports it.
  }
  return {
    status,
    code: typeof body.code === "string" ? body.code : undefined,
    error: typeof body.error === "string" ? body.error : undefined,
    field: typeof body.field === "string" ? body.field : undefined,
    body,
  };
}

/** The platform's text: "<field>: <message>" when a field is named, else the message (AC intro). */
export function refusalText(r: Refusal): string | undefined {
  if (!r.error) return undefined;
  return r.field && r.field !== "body" ? `${r.field}: ${r.error}` : r.error;
}

export interface Finding {
  code?: string;
  message?: string;
  toolkit?: string | null;
  tool?: string | null;
}

/** "github: create_pull_request — <message>" lines of a risk review's sensitive tools. */
export function findingLines(findings: unknown): string[] {
  if (!Array.isArray(findings)) return [];
  return findings.filter(isObject).map((f: Finding) => {
    const where = [f.toolkit, f.tool].filter(Boolean).join(": ");
    return where ? `  ${where}${f.message ? ` — ${f.message}` : ""}` : `  ${f.message ?? f.code ?? "?"}`;
  });
}

/** The Connections check rows that are not OK: "<toolkit>: <status>" (AC-10). */
export function connectionLines(rows: unknown): string[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter(isObject)
    .filter((r) => r.status !== "ok")
    .map((r) => {
      const name = (r.toolkit as string | null) ?? (r.credential_title as string | undefined) ?? "toolkit";
      return `${name}: ${String(r.status ?? "?")}${r.reason ? ` (${String(r.reason)})` : ""}`;
    });
}

export const CONNECTIONS_HINT = "Sign in on these toolkits in EliteA, then run the command again";

// ---------------------------------------------------------------------------------------------
// show
// ---------------------------------------------------------------------------------------------

/** `schedules get` / `webhooks get` in text (AC-4). No secret is ever shown. */
export function formatDetails(row: ScheduleRow, baseUrl: string): string[] {
  const kind = kindOf(row);
  const lines = [`${label(kind)}: ${row.name} (${row.id})`];
  if (row.description) lines.push(`Description: ${row.description}`);
  lines.push(`Target: ${targetLabel(row)}`);
  if (row.owner) lines.push(`Owner: ${ownerLabel(row)}`);
  lines.push(`State: ${stateLabel(row)}`);
  lines.push(`Approval: ${row.approval_rule === "run_without_asking" ? "run without asking" : "pause and ask"}`);
  if (row.entity_type !== "toolkit_index") {
    if (row.entity_type === "pipeline") lines.push(`Run mode: ${row.run_mode ?? "entry_point"}`);
    if (row.prompt) lines.push(`Prompt: ${row.prompt.replace(/\n/g, "\n  ")}`);
  }
  if (row.variables?.length) {
    lines.push("Variables:");
    for (const v of sortedVariables(row.variables)) lines.push(`  ${v.name} = ${v.value}`);
  }
  if (kind === "schedule") {
    lines.push(`Cron: ${row.cron ?? ""}`);
    lines.push(`Timezone: ${row.timezone ?? ""}`);
    lines.push(`Stop date: ${expiresDate(row.expires_at, row.timezone) ?? "none"}`);
    lines.push(`Next run: ${zonedTime(row.next_run, row.timezone) || "—"}`);
  } else {
    lines.push(`Type: ${row.webhook_type ?? ""}`);
    const url = webhookUrl(baseUrl, row);
    if (url) lines.push(`URL: ${url}`);
    if (row.webhook_type === "gitlab") lines.push(`GitLab auth method: ${row.gitlab_auth_method ?? ""}`);
    lines.push(`Last delivery: ${lastDelivery(row) || "none"}`);
    if (row.run_cap !== undefined && row.run_cap !== null) lines.push(`Running: ${runningLabel(row)}`);
    if (row.previous_secret_until && new Date(row.previous_secret_until).getTime() > Date.now()) {
      lines.push(`Previous secret works until ${shortTime(row.previous_secret_until)} UTC`);
    }
  }
  if (row.last_run) lines.push(`Last run: ${shortTime(row.last_run)} UTC ${row.last_run_status ?? ""}`.trimEnd());
  return lines;
}

/** `history <name> <run>` (AC-23). */
export function formatRun(run: RunDetail, chatUrl?: string): string[] {
  const lines = [`Run ${run.id}: ${run.status}`];
  if (run.reason) lines.push(`Reason: ${run.reason}`);
  lines.push(`Trigger: ${run.trigger}`);
  if (run.version_label ?? run.version_id) lines.push(`Version: ${run.version_label ?? run.version_id}`);
  if (run.requested_by !== null && run.requested_by !== undefined) lines.push(`Requested by: user ${run.requested_by}`);
  if (run.principal_label) lines.push(`Runs as: ${run.principal_label}`);
  if (run.started_at) lines.push(`Started: ${shortTime(run.started_at)} UTC`);
  if (run.finished_at) lines.push(`Ended: ${shortTime(run.finished_at)} UTC`);
  if (run.approval_rule) lines.push(`Approval: ${run.approval_rule === "run_without_asking" ? "run without asking" : "pause and ask"}`);
  if (run.approval_expires_at) lines.push(`Approval expires: ${shortTime(run.approval_expires_at)} UTC`);
  const s = run.summary;
  if (s) {
    const parts = [s.duration_ms !== undefined && s.duration_ms !== null ? `duration ${durationLabel(s.duration_ms)}` : "", s.tokens ? `${s.tokens} tokens` : "", costLabel(s.cost_usd)].filter(Boolean);
    if (parts.length) lines.push(`Summary: ${parts.join(", ")}`);
  }
  if (run.events?.length) {
    lines.push("Events:");
    for (const e of run.events) lines.push(`  ${shortTime(e.at)}  ${e.kind ?? ""}${e.level && e.level !== "info" ? ` (${e.level})` : ""}  ${(e.text ?? "").replace(/\s+/g, " ")}`.trimEnd());
  }
  if (chatUrl) lines.push(`Chat: ${chatUrl}`);
  return lines;
}
