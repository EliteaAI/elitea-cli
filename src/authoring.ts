import { parseDocument as parseYaml } from "yaml";
import { colorEnabled } from "./context.js";
import { type AgentVersion, EliteaError, type PipelineIssue, type PipelineValidation } from "./elitea.js";
import { CliError, EXIT, usageError } from "./errors.js";
import type { ItemKind } from "./resolve.js";
import { type Subagent, isSubagentTool, subagentLabel, subagentsOf } from "./subagentsCore.js";
import { selectedNames } from "./toolkitsCore.js";

/**
 * Pure helpers of story 04 (create/update/edit/version/delete from files): reading the files,
 * building request bodies in the platform's own shape, diffs and platform refusals.
 */

type Doc = Record<string, unknown>;

const isObject = (v: unknown): v is Doc => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** First YAML/JSON error as "line <n>: <reason>". */
function yamlError(text: string): string | undefined {
  const doc = parseYaml(text);
  const err = doc.errors[0];
  if (!err) return undefined;
  const reason = err.message.split("\n")[0]!.replace(/ at line \d+, column \d+:?$/, "");
  const line = err.linePos?.[0]?.line;
  return line === undefined ? reason : `line ${line}: ${reason}`;
}

/**
 * A JSON or YAML file holding one object (AC-5). YAML is the same structure as the JSON
 * (PO decision 2026-11-11). Anything else exits 2 before a request is sent.
 */
export function parseDocument(text: string, source: string): Doc {
  if (!text.trim()) throw usageError(`${source}: empty file`);
  let value: unknown;
  let parsed = false;
  if (/^\s*[{[]/.test(text)) {
    try {
      value = JSON.parse(text);
      parsed = true;
    } catch {
      // Flow-style YAML ({a: 1}) is not JSON; YAML gets the second try and reports the position.
    }
  }
  if (!parsed) {
    const problem = yamlError(text);
    if (problem) throw usageError(`${source}: not valid JSON or YAML (${problem})`);
    value = parseYaml(text).toJS();
  }
  if (!isObject(value)) throw usageError(`${source}: expected an object of fields, got ${Array.isArray(value) ? "a list" : typeof value}`);
  return value;
}

/** Pipeline YAML (sent as text, unchanged): it must parse to an object. */
export function checkPipelineYaml(text: string, source: string): void {
  if (!text.trim()) throw usageError(`${source}: empty file`);
  const problem = yamlError(text);
  if (problem) throw usageError(`${source}: not valid YAML (${problem})`);
  const value: unknown = parseYaml(text).toJS();
  if (!isObject(value)) throw usageError(`${source}: a pipeline YAML must be a mapping (nodes, entry_point, …)`);
}

/** Fields of a version that a create file may give at the top level (AC-2). */
export const VERSION_FIELDS = [
  "instructions",
  "llm_settings",
  "agent_type",
  "tools",
  "variables",
  "conversation_starters",
  "welcome_message",
  "tags",
  "pipeline_settings",
  "notes",
] as const;

/**
 * The create body (AC-1, AC-2): the file as is, or, without `versions`, one version built from the
 * top-level version fields. Nothing is added except a missing version name (`base`) and
 * `agent_type: pipeline` for `pipelines create`.
 */
export function createBody(doc: Doc, kind: ItemKind): Doc {
  const body = structuredClone(doc);
  if (body.versions === undefined) {
    const version: Doc = {};
    for (const key of VERSION_FIELDS) {
      if (key in body) {
        version[key] = body[key];
        delete body[key];
      }
    }
    body.versions = [version];
  }
  if (Array.isArray(body.versions)) {
    for (const v of body.versions) {
      // The platform's model defaults the name to base but drops unset fields: no name → HTTP 500.
      if (isObject(v) && v.name === undefined) v.name = "base";
    }
  }
  if (kind === "pipeline" && Array.isArray(body.versions)) {
    for (const v of body.versions) {
      if (!isObject(v)) continue;
      // Without agent_type the platform creates a classic agent (its default is openai).
      if (v.agent_type === undefined) v.agent_type = "pipeline";
      else if (v.agent_type !== "pipeline") {
        throw usageError(`The file has agent_type "${String(v.agent_type)}": pipelines create makes pipelines — use \`elitea-cli agents create\``);
      }
    }
  }
  return body;
}

/** Set by the server (or added by `get -o json`); removed from a file before it is sent (AC-8). */
export const SERVER_FIELDS = [
  "id",
  "application_id",
  "author",
  "author_id",
  "author_name",
  "author_email",
  "created_at",
  "updated_at",
  "status",
  "instructions_sha256",
  "cli",
  "shared_id",
  "shared_owner_id",
  "is_forked",
  "icon_meta",
  "project_id",
  "owner_id",
  "user_id",
  "mcp_backup_version",
] as const;

/** A version (or a version file) without the server-set fields and without `tools`. */
export function editableView(version: Doc): Doc {
  const view = structuredClone(version);
  for (const key of SERVER_FIELDS) delete view[key];
  delete view.tools;
  return view;
}

/** JSON with sorted keys, to compare values whatever their key order. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v,
  );
}

/** "github (12)"; the id alone when the entry has no name. */
function toolLabel(t: Doc): string {
  const name = [t.toolkit_name, t.name, t.type].find((v) => typeof v === "string" && v !== "") as string | undefined;
  if (name === undefined) return t.id === undefined ? "?" : String(t.id);
  return t.id === undefined ? name : `${name} (${String(t.id)})`;
}

/** "github (12), jira (13)"; "(none)" for an empty list. */
export function toolsSummary(tools: unknown): string {
  const list = (Array.isArray(tools) ? tools : []).filter(isObject);
  return list.length === 0 ? "(none)" : list.map(toolLabel).join(", ");
}

/** A `tools` entry of a version file: the toolkit's id and, when the file gives them, its selected tools. */
export interface FileTool {
  id: number;
  label: string;
  selected?: string[];
}

/**
 * A sub-agent entry of a version file (`type: application`): the child agent and, when given, its
 * version. Matched by the child, never by the entry's `id` (a platform tool row).
 */
export interface FileSubagent {
  agentId: number;
  versionId?: number;
  label: string;
}

/** The file's `tools`, split: toolkits (by toolkit id) and sub-agents (by child agent). */
export interface FileTools {
  toolkits: FileTool[];
  subagents: FileSubagent[];
}

/**
 * The file's `tools` list (AC-8b), checked before anything is sent: a list of entries with a
 * toolkit `id`; `settings.selected_tools` picks the version's tools of that toolkit. Only the id and
 * the selection are used — the toolkit's other settings belong to the toolkit (`toolkits update`).
 * An entry of type `application` is a sub-agent: `settings.application_id` (and
 * `application_version_id`) name it, and it goes through the sub-agent endpoint, which checks for
 * cycles and nesting depth — the toolkit endpoint would link it unchecked.
 * `undefined` when the file has no `tools` key: the attached toolkits stay as they are (AC-8a).
 */
export function parseFileTools(tools: unknown, source: string): FileTools | undefined {
  if (tools === undefined) return undefined;
  if (tools === null) return { toolkits: [], subagents: [] };
  if (!Array.isArray(tools)) throw usageError(`${source}: tools must be a list of {id, settings} entries, as \`get -o json\` prints it`);
  const seen = new Set<number>();
  const seenAgents = new Set<number>();
  const out: FileTools = { toolkits: [], subagents: [] };
  tools.forEach((t, i) => {
    if (isObject(t) && isSubagentTool(t)) {
      const s = isObject(t.settings) ? t.settings : {};
      const agentId = s.application_id;
      if (!Number.isInteger(agentId) || (agentId as number) <= 0) {
        throw usageError(`${source}: tools[${i}] is a sub-agent (type application) without settings.application_id — the agent's id (see \`elitea-cli agents\`)`);
      }
      const versionId = s.application_version_id;
      if (versionId !== undefined && versionId !== null && (!Number.isInteger(versionId) || (versionId as number) <= 0)) {
        throw usageError(`${source}: tools[${i}].settings.application_version_id must be a version id`);
      }
      if (seenAgents.has(agentId as number)) throw usageError(`${source}: sub-agent ${String(agentId)} is listed twice in tools`);
      seenAgents.add(agentId as number);
      const name = typeof t.name === "string" && t.name ? t.name : `agent ${String(agentId)}`;
      out.subagents.push({ agentId: agentId as number, ...(typeof versionId === "number" ? { versionId } : {}), label: name });
      return;
    }
    if (!isObject(t) || !Number.isInteger(t.id)) {
      throw usageError(`${source}: tools[${i}] has no toolkit id — each entry needs "id" (see \`elitea-cli toolkits list\`)`);
    }
    const id = t.id as number;
    if (seen.has(id)) throw usageError(`${source}: toolkit ${id} is listed twice in tools`);
    seen.add(id);
    const raw = isObject(t.settings) ? t.settings.selected_tools : undefined;
    if (raw !== undefined && raw !== null && !Array.isArray(raw)) throw usageError(`${source}: tools[${i}].settings.selected_tools must be a list of tool names`);
    out.toolkits.push({ id, label: toolLabel(t), ...(Array.isArray(raw) ? { selected: selectedNames({ selected_tools: raw }) } : {}) });
  });
  return out;
}

/** What a file's sub-agents change: links to remove, to add, and links moved to another version. */
export interface SubagentPlan {
  detach: Subagent[];
  /** `versionId` undefined = the child's default version (looked up before sending). */
  attach: FileSubagent[];
  repoint: Array<{ from: Subagent; to: FileSubagent & { versionId: number } }>;
  after: FileSubagent[];
}

/**
 * The file's sub-agents replace the version's, compared by child agent and version; an entry without
 * a version keeps the linked one. `undefined` when nothing changes.
 */
export function subagentPlan(file: FileSubagent[] | undefined, currentTools: unknown): SubagentPlan | undefined {
  if (file === undefined) return undefined;
  const current = subagentsOf(currentTools);
  const byAgent = new Map(current.map((s) => [s.agentId, s]));
  const wanted = new Set(file.map((s) => s.agentId));
  const detach = current.filter((s) => !wanted.has(s.agentId));
  const attach: FileSubagent[] = [];
  const repoint: SubagentPlan["repoint"] = [];
  const after: FileSubagent[] = [];
  for (const s of file) {
    const now = byAgent.get(s.agentId);
    if (!now) {
      attach.push(s);
      after.push(s);
      continue;
    }
    if (s.versionId !== undefined && s.versionId !== now.versionId) repoint.push({ from: now, to: { ...s, versionId: s.versionId } });
    after.push({ agentId: s.agentId, versionId: s.versionId ?? now.versionId, label: now.name });
  }
  if (detach.length === 0 && attach.length === 0 && repoint.length === 0) return undefined;
  return { detach, attach, repoint, after };
}

const fileSubagentLabel = (s: FileSubagent) => `${s.label} (agent ${s.agentId}${s.versionId === undefined ? ", default version" : `, version ${s.versionId}`})`;

/** "This update changes the sub-agents (<before> → <after>)". */
export function subagentNote(plan: SubagentPlan, currentTools: unknown): string[] {
  const before = subagentsOf(currentTools);
  const list = (items: string[]) => (items.length ? items.join(", ") : "(none)");
  return [`This update changes the sub-agents (${list(before.map(subagentLabel))} → ${list(plan.after.map(fileSubagentLabel))})`];
}

/** The sub-agents after the update, as the dry-run diff shows them. */
export function plannedSubagentsView(plan: SubagentPlan): Doc[] {
  return plan.after.map((s) => ({ subagent: fileSubagentLabel(s) }));
}

/** What a file's `tools` changes on the version: toolkits to detach, to attach, and whose tools to change. */
export interface ToolkitPlan {
  detach: Array<{ id: number; label: string }>;
  attach: FileTool[];
  reselect: Array<{ id: number; label: string; from: string[]; selected: string[] }>;
  /** The toolkits after the update, in the file's order (for the note and the dry-run diff). */
  after: FileTool[];
}

const sameNames = (a: string[], b: string[]) => stableJson([...a].sort()) === stableJson([...b].sort());

/**
 * AC-8b: the file's list replaces the attached toolkits. Compared by toolkit id and selected tools
 * (what the version itself decides); `undefined` when nothing changes. A file entry without
 * `selected_tools` keeps the selection of an attached toolkit, and attaches a new one with all its tools.
 */
export function toolkitPlan(file: FileTool[] | undefined, currentTools: unknown): ToolkitPlan | undefined {
  if (file === undefined) return undefined;
  // Sub-agents are planned apart (subagentPlan): never detached or attached as toolkits.
  const current = (Array.isArray(currentTools) ? currentTools : []).filter((t): t is Doc => isObject(t) && typeof t.id === "number" && !isSubagentTool(t));
  const byId = new Map(current.map((t) => [t.id as number, t]));
  const wanted = new Set(file.map((t) => t.id));
  const detach = current.filter((t) => !wanted.has(t.id as number)).map((t) => ({ id: t.id as number, label: toolLabel(t) }));
  const attach: FileTool[] = [];
  const reselect: ToolkitPlan["reselect"] = [];
  const after: FileTool[] = [];
  for (const t of file) {
    const now = byId.get(t.id);
    if (!now) {
      attach.push(t);
      after.push(t);
      continue;
    }
    const label = toolLabel(now);
    const from = selectedNames(isObject(now.settings) ? now.settings : undefined);
    if (t.selected !== undefined && !sameNames(t.selected, from)) reselect.push({ id: t.id, label, from, selected: t.selected });
    after.push({ id: t.id, label, selected: t.selected ?? from });
  }
  if (detach.length === 0 && attach.length === 0 && reselect.length === 0) return undefined;
  return { detach, attach, reselect, after };
}

const toolList = (names: string[]) => (names.length ? names.join(", ") : "all");

/** AC-8b: "This update changes the attached toolkits (<before> → <after>)", then one line per changed selection. */
export function toolkitNote(plan: ToolkitPlan, currentTools: unknown): string[] {
  const after = plan.after.length ? plan.after.map((t) => t.label).join(", ") : "(none)";
  const toolkits = (Array.isArray(currentTools) ? currentTools : []).filter((t) => !isSubagentTool(t));
  return [
    `This update changes the attached toolkits (${toolsSummary(toolkits)} → ${after})`,
    ...plan.reselect.map((r) => `  tools of ${r.label}: ${toolList(r.from)} → ${toolList(r.selected)}`),
  ];
}

const viewEntry = (id: unknown, label: string, selected: string[]): Doc => ({ id, name: label, ...(selected.length ? { selected_tools: selected } : {}) });

/** The version's toolkits as the dry-run diff shows them: id, name and the selected tools. */
export function currentToolsView(tools: unknown): Doc[] {
  return (Array.isArray(tools) ? tools : [])
    .filter((t): t is Doc => isObject(t) && !isSubagentTool(t))
    .map((t) => viewEntry(t.id, toolLabel(t), selectedNames(isObject(t.settings) ? t.settings : undefined)));
}

/** The version's sub-agents as the dry-run diff shows them (same shape as `plannedSubagentsView`). */
export function currentSubagentsView(tools: unknown): Doc[] {
  return subagentsOf(tools).map((s) => ({ subagent: `${s.name} (agent ${s.agentId}${s.versionId === undefined ? ", default version" : `, version ${s.versionId}`})` }));
}

/** The toolkits after the update, in the same shape as `currentToolsView`. */
export function plannedToolsView(plan: ToolkitPlan): Doc[] {
  return plan.after.map((t) => viewEntry(t.id, t.label, t.selected ?? []));
}

/** Fields of `file` whose value differs from `current` (both editable views; `name` is never one). */
export function changedFields(current: Doc, file: Doc): Doc {
  const changes: Doc = {};
  for (const [key, value] of Object.entries(file)) {
    if (key === "name" || key === "tools") continue;
    if (stableJson(value) !== stableJson(current[key])) changes[key] = value;
  }
  return changes;
}

/**
 * The PUT body: the version's own name (required by the PUT; a file never renames a version),
 * its agent_type (so the platform validates pipeline YAML and the model against the right type)
 * and only the changed fields — fields left out keep their value on the server (AC-8a).
 */
export function updateBody(target: { name: string; agent_type?: string }, current: Doc, changes: Doc): Doc {
  const body: Doc = { name: target.name, ...(target.agent_type ? { agent_type: target.agent_type } : {}), ...changes };
  // The platform stores notes inside meta: a new meta without notes would drop them.
  if ("meta" in changes && !("notes" in changes) && current.notes !== undefined) body.notes = current.notes;
  return body;
}

/** The body of a new version copied from `source` (AC-15): its content, its toolkits by id, its skills. */
export function newVersionBody(source: AgentVersion, name: string): Doc {
  const body = editableView(source as Doc);
  body.name = name;
  if (Array.isArray(source.tools)) {
    body.tools = source.tools.map((t) => {
      const { author_id: _author, ...tool } = t as Doc;
      return tool;
    });
  }
  if (Array.isArray(source.variables)) body.variables = source.variables.map((v) => ({ name: v.name, value: v.value ?? "" }));
  body.copy_skills_from_version_id = source.id;
  return body;
}

export const versionCreateHint = (kind: ItemKind) => `Create a new version with \`elitea-cli ${kind}s version create\``;
export const REPLACE_HINT = "Pass --replace-with <version> to move them to another version first";
export const CHANGED_ON_SERVER = "Changed by someone else; run the command again";

/**
 * A platform refusal of a write, printed as the platform's own text and field errors (story 02
 * AC-11), exit 6, with the hint that helps: a new version for a published one (AC-13), --replace-with
 * for a version in use (AC-20a). Other errors are returned unchanged.
 */
export function writeRefusal(err: unknown, hints: { notUpdatable?: string; inUse?: string } = {}): unknown {
  if (!(err instanceof EliteaError) || ![400, 409, 422].includes(err.status)) return err;
  if (err.status === 409) return new CliError(CHANGED_ON_SERVER, EXIT.conflict);
  const text = err.platform?.text ?? "";
  const lines = [text, ...(err.platform?.fields ?? [])].filter(Boolean);
  if (lines.length === 0) lines.push(err.message);
  if (hints.notUpdatable && /is (published|embedded) and can ?not be updated/i.test(text)) lines.push(hints.notUpdatable);
  if (hints.inUse && /\bin use\b/i.test(text)) lines.push(hints.inUse);
  return new CliError(lines.join("\n"), EXIT.conflict);
}

/** True for a refusal the user can fix by editing (not a published version, not a permission). */
export function isFixable(err: unknown): boolean {
  return err instanceof CliError && err.exitCode === EXIT.conflict && !(err instanceof NotSentError) && !/can ?not be updated|Changed by someone else/i.test(err.message);
}

/** The user (or a non-terminal) declined to overwrite a version changed on the server (AC-22). */
export class NotSentError extends CliError {
  constructor(message: string) {
    super(message, EXIT.conflict);
    this.name = "NotSentError";
  }
}

function issueLine(label: string, issue: PipelineIssue): string {
  const where = [issue.node_id, issue.field].filter(Boolean).join(".");
  return `${label} ${where ? `${where} ` : ""}[${issue.code}]: ${issue.message}`;
}

/** AC-18: one line per error and warning, then the summary. */
export function formatValidation(result: PipelineValidation): string[] {
  const errors = result.errors ?? [];
  const warnings = result.warnings ?? [];
  const lines = [...errors.map((i) => issueLine("ERROR", i)), ...warnings.map((i) => issueLine("WARN", i))];
  if (result.valid) lines.push(warnings.length ? `Valid, ${warnings.length} warning(s)` : "Valid");
  else lines.push(`${errors.length} error(s), ${warnings.length} warning(s)`);
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Unified diff (AC-14): Myers' O(ND) line diff.
// ---------------------------------------------------------------------------------------------

interface Op {
  type: " " | "-" | "+";
  line: string;
}

export function diffLines(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = found; d >= 0; d--) {
    const t = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && t[offset + k - 1]! < t[offset + k + 1]!) ? k + 1 : k - 1;
    const prevX = t[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ type: " ", line: a[x - 1]! });
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) ops.push({ type: "+", line: b[y - 1]! });
      else ops.push({ type: "-", line: a[x - 1]! });
    }
    x = prevX;
    y = prevY;
  }
  return ops.reverse();
}

const lines = (text: string) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));

/** `--- from` / `+++ to` and hunks with 3 lines of context; "" when the texts are equal. */
export function unifiedDiff(before: string, after: string, from: string, to: string, context = 3): string {
  let ai = 1;
  let bi = 1;
  const rows = diffLines(lines(before), lines(after)).map((op) => {
    const row = { ...op, a: ai, b: bi };
    if (op.type !== "+") ai++;
    if (op.type !== "-") bi++;
    return row;
  });
  if (!rows.some((r) => r.type !== " ")) return "";
  const color = colorEnabled() && Boolean(process.stdout.isTTY);
  const paint = (type: Op["type"], text: string) =>
    !color || type === " " ? text : `${type === "-" ? "\x1b[31m" : "\x1b[32m"}${text}\x1b[0m`;
  const out = [`--- ${from}`, `+++ ${to}`];
  let i = 0;
  while (i < rows.length) {
    if (rows[i]!.type === " ") {
      i++;
      continue;
    }
    const start = Math.max(0, i - context);
    let end = i;
    let j = i;
    while (j < rows.length) {
      if (rows[j]!.type !== " ") {
        end = j++;
        continue;
      }
      let k = j;
      while (k < rows.length && rows[k]!.type === " ") k++;
      if (k < rows.length && k - j <= 2 * context) j = k;
      else break;
    }
    const stop = Math.min(rows.length, end + context + 1);
    const hunk = rows.slice(start, stop);
    const aLen = hunk.filter((r) => r.type !== "+").length;
    const bLen = hunk.filter((r) => r.type !== "-").length;
    const aStart = aLen ? hunk[0]!.a : hunk[0]!.a - 1;
    const bStart = bLen ? hunk[0]!.b : hunk[0]!.b - 1;
    out.push(`@@ -${aStart},${aLen} +${bStart},${bLen} @@`);
    for (const r of hunk) out.push(paint(r.type, `${r.type}${r.line}`));
    i = stop;
  }
  return `${out.join("\n")}\n`;
}
