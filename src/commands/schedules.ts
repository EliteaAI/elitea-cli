import { constants } from "node:fs";
import { access, open, readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { confirm, input, search } from "@inquirer/prompts";
import { conversationUrl } from "../agentChat.js";
import { parseDocument, unifiedDiff } from "../authoring.js";
import { loadConfig } from "../config.js";
import { ctx } from "../context.js";
import type { EliteaClient, EliteaUser, Toolkit } from "../elitea.js";
import { createTempFile, editFile, removeTempFile } from "../editor.js";
import { CliError, EXIT, needsTerminal, notFoundError, usageError } from "../errors.js";
import { readStdin } from "../interaction.js";
import { type Column, type OutputFormat, parseFormat, printData, printQuiet, render } from "../output.js";
import { findAgents, resolveIn, resolveVersion } from "../resolve.js";
import { ScheduleRefusal, SchedulesApi, type TestRunTarget } from "../schedulesApi.js";
import {
  CONNECTIONS_HINT,
  FINAL_STATUSES,
  MAX_PAYLOAD_BYTES,
  RUN_STATUSES,
  RUN_TRIGGERS,
  type RunDetail,
  type ScheduleKind,
  type ScheduleRow,
  type ScheduleRun,
  WEBHOOK_TYPES,
  connectionLines,
  costLabel,
  createBody,
  durationLabel,
  editorText,
  entityKindOf,
  findingLines,
  formatDetails,
  formatRun,
  groupOf,
  kindOf,
  label,
  lastDelivery,
  otherKindHint,
  ownerLabel,
  rowMark,
  runningLabel,
  scheduleUrl,
  seesAllOwners,
  shortTime,
  stateLabel,
  takeNames,
  targetLabel,
  updatePlan,
  viewYaml,
  webhookUrl,
  zonedTime,
} from "../schedulesCore.js";
import { isInteractive } from "../session.js";
import { findToolkits, toolkitName } from "../toolkitsCore.js";
import { projectSession, withSpinner } from "./common.js";
import { parseTimeout } from "./run.js";

/**
 * `elitea-cli schedules …` and `elitea-cli webhooks …` (story #7978). One table holds both kinds;
 * each group sees only its own rows (`trigger_kind`), and a name of the other kind exits 5 with a
 * hint to the other group.
 */

type Doc = Record<string, unknown>;

export interface ScheduleOptions {
  project?: string;
  output?: string;
  json?: boolean;
  yes?: boolean;
  file?: string;
  dryRun?: boolean;
  // list
  agent?: string;
  pipeline?: string;
  toolkit?: string;
  index?: string;
  search?: string;
  paused?: boolean;
  on?: boolean;
  lastStatus?: string;
  type?: string;
  limit?: string;
  // history
  status?: string;
  trigger?: string;
  // run / test
  wait?: boolean;
  timeout?: string;
  // consent
  confirmName?: string;
  // secrets
  secretFile?: string;
  now?: boolean;
  signingSecret?: string;
  signingSecretFile?: string;
  // test-run
  list?: boolean;
  show?: string;
  decide?: string;
}

/** Poll every this many ms while `--wait` (no socket needed). */
export const POLL_MS = 3000;
const HISTORY_DEFAULT = 20;
const HISTORY_MAX = 1000;

const SECRET_NOTE = "Save this secret now; EliteA does not show it again";

// ---------------------------------------------------------------------------------------------
// session and names
// ---------------------------------------------------------------------------------------------

class Session {
  readonly api: SchedulesApi;
  private user?: Promise<EliteaUser>;

  constructor(
    readonly client: EliteaClient,
    readonly projectId: number,
    readonly baseUrl: string,
    readonly kind: ScheduleKind,
  ) {
    this.api = new SchedulesApi(client, projectId);
  }

  me(): Promise<EliteaUser> {
    this.user ??= this.client.getUser();
    return this.user;
  }

  get trigger(): "cron" | "webhook" {
    return this.kind === "webhook" ? "webhook" : "cron";
  }

  get group(): string {
    return groupOf(this.kind);
  }
}

async function session(kind: ScheduleKind, opts: ScheduleOptions): Promise<Session> {
  const { client, projectId, baseUrl } = await projectSession(opts.project);
  return new Session(client, projectId, baseUrl, kind);
}

async function pickRow(rows: ScheduleRow[], kind: ScheduleKind): Promise<ScheduleRow> {
  return search<ScheduleRow>({
    message: label(kind),
    pageSize: 12,
    source: (term) => {
      const t = (term ?? "").toLowerCase();
      return rows
        .filter((r) => !t || r.name.toLowerCase().includes(t) || String(r.id) === t)
        .map((r) => ({ name: `${r.name}  (${r.id})`, value: r, description: targetLabel(r) }));
    },
  });
}

/**
 * One row by id, exact name, name in any case, or a unique part (README "Naming"), among the
 * caller's visible rows of this kind. No match or several → exit 5; a row of the other kind →
 * exit 5 with the other group (AC intro). No name in a terminal → the picker.
 */
async function resolveRow(s: Session, query: string | undefined, usage: string): Promise<ScheduleRow> {
  const rows = await s.api.listAll({ trigger_kind: s.trigger });
  if (query === undefined) {
    if (rows.length === 0) throw notFoundError(`No ${s.group} found in project ${s.projectId}`);
    if (!isInteractive()) throw needsTerminal(`The ${s.kind} picker`, `name the ${s.kind}: ${usage}`);
    return pickRow(rows, s.kind);
  }
  const hits = findAgents(rows, query);
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1) {
    throw notFoundError(`${label(s.kind)} "${query}" matches several: ${hits.map((r) => `${r.name} (${r.id})`).join(", ")} — use the id`);
  }
  // The other kind: one more list, only when the name matched nothing here.
  const other = findAgents(await s.api.listAll({ trigger_kind: s.trigger === "cron" ? "webhook" : "cron" }), query);
  if (other.length === 1) throw notFoundError(otherKindHint(other[0]!));
  throw notFoundError(`${label(s.kind)} "${query}" not found — run \`elitea-cli ${s.group} list\``);
}

/** List-only fields the detail answer leaves out; kept from the list row for the target label. */
const LIST_ONLY = ["entity_name", "version_name", "running_runs", "run_cap", "last_run_reason", "last_conversation_id"] as const;

/** The row in full. The detail has no `entity_name` or `version_name`: they come from the list row. */
async function loadRow(s: Session, query: string | undefined, usage: string): Promise<ScheduleRow> {
  const found = await resolveRow(s, query, usage);
  const row = await s.api.read(found.id);
  for (const key of LIST_ONLY) if (row[key] === undefined && found[key] !== undefined) (row as Doc)[key] = found[key];
  return row;
}

/** An agent or pipeline by name for `--agent`/`--pipeline` and `agent:` in a file. */
async function resolveApp(s: Session, query: string, kind: "agent" | "pipeline") {
  const apps = await s.client.listAgents(s.projectId, { type: "all" });
  return resolveIn(apps, query, kind);
}

async function resolveToolkit(s: Session, query: string): Promise<Toolkit> {
  const [plain, mcp] = await Promise.all([s.client.listToolkits(s.projectId), s.client.listToolkits(s.projectId, { mcp: true })]);
  const seen = new Set<number>();
  const rows = [...plain, ...mcp].filter((t) => !seen.has(t.id) && Boolean(seen.add(t.id)));
  const hits = findToolkits(rows, query);
  if (hits.length === 1) return hits[0]!;
  if (hits.length === 0) throw notFoundError(`Toolkit "${query}" not found in project ${s.projectId} — run \`elitea-cli toolkits list\``);
  throw notFoundError(`Toolkit "${query}" matches several: ${hits.map((t) => `${toolkitName(t)} (${t.id})`).join(", ")} — use the id`);
}

// ---------------------------------------------------------------------------------------------
// files
// ---------------------------------------------------------------------------------------------

async function readSource(path: string, option = "-f -"): Promise<string> {
  try {
    return path === "-" ? await readStdin(option) : await readFile(path, "utf8");
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw usageError(`Cannot read ${path}: ${(err as Error).message}`);
  }
}

const sourceName = (path: string) => (path === "-" ? "stdin" : path);

/**
 * A create body with `agent:`, `pipeline:`, `version:` and `toolkit:` resolved to ids (AC-7).
 * `version` defaults to the default version.
 */
async function resolvedCreateBody(s: Session, doc: Doc, source: string): Promise<Doc> {
  const body = createBody(doc, s.kind, source);
  const names = takeNames(body, source);
  const entity = entityKindOf(body, names);
  if (entity !== undefined) body.entity_type = entity;
  const appName = names.agent ?? names.pipeline;
  if (appName !== undefined) {
    const app = await resolveApp(s, appName, names.pipeline !== undefined ? "pipeline" : "agent");
    const details = await s.client.getAgent(s.projectId, app.id);
    body.application_id = app.id;
    body.version_id = resolveVersion(details, names.version).id;
    if (app.agent_type === "pipeline") body.entity_type = "pipeline";
    else if (names.pipeline === undefined) body.entity_type = "agent";
  } else if (names.version !== undefined) {
    if (typeof body.application_id !== "number") throw usageError(`${source}: version needs agent, pipeline or application_id`);
    body.version_id = resolveVersion(await s.client.getAgent(s.projectId, body.application_id), names.version).id;
  }
  if (names.toolkit !== undefined) body.toolkit_id = (await resolveToolkit(s, names.toolkit)).id;
  if (body.entity_type === undefined) throw usageError(`${source}: name what runs: agent, pipeline or toolkit (with index_name)`);
  return body;
}

// ---------------------------------------------------------------------------------------------
// consent (AC-10a…AC-10f) and the Connections check (AC-10)
// ---------------------------------------------------------------------------------------------

/**
 * The `confirmed_name` for "Run without asking": `--confirm-name`, else a typed name in a terminal
 * (AC-10d). Outside a terminal without the flag: exit 2, nothing sent (AC-10e).
 */
async function confirmedName(opts: ScheduleOptions, name: string): Promise<string> {
  if (opts.confirmName !== undefined) return opts.confirmName;
  if (!isInteractive()) throw usageError("Pass --confirm-name <name> to confirm Run without asking");
  return input({ message: "Type the schedule name to confirm Run without asking:" });
}

/**
 * A save with the platform's consent loop (AC-10a…AC-10f): a 409 `risk_confirmation_required`
 * (or `risk_changed`) lists the sensitive tools and asks; yes → the save again with `risk_ack`.
 * --yes consents without asking, the tools are still listed. No terminal, no --yes → exit 2.
 * "Run without asking" sends the name the user typed (or `--confirm-name`) as `confirmed_name`.
 * A Connections refusal adds one line per toolkit that is not OK (AC-10).
 */
async function withConsent<T>(
  s: Session,
  opts: ScheduleOptions,
  name: string,
  rule: unknown,
  save: (ack?: { fingerprint: string; confirmed_name: string }) => Promise<T>,
  newRule = true,
): Promise<T> {
  const withoutAsking = rule === "run_without_asking";
  let confirmed: string | undefined;
  // Outside a terminal the flag is needed before anything is sent (AC-10e) — when the save sets
  // the rule. An edit that keeps a confirmed rule keeps its consent (R9.1); the platform asks
  // again only when the tools changed, and then the flag is needed (below).
  if (withoutAsking && newRule && opts.confirmName === undefined && !isInteractive()) throw usageError("Pass --confirm-name <name> to confirm Run without asking");
  let ack: { fingerprint: string; confirmed_name: string } | undefined;
  for (let round = 0; ; round++) {
    try {
      return await save(ack);
    } catch (err) {
      if (!(err instanceof ScheduleRefusal)) throw err;
      const code = err.code;
      if (code === "connections_not_ready") throw err.withLines(...connectionLines(err.refusal.body.rows), CONNECTIONS_HINT);
      if (code === "schedule_blocked") throw err.withLines(...findingLines(err.refusal.body.blocking));
      if ((code !== "risk_confirmation_required" && code !== "risk_changed") || round > 1) throw err;
      const fingerprint = err.refusal.body.fingerprint;
      if (typeof fingerprint !== "string") throw err;
      const tools = findingLines(err.refusal.body.sensitive);
      console.error(`Sensitive tools${code === "risk_changed" ? " (changed since the last review)" : ""}:`);
      for (const line of tools) console.error(line);
      if (!(opts.yes || ctx.yes)) {
        if (!isInteractive()) throw usageError(`This ${s.kind} uses sensitive tools; pass --yes to confirm`);
        const ok = await confirm({ message: `This ${s.kind} can use sensitive tools without you watching. Save it?`, default: false });
        if (!ok) throw new CliError("Not saved", EXIT.conflict);
      }
      if (withoutAsking) confirmed ??= await confirmedName(opts, name);
      ack = { fingerprint, confirmed_name: confirmed ?? "" };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// list / get
// ---------------------------------------------------------------------------------------------

function parseLimit(raw: string | undefined, fallback: number, max: number, flag = "--limit"): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw usageError(`${flag} must be a whole number from 1 to ${max}, got "${raw}"`);
  return n;
}

function checkChoice(value: string | undefined, allowed: readonly string[], what: string): void {
  if (value !== undefined && !allowed.includes(value)) throw usageError(`Unknown ${what} '${value}'. Use one of: ${allowed.join(", ")}`);
}

const scheduleColumns = (owners: boolean): Column<ScheduleRow>[] => [
  { header: "ID", value: (r) => r.id },
  { header: "NAME", value: (r) => r.name },
  ...(owners ? [{ header: "OWNER", value: ownerLabel }] : []),
  { header: "TARGET", value: targetLabel },
  { header: "CRON", value: (r) => r.cron },
  { header: "TIMEZONE", value: (r) => r.timezone },
  { header: "NEXT RUN", value: (r) => zonedTime(r.next_run, r.timezone).replace(` ${r.timezone}`, "") },
  { header: "LAST RUN", value: (r) => (r.last_run ? `${zonedTime(r.last_run, r.timezone).replace(` ${r.timezone}`, "")} ${r.last_run_status ?? ""}`.trim() : "") },
  { header: "STATE", value: stateLabel },
];

const webhookColumns = (owners: boolean, baseUrl: string): Column<ScheduleRow>[] => [
  { header: "ID", value: (r) => r.id },
  { header: "NAME", value: (r) => r.name },
  ...(owners ? [{ header: "OWNER", value: ownerLabel }] : []),
  { header: "TARGET", value: targetLabel },
  { header: "TYPE", value: (r) => r.webhook_type },
  { header: "LAST DELIVERY", value: lastDelivery },
  { header: "RUNNING", value: runningLabel },
  { header: "STATE", value: stateLabel },
  { header: "URL", value: (r) => webhookUrl(baseUrl, r) },
];

/** `schedules list` / `webhooks list` (AC-1…AC-3, AC-6a, AC-6b): all pages, filters on the server. */
export async function listCommand(kind: ScheduleKind, opts: ScheduleOptions): Promise<void> {
  const format = parseFormat(opts, true);
  checkChoice(opts.lastStatus, RUN_STATUSES, "status");
  if (kind === "webhook") checkChoice(opts.type, WEBHOOK_TYPES, "type");
  if (opts.paused && opts.on) throw usageError("Give --paused or --on, not both");
  if (opts.agent && opts.pipeline) throw usageError("Give --agent or --pipeline, not both");
  const limit = opts.limit === undefined ? Infinity : parseLimit(opts.limit, 0, 100_000);
  const s = await session(kind, opts);
  const filters: Parameters<SchedulesApi["listAll"]>[0] = { trigger_kind: s.trigger };
  if (opts.agent ?? opts.pipeline) {
    const app = await resolveApp(s, (opts.agent ?? opts.pipeline)!, opts.pipeline ? "pipeline" : "agent");
    filters.entity_type = app.agent_type === "pipeline" ? "pipeline" : "agent";
    filters.entity_id = app.id;
  }
  if (opts.search) filters.search = opts.search;
  if (opts.paused) filters.enabled = false;
  if (opts.on) filters.enabled = true;
  if (opts.lastStatus) filters.status = opts.lastStatus;
  if (kind === "webhook" && opts.type) filters.webhook_type = opts.type;
  const rows = await s.api.listAll(filters, limit);
  const owners = seesAllOwners(rows);
  render(rows, kind === "webhook" ? webhookColumns(owners, s.baseUrl) : scheduleColumns(owners), format, s.group);
}

/** `get -o json|yaml`: the platform's object plus `cli: {kind, url}` (AC-5); the input of `update -f`. */
function getView(s: Session, row: ScheduleRow): Doc {
  return {
    ...row,
    cli: {
      kind: kindOf(row),
      url: scheduleUrl(s.baseUrl, s.projectId, row.id),
      ...(row.webhook_url ? { webhook_url: webhookUrl(s.baseUrl, row) } : {}),
      read_sha256: rowMark(row),
    },
  };
}

/** `schedules get` / `webhooks get` (AC-4, AC-5). */
export async function getCommand(kind: ScheduleKind, query: string | undefined, opts: ScheduleOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const s = await session(kind, opts);
  const row = await loadRow(s, query, `elitea-cli ${s.group} get <name>`);
  if (format !== "text") {
    printData(format, getView(s, row));
    return;
  }
  for (const line of formatDetails(row, s.baseUrl)) console.log(line);
}

// ---------------------------------------------------------------------------------------------
// webhook secrets (AC-9, AC-27…AC-29)
// ---------------------------------------------------------------------------------------------

/**
 * Checks before anything is sent (AC-9): the file must not exist, and its folder must exist and be
 * writable. Returns the absolute path.
 */
export async function checkSecretFile(path: string): Promise<string> {
  const full = resolve(path);
  const fail = (reason: string) => usageError(`Cannot write the secret to ${path}: ${reason}`);
  try {
    await stat(full);
    throw fail("the file exists");
  } catch (err) {
    if (err instanceof CliError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw fail((err as Error).message);
  }
  try {
    const dir = await stat(dirname(full));
    if (!dir.isDirectory()) throw fail("the folder is not a folder");
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw fail("the folder does not exist");
  }
  try {
    await access(dirname(full), constants.W_OK);
  } catch {
    throw fail("the folder is not writable");
  }
  return full;
}

/** A new file only the user can read: O_EXCL, mode 0600 (Technical notes). */
async function writeSecretFile(path: string, secret: string): Promise<void> {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await handle.writeFile(`${secret}\n`);
  } finally {
    await handle.close();
  }
}

/**
 * Prints the result of a change that may carry a new secret (AC-9, AC-27); the secret is never
 * lost and never logged. The --secret-file is written first; when that fails after the change,
 * the secret is printed instead and the exit code is 1. Then, by output mode:
 * - json/yaml: one document, with `secret` unless the file took it;
 * - -q: the id, then the secret on its own line unless the file took it;
 * - text: `lines`, then the secret on its own line with the note on stderr.
 */
async function reportWithSecret(opts: {
  secret: string | undefined;
  secretFile: string | undefined;
  format: OutputFormat;
  id: number;
  doc: Doc;
  lines: string[];
}): Promise<number> {
  const { secret, secretFile, format } = opts;
  if (secret) ctx.secretValues.push(secret);
  let inFile = false;
  let code: number = EXIT.ok;
  if (secret && secretFile !== undefined) {
    try {
      await writeSecretFile(secretFile, secret);
      inFile = true;
    } catch (err) {
      console.error(`Could not write ${secretFile}; the secret is printed instead (${(err as Error).message})`);
      code = EXIT.general;
    }
  }
  const printed = secret && !inFile ? secret : undefined;
  if (ctx.quiet) {
    printQuiet(opts.id);
    if (printed) process.stdout.write(`${printed}\n`);
  } else if (format !== "text") {
    printData(format, printed ? { ...opts.doc, secret: printed } : opts.doc);
  } else {
    for (const line of opts.lines) console.log(line);
    if (printed) process.stdout.write(`${printed}\n`);
  }
  if (inFile) console.error(`Wrote the secret to ${secretFile} (mode 0600)`);
  else if (printed && code === EXIT.ok && format === "text") console.error(SECRET_NOTE);
  return code;
}

// ---------------------------------------------------------------------------------------------
// create (AC-7…AC-10f)
// ---------------------------------------------------------------------------------------------

/** `schedules create -f` / `webhooks create -f`; returns the exit code (a secret write may fail after the save). */
export async function createCommand(kind: ScheduleKind, opts: ScheduleOptions): Promise<number> {
  const format = parseFormat(opts, true);
  if (opts.file === undefined) throw usageError(`Give the ${kind} as a JSON or YAML file: elitea-cli ${groupOf(kind)} create -f <file>`);
  const source = sourceName(opts.file);
  const doc = parseDocument(await readSource(opts.file), source);
  const secretFile = kind === "webhook" && opts.secretFile !== undefined ? await checkSecretFile(opts.secretFile) : undefined;
  const s = await session(kind, opts);
  const body = await resolvedCreateBody(s, doc, source);
  const name = typeof body.name === "string" ? body.name : "";
  const created = await withConsent(s, opts, name, body.approval_rule, (ack) => s.api.create(ack ? { ...body, risk_ack: ack } : body));
  const { secret, ...row } = created;
  if (secret) ctx.secretValues.push(secret);
  const lines =
    kind === "schedule"
      ? [`Created schedule '${row.name}' (${row.id})${row.next_run ? `, next run ${zonedTime(row.next_run, row.timezone)}` : row.enabled ? "" : ", paused"}`]
      : [`Created webhook '${row.name}' (${row.id})`, ...[webhookUrl(s.baseUrl, row as ScheduleRow)].filter((u): u is string => Boolean(u))];
  // AC-9: -o json includes secret and url, unless --secret-file took the secret.
  return reportWithSecret({ secret, secretFile, format, id: row.id, doc: getView(s, row as ScheduleRow), lines });
}

// ---------------------------------------------------------------------------------------------
// update / edit (AC-11…AC-15)
// ---------------------------------------------------------------------------------------------

/**
 * Re-read before saving (AC-13): changed since the file was read → ask; no or no terminal → exit 6,
 * nothing sent; --yes overwrites. Deleted meanwhile → exit 5, nothing created (AC-13a).
 */
async function ensureUnchanged(s: Session, row: ScheduleRow, mark: string): Promise<ScheduleRow> {
  let fresh: ScheduleRow;
  try {
    fresh = await s.api.read(row.id);
  } catch (err) {
    if (err instanceof ScheduleRefusal && err.status === 404) throw notFoundError(`${label(s.kind)} '${row.name}' was deleted on the server`);
    throw err;
  }
  if (rowMark(fresh) === mark) return fresh;
  const message = `${label(s.kind)} '${row.name}' was changed on the server since you opened it`;
  if (ctx.yes) return fresh;
  if (!isInteractive()) throw new CliError(`${message}; nothing sent (--yes overwrites)`, EXIT.conflict);
  if (!(await confirm({ message: `${message}. Overwrite?`, default: false }))) throw new CliError("Nothing sent", EXIT.conflict);
  return fresh;
}

/** The version a file names by name (`version: v2`) instead of `version_id`. */
async function fileVersionId(s: Session, row: ScheduleRow, doc: Doc, source: string): Promise<number | undefined> {
  if (doc.version === undefined) return undefined;
  const version = doc.version;
  delete doc.version;
  if (typeof version !== "string" && typeof version !== "number") throw usageError(`${source}: version must be a name or an id`);
  if (!row.application_id) throw usageError(`${source}: a toolkit index schedule has no version`);
  return resolveVersion(await s.client.getAgent(s.projectId, row.application_id), String(version)).id;
}

/** Save a plan; the consent loop applies as on create (AC-10a…AC-10f). Returns the saved row. */
async function savePlan(s: Session, opts: ScheduleOptions, row: ScheduleRow, changes: Doc): Promise<ScheduleRow> {
  const name = typeof changes.name === "string" ? changes.name : row.name;
  const rule = changes.approval_rule ?? row.approval_rule;
  const setsRule = changes.approval_rule === "run_without_asking" && row.approval_rule !== "run_without_asking";
  return withConsent(s, opts, name, rule, (ack) => s.api.edit(row.id, ack ? { ...changes, risk_ack: ack } : changes), setsRule);
}

function reportSaved(s: Session, format: OutputFormat, row: ScheduleRow): void {
  if (printQuiet(row.id)) return;
  if (format !== "text") printData(format, getView(s, row));
  else console.log(`Updated ${s.kind} '${row.name}' (${row.id})`);
}

/** `update <name> -f` (AC-11…AC-13a). */
export async function updateCommand(kind: ScheduleKind, query: string, opts: ScheduleOptions): Promise<void> {
  const format = parseFormat(opts, true);
  if (opts.file === undefined) throw usageError(`Give the file with -f <file> (as \`elitea-cli ${groupOf(kind)} get -o yaml\` prints it)`);
  const source = sourceName(opts.file);
  const doc = parseDocument(await readSource(opts.file), source);
  const cli = doc.cli as Doc | undefined;
  const readMark = typeof cli?.read_sha256 === "string" ? cli.read_sha256 : undefined;
  const s = await session(kind, opts);
  const row = await loadRow(s, query, `elitea-cli ${s.group} update <name> -f <file>`);
  const version = await fileVersionId(s, row, doc, source);
  const plan = updatePlan(row, doc, source, version);
  if (opts.dryRun) {
    const diff = unifiedDiff(viewYaml(plan.before), viewYaml(plan.after), `${kind} '${row.name}' (EliteA)`, source);
    if (diff) process.stdout.write(diff);
    else console.error("No changes");
    return;
  }
  if (Object.keys(plan.changes).length === 0) {
    console.error("No changes");
    return;
  }
  // A `get` file says what the row was when it was read (cli.read_sha256); a hand-written file
  // compares with the row this command just read.
  await ensureUnchanged(s, row, readMark ?? rowMark(row));
  reportSaved(s, format, await savePlan(s, opts, row, plan.changes));
}

const slug = (v: string) => v.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "schedule";

/** `edit <name>` (AC-14): the row as YAML in $VISUAL/$EDITOR (0600 temp file), saved by AC-11…AC-13. */
export async function editCommand(kind: ScheduleKind, query: string, opts: ScheduleOptions, run?: (path: string) => Promise<number>): Promise<void> {
  const format = parseFormat(opts, true);
  if (!isInteractive()) throw needsTerminal("edit", "use update -f");
  const s = await session(kind, opts);
  const row = await loadRow(s, query, `elitea-cli ${s.group} edit <name>`);
  const original = editorText(row, kind);
  const path = await createTempFile(`${slug(row.name)}.yaml`, original);
  const keep = () => console.error(`Your edits are kept in ${path} (delete it when done)`);
  const mark = rowMark(row);
  for (let round = 0; ; round++) {
    let text: string;
    try {
      text = await editFile(path, run);
    } catch (err) {
      if (round === 0) await removeTempFile(path);
      else keep();
      throw err;
    }
    if (text === original || !text.replace(/^#.*$/gm, "").trim()) {
      await removeTempFile(path);
      console.error(text === original ? "No changes" : "Empty file; nothing saved");
      if (text !== original) throw usageError("Empty file; nothing saved");
      return;
    }
    try {
      const doc = parseDocument(text, path);
      const plan = updatePlan(row, doc, path, await fileVersionId(s, row, doc, path));
      if (Object.keys(plan.changes).length === 0) {
        await removeTempFile(path);
        console.error("No changes");
        return;
      }
      await ensureUnchanged(s, row, mark);
      const saved = await savePlan(s, opts, row, plan.changes);
      await removeTempFile(path);
      reportSaved(s, format, saved);
      return;
    } catch (err) {
      const refused = err instanceof ScheduleRefusal && [400, 409, 422].includes(err.status) && err.code !== "risk_confirmation_required";
      const fixable = (err instanceof CliError && err.exitCode === EXIT.usage) || refused;
      if (!fixable || (err instanceof CliError && /changed on the server|Nothing sent|was deleted/.test(err.message))) {
        keep();
        throw err;
      }
      console.error((err as Error).message);
      if (!(await confirm({ message: "Edit again?", default: true }))) {
        keep();
        throw new CliError("Nothing saved", err instanceof CliError ? err.exitCode : EXIT.conflict);
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// pause / resume / delete (AC-16…AC-18)
// ---------------------------------------------------------------------------------------------

export async function pauseCommand(kind: ScheduleKind, query: string, opts: ScheduleOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const s = await session(kind, opts);
  const row = await loadRow(s, query, `elitea-cli ${s.group} pause <name>`);
  if (!row.enabled) {
    console.error(`${label(kind)} '${row.name}' is already paused`);
    return;
  }
  const saved = await s.api.pause(row.id);
  if (printQuiet(saved.id)) return;
  if (format !== "text") printData(format, getView(s, saved));
  else console.log(`Paused ${kind} '${saved.name}' (${saved.id})`);
}

export async function resumeCommand(kind: ScheduleKind, query: string, opts: ScheduleOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const s = await session(kind, opts);
  const row = await loadRow(s, query, `elitea-cli ${s.group} resume <name>`);
  if (row.enabled) {
    console.error(`${label(kind)} '${row.name}' is already on`);
    return;
  }
  let saved: ScheduleRow;
  try {
    saved = await s.api.resume(row.id);
  } catch (err) {
    // AC-17: the Connections check of a resume lists the toolkits that are not OK.
    if (err instanceof ScheduleRefusal && err.code === "connections_not_ready") throw err.withLines(...connectionLines(err.refusal.body.rows), CONNECTIONS_HINT);
    throw err;
  }
  if (printQuiet(saved.id)) return;
  if (format !== "text") printData(format, getView(s, saved));
  else if (kind === "schedule") console.log(`Resumed schedule '${saved.name}' (${saved.id})${saved.next_run ? `, next run ${zonedTime(saved.next_run, saved.timezone)}` : ""}`);
  else console.log(`Resumed webhook '${saved.name}' (${saved.id})`);
}

/** `delete <name>` (AC-18): asks; --yes skips; no terminal without --yes → exit 2. */
export async function deleteCommand(kind: ScheduleKind, query: string, opts: ScheduleOptions): Promise<void> {
  const s = await session(kind, opts);
  const row = await resolveRow(s, query, `elitea-cli ${s.group} delete <name>`);
  const what = `${kind} '${row.name}' (${row.id})`;
  if (!(opts.yes || ctx.yes)) {
    if (!isInteractive()) throw usageError(`Refusing to delete ${kind} '${row.name}' without --yes in a non-interactive shell`);
    const note = kind === "webhook" ? "Deliveries to its URL will fail." : "Its run chats stay.";
    if (!(await confirm({ message: `Delete ${what}? ${note}`, default: false }))) return;
  }
  await s.api.remove(row.id);
  if (!printQuiet(row.id)) console.log(`Deleted ${what}`);
}

// ---------------------------------------------------------------------------------------------
// run now, webhook test, --wait (AC-19…AC-21)
// ---------------------------------------------------------------------------------------------

const decideHint = (s: Session, ref: string, runId: number) =>
  ref === "test-run" ? `elitea-cli schedules test-run --decide ${runId} approve|reject` : `elitea-cli ${s.group} decide ${ref} ${runId} approve|reject`;

/**
 * `--wait`: poll the run every few seconds until it ends (AC-19). success → 0; failed, blocked,
 * skipped → 1 with the reason; waiting_for_approval → 8 with the decide command; over --timeout → 8.
 */
async function waitForRun(s: Session, read: () => Promise<RunDetail>, runId: number, ref: string, timeoutMin: number, format: OutputFormat): Promise<number> {
  const deadline = Date.now() + timeoutMin * 60_000;
  let run: RunDetail;
  for (;;) {
    run = await read();
    if (FINAL_STATUSES.has(run.status) || run.status === "waiting_for_approval") break;
    if (Date.now() >= deadline) {
      if (format !== "text") printData(format, run);
      console.error(`The run is still going on EliteA; see elitea-cli ${ref === "test-run" ? "schedules test-run --show" : `${s.group} history ${ref}`} ${runId}`);
      return EXIT.timeout;
    }
    await withSpinner(`Run ${runId} is ${run.status.replace(/_/g, " ")}…`, new Promise((r) => setTimeout(r, Math.min(POLL_MS, Math.max(0, deadline - Date.now())))));
  }
  if (format !== "text") printData(format, run);
  else {
    console.log(`Run ${runId}: ${run.status}`);
    const sum = run.summary;
    const ms = sum?.duration_ms ?? run.duration_ms;
    const parts = [ms !== undefined && ms !== null ? `duration ${durationLabel(ms)}` : "", sum?.tokens ? `${sum.tokens} tokens` : "", costLabel(sum?.cost_usd)].filter(Boolean);
    if (parts.length) console.log(`Summary: ${parts.join(", ")}`);
    if (run.conversation_id) console.log(`Chat: ${conversationUrl(s.baseUrl, run.conversation_id)}`);
  }
  if (run.status === "success") return EXIT.ok;
  if (run.status === "waiting_for_approval") {
    console.error(`Run is waiting for approval: ${decideHint(s, ref, runId)}`);
    return EXIT.timeout;
  }
  if (run.reason) console.error(`Reason: ${run.reason}`);
  return EXIT.general;
}

/** Open question 3: an admin's run of another user's schedule acts as the admin; the owner decides its pauses. */
async function runsAsNote(s: Session, row: ScheduleRow): Promise<void> {
  const me = await s.me();
  const owner = row.owner?.id ?? row.created_by;
  if (owner !== undefined && owner !== me.id) console.error(`Runs as you; ${ownerLabel(row) || `user ${owner}`} approves its pauses`);
}

function activeRunLines(err: unknown): never {
  if (err instanceof ScheduleRefusal && err.code === "run_active") {
    const id = err.refusal.body.active_run_id;
    throw err.withLines(id !== undefined && id !== null ? `Active run: ${String(id)}` : undefined);
  }
  throw err;
}

async function startOutput(s: Session, opts: ScheduleOptions, runId: number, sentence: string, read: () => Promise<RunDetail>, ref: string): Promise<number> {
  const format = parseFormat(opts, true);
  const timeout = opts.wait ? parseTimeout(opts.timeout, (await loadConfig()).settings.timeout) : 0;
  if (ctx.quiet && !opts.wait) {
    printQuiet(runId);
    return EXIT.ok;
  }
  if (format === "text" || opts.wait) console.error(sentence);
  if (!opts.wait) {
    if (format !== "text") printData(format, { run_id: runId });
    return EXIT.ok;
  }
  return waitForRun(s, read, runId, ref, timeout, format);
}

/** `schedules run <s> [--wait]` (AC-19, AC-20). A webhook → exit 2 with `webhooks test`. */
export async function runCommand(query: string, opts: ScheduleOptions): Promise<number> {
  if (opts.timeout !== undefined) parseTimeout(opts.timeout, undefined);
  const s = await session("schedule", opts);
  const rows = await s.api.listAll({ trigger_kind: "cron" });
  const hits = findAgents(rows, query);
  if (hits.length !== 1) {
    const hooks = hits.length === 0 ? findAgents(await s.api.listAll({ trigger_kind: "webhook" }), query) : [];
    if (hooks.length === 1) throw usageError("A webhook runs from a delivery; try it with elitea-cli webhooks test");
  }
  const row = hits.length === 1 ? hits[0]! : await resolveRow(s, query, "elitea-cli schedules run <name>");
  await runsAsNote(s, row);
  let runId: number;
  try {
    runId = (await s.api.run(row.id, { trigger: "manual" })).run_id;
  } catch (err) {
    activeRunLines(err);
  }
  return startOutput(s, opts, runId, `Started run ${runId} of ${row.name}`, () => s.api.runDetail(row.id, runId), String(row.id));
}

/** `webhooks test <w> -f <payload>` (AC-21): the sample body as a test delivery; it is not stored. */
export async function testCommand(query: string, opts: ScheduleOptions): Promise<number> {
  if (opts.file === undefined) throw usageError("Give the sample body with -f <file> (- reads stdin)");
  if (opts.timeout !== undefined) parseTimeout(opts.timeout, undefined);
  const payload = await readSource(opts.file);
  if (Buffer.byteLength(payload, "utf8") > MAX_PAYLOAD_BYTES) throw usageError("The sample body is over 512 KB");
  const s = await session("webhook", opts);
  const row = await resolveRow(s, query, "elitea-cli webhooks test <name> -f <payload>");
  await runsAsNote(s, row);
  let runId: number;
  try {
    runId = (await s.api.run(row.id, { trigger: "test", payload })).run_id;
  } catch (err) {
    activeRunLines(err);
  }
  return startOutput(s, opts, runId, `Started test run ${runId} of ${row.name}`, () => s.api.runDetail(row.id, runId), String(row.id));
}

// ---------------------------------------------------------------------------------------------
// history and decisions (AC-22…AC-24)
// ---------------------------------------------------------------------------------------------

const runColumns: Column<ScheduleRun>[] = [
  { header: "RUN", value: (r) => r.id },
  { header: "STATUS", value: (r) => r.status },
  { header: "TRIGGER", value: (r) => r.trigger },
  { header: "VERSION", value: (r) => r.version_label ?? r.version_id },
  { header: "STARTED", value: (r) => shortTime(r.started_at) },
  { header: "DURATION", value: (r) => durationLabel(r.duration_ms) },
  { header: "TOKENS", value: (r) => r.tokens ?? "" },
  { header: "COST", value: (r) => costLabel(r.cost_usd) },
  { header: "REQUESTED BY", value: (r) => (r.requested_by === null || r.requested_by === undefined ? "" : `user ${r.requested_by}`) },
];

function renderRuns(format: OutputFormat, page: { total: number; rows: ScheduleRun[] }): void {
  if (format === "text" && page.rows.length === 0) {
    console.error("No runs yet");
    return;
  }
  render(page.rows, runColumns, format, "runs");
  if (format === "text" && page.total > page.rows.length) console.error(`Showing ${page.rows.length} of ${page.total} runs`);
}

function showRun(s: Session, format: OutputFormat, run: RunDetail): void {
  if (format !== "text") {
    printData(format, { ...run, ...(run.conversation_id ? { cli: { chat_url: conversationUrl(s.baseUrl, run.conversation_id) } } : {}) });
    return;
  }
  for (const line of formatRun(run, run.conversation_id ? conversationUrl(s.baseUrl, run.conversation_id) : undefined)) console.log(line);
}

function parseRunId(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw usageError(`The run id must be a number, got "${raw}"`);
  return n;
}

/** `history <name> [run]` (AC-22, AC-23): the runs newest first, or one run. */
export async function historyCommand(kind: ScheduleKind, query: string, runArg: string | undefined, opts: ScheduleOptions): Promise<void> {
  const format = parseFormat(opts, true);
  checkChoice(opts.status, RUN_STATUSES, "status");
  checkChoice(opts.trigger, RUN_TRIGGERS, "trigger");
  const limit = parseLimit(opts.limit, HISTORY_DEFAULT, HISTORY_MAX);
  const s = await session(kind, opts);
  const row = await resolveRow(s, query, `elitea-cli ${s.group} history <name>`);
  if (runArg !== undefined) {
    showRun(s, format, await s.api.runDetail(row.id, parseRunId(runArg)));
    return;
  }
  const filters = { status: opts.status, trigger: opts.trigger };
  renderRuns(format, await s.api.allRuns((l, o) => s.api.runs(row.id, filters, l, o), limit));
}

function parseAction(raw: string): "approve" | "reject" {
  if (raw !== "approve" && raw !== "reject") throw usageError(`Use approve or reject, got "${raw}"`);
  return raw;
}

/** approve asks first (AC-24); --yes skips; no terminal without --yes → exit 2. */
async function confirmApprove(runId: number, what: string, yes: boolean | undefined): Promise<boolean> {
  if (yes || ctx.yes) return true;
  if (!isInteractive()) throw usageError(`Refusing to approve run ${runId} without --yes in a non-interactive shell`);
  return confirm({ message: `Approve run ${runId} of ${what}? It will use sensitive tools.`, default: false });
}

function reportDecision(format: OutputFormat, action: "approve" | "reject", runId: number, answer: { run_id: number; status: string }): void {
  if (printQuiet(runId)) return;
  if (format !== "text") printData(format, answer);
  else console.log(action === "approve" ? `Approved run ${runId}; it is running` : `Rejected run ${runId}`);
}

/** `decide <name> <run> approve|reject` (AC-24). A run with a chat → the chat's link. */
export async function decideCommand(kind: ScheduleKind, query: string, runArg: string, actionArg: string, opts: ScheduleOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const runId = parseRunId(runArg);
  const action = parseAction(actionArg);
  const s = await session(kind, opts);
  const row = await resolveRow(s, query, `elitea-cli ${s.group} decide <name> <run> approve|reject`);
  if (action === "approve" && !(await confirmApprove(runId, row.name, opts.yes))) return;
  try {
    reportDecision(format, action, runId, await s.api.decide(row.id, runId, action));
  } catch (err) {
    if (err instanceof ScheduleRefusal && err.code === "run_has_chat") {
      const run = await s.api.runDetail(row.id, runId).catch(() => undefined);
      throw err.withLines(run?.conversation_id ? `Chat: ${conversationUrl(s.baseUrl, run.conversation_id)}` : undefined);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// test run (AC-25, AC-26)
// ---------------------------------------------------------------------------------------------

/** The target `--list` and `--show` name: --agent/--pipeline, or --toolkit with --index. */
async function testRunTarget(s: Session, opts: ScheduleOptions): Promise<TestRunTarget> {
  const app = opts.agent ?? opts.pipeline;
  if (app !== undefined && opts.toolkit !== undefined) throw usageError("Give --agent, --pipeline or --toolkit with --index, not two of them");
  if (app !== undefined) return { application_id: (await resolveApp(s, app, opts.pipeline !== undefined ? "pipeline" : "agent")).id };
  if (opts.toolkit !== undefined) {
    if (opts.index === undefined) throw usageError("--toolkit needs --index <name>");
    return { toolkit_id: (await resolveToolkit(s, opts.toolkit)).id, index_name: opts.index };
  }
  throw usageError("Name the test runs' target: --agent <name>, --pipeline <name> or --toolkit <t> --index <i>");
}

/**
 * `schedules test-run -f <file>` runs a create body once without saving (AC-25);
 * `--list`, `--show <run>`, `--decide <run> approve|reject` (AC-26).
 */
export async function testRunCommand(actionArg: string | undefined, opts: ScheduleOptions): Promise<number> {
  const format = parseFormat(opts, true);
  const modes = [opts.file !== undefined, Boolean(opts.list), opts.show !== undefined, opts.decide !== undefined].filter(Boolean).length;
  if (modes !== 1) throw usageError("Give one of -f <file>, --list, --show <run> or --decide <run> approve|reject");
  if (opts.decide !== undefined) {
    const runId = parseRunId(opts.decide);
    const action = parseAction(actionArg ?? "");
    const s = await session("schedule", opts);
    if (action === "approve" && !(await confirmApprove(runId, "a test run", opts.yes))) return EXIT.ok;
    reportDecision(format, action, runId, await s.api.decideTestRun(runId, action));
    return EXIT.ok;
  }
  if (actionArg !== undefined) throw usageError(`Unexpected argument '${actionArg}'`);
  if (opts.list || opts.show !== undefined) {
    const s = await session("schedule", opts);
    const target = await testRunTarget(s, opts);
    if (opts.show !== undefined) {
      showRun(s, format, await s.api.testRunDetail(parseRunId(opts.show), target));
      return EXIT.ok;
    }
    checkChoice(opts.status, RUN_STATUSES, "status");
    const limit = parseLimit(opts.limit, 50, 50);
    renderRuns(format, await s.api.allRuns((l, o) => s.api.testRuns(target, { status: opts.status, trigger: opts.trigger }, l, o), limit));
    return EXIT.ok;
  }
  if (opts.timeout !== undefined) parseTimeout(opts.timeout, undefined);
  const source = sourceName(opts.file!);
  const doc = parseDocument(await readSource(opts.file!), source);
  if (doc.trigger_kind === "webhook" || doc.webhook_type !== undefined || doc.type !== undefined) throw usageError("Use elitea-cli webhooks test for a webhook");
  const s = await session("schedule", opts);
  const body = await resolvedCreateBody(s, doc, source);
  const name = typeof body.name === "string" ? body.name : "";
  const started = await withConsent(s, opts, name, body.approval_rule, (ack) => s.api.testRun(ack ? { ...body, risk_ack: ack } : body)).catch(activeRunLines);
  const runId = started.run_id;
  const target: TestRunTarget =
    body.entity_type === "toolkit_index" ? { toolkit_id: body.toolkit_id as number, index_name: String(body.index_name) } : { application_id: body.application_id as number };
  return startOutput(s, opts, runId, `Started test run ${runId}`, () => s.api.testRunDetail(runId, target), "test-run");
}

// ---------------------------------------------------------------------------------------------
// rotate-secret (AC-27…AC-29)
// ---------------------------------------------------------------------------------------------

/** `webhooks rotate-secret <w> [--now] [--secret-file]` (AC-27…AC-29). Returns the exit code. */
export async function rotateSecretCommand(query: string, opts: ScheduleOptions): Promise<number> {
  const format = parseFormat(opts, true);
  if (opts.signingSecret !== undefined && opts.signingSecretFile !== undefined) throw usageError("Give --signing-secret or --signing-secret-file, not both");
  const secretFile = opts.secretFile !== undefined ? await checkSecretFile(opts.secretFile) : undefined;
  let signing = opts.signingSecret;
  if (opts.signingSecretFile !== undefined) signing = (await readSource(opts.signingSecretFile, "--signing-secret-file -")).trim();
  if (signing) ctx.secretValues.push(signing);
  const s = await session("webhook", opts);
  const row = await loadRow(s, query, "elitea-cli webhooks rotate-secret <name>");
  const signingRow = row.webhook_type === "gitlab" && row.gitlab_auth_method === "signing_token";
  if (signingRow && !signing) throw usageError(`'${row.name}' uses a GitLab signing token: pass the new one with --signing-secret <whsec_…> or --signing-secret-file <path>`);
  if (!signingRow && signing) throw usageError(`'${row.name}' does not use a GitLab signing token; leave out --signing-secret`);
  if (!(opts.yes || ctx.yes)) {
    if (!isInteractive()) throw usageError(`Refusing to change the secret of '${row.name}' without --yes in a non-interactive shell`);
    const question = opts.now
      ? `Replace the secret of '${row.name}' now? Senders with the old secret fail at once.`
      : `Rotate the secret of '${row.name}'? The old secret keeps working for 24 hours.`;
    if (!(await confirm({ message: question, default: false }))) return EXIT.ok;
  }
  let answer: ScheduleRow & { secret?: string };
  try {
    answer = await s.api.secret(row.id, { mode: opts.now ? "regenerate" : "rotate", ...(signing ? { signing_secret_value: signing } : {}) });
  } catch (err) {
    if (err instanceof ScheduleRefusal && err.code === "rotation_in_progress") {
      // The platform's text points at the UI ("regenerate", "the time shown"); say it in CLI words.
      const until = err.refusal.body.previous_secret_until;
      const text = typeof until === "string" && until
        ? `A rotation is in progress: the previous secret works until ${shortTime(until)} UTC`
        : "A rotation is in progress: the previous secret still works";
      throw new ScheduleRefusal(err.refusal, `${text}\nUse --now to replace it now`);
    }
    throw err;
  }
  const { secret, ...updated } = answer;
  if (secret) ctx.secretValues.push(secret);
  const code = await reportWithSecret({ secret, secretFile, format, id: row.id, doc: getView(s, updated as ScheduleRow), lines: [] });
  if (!opts.now && updated.previous_secret_until) console.error(`The previous secret works until ${shortTime(updated.previous_secret_until)} UTC`);
  if (!secret && format === "text") console.error(`Changed the signing token of '${row.name}'`);
  return code;
}
