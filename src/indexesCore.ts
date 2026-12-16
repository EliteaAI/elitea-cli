import { parse as parseYaml, stringify } from "yaml";
import type { JsonSchema, Toolkit, ToolkitType } from "./elitea.js";
import { CliError, EXIT, usageError } from "./errors.js";
import { schemaTools, selectedNames, toolkitName } from "./toolkitsCore.js";

/**
 * Toolkit indexes (story #7979) without I/O: the index rows `index_meta` returns, their state and
 * counts, the saved settings, the parameters of a run, and what search and check answer.
 *
 * An index has no table of its own: it is one `index_meta` row in the toolkit's PGVector schema.
 * A run is the SDK tool `index_data` started through `test_toolkit_tool`; searches and checks are
 * tool calls too.
 */

type Doc = Record<string, unknown>;

const isObject = (v: unknown): v is Doc => Boolean(v) && typeof v === "object" && !Array.isArray(v);

export const INDEX_TOOL = "index_data";
export const SEARCH_TOOL = "search_index";
export const STEPBACK_TOOL = "stepback_search_index";
export const SUMMARY_TOOL = "stepback_summary_index";
export const CHECK_TOOL = "check_for_changes";

/** SDK `index_params.INDEX_NAME_MAX_LENGTH`. */
export const NAME_MAX = 32;

/** States a run ends in. `created` is how the UI relabels the first successful run in the history only. */
export const FINAL_STATES = new Set(["completed", "partly_indexed", "failed", "cancelled"]);

/** Keys of a run's parameters that are not settings: the name comes from the command, clean from --clean. */
const NOT_SETTINGS = new Set(["index_name", "clean_index"]);

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------

/** The metadata of an index row (the SDK owns most keys; the platform adds task_id, initiator, index_configuration). */
export interface IndexMeta {
  collection?: string;
  state?: string;
  indexed?: number | null;
  total?: number | null;
  report?: unknown;
  /** A number on older rows; the SDK 0.13 writes a JSON text of details (`total_skipped`). */
  skipped?: number | string | null;
  updated?: number | null;
  indexed_chunks?: number | null;
  run_chunks?: number | null;
  updated_on?: number | null;
  created_on?: number | null;
  error?: string | null;
  task_id?: string | null;
  initiator?: string | null;
  index_configuration?: Doc | string | null;
  history?: IndexMeta[] | string | null;
  [key: string]: unknown;
}

/** One row of `GET index_meta/…/<toolkit>`. */
export interface IndexRow {
  /** The row id: `DELETE index_meta/…/<id>` takes it, not the name. */
  id: string;
  metadata: IndexMeta;
  /** No progress for 5 minutes (display only). */
  stale?: boolean;
  /** The disconnect rule the platform uses before it lets a run be replaced. */
  reclaimable?: boolean;
  last_successful_run?: { updated_on?: number | null; indexed?: number | null } | null;
}

/** One row of `GET index_meta/…/<toolkit>?summary=true`. */
export interface IndexSummary {
  name: string;
  state: string;
  updated_on: number | null;
  scheduled: boolean;
  schedulable: boolean;
}

export const indexName = (row: IndexRow) => String(row.metadata?.collection ?? "");

/** The index of this exact name; unknown → exit 5 with the names there are. */
export function findIndex(rows: IndexRow[], name: string, toolkit: string): IndexRow {
  const hit = rows.find((r) => indexName(r) === name);
  if (hit) return hit;
  const names = rows.map(indexName).filter(Boolean);
  throw new CliError(`No index '${name}' in ${toolkit}. Indexes: ${names.length ? names.join(", ") : "none"}`, EXIT.notFound);
}

/** An epoch in seconds as `YYYY-MM-DD HH:MM` in the local time zone. */
export function epochTime(value: number | string | null | undefined): string {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n * 1000);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

const parsed = (v: unknown): unknown => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
};

/** The last run's report totals (`report.totals`: indexed, skipped, not_indexed, failed, unchanged, total). */
export function reportTotals(meta: IndexMeta): Record<string, number> {
  const report = parsed(meta.report);
  const totals = isObject(report) && isObject(report.totals) ? report.totals : {};
  return Object.fromEntries(Object.entries(totals).filter(([, v]) => count(v) !== undefined)) as Record<string, number>;
}

/**
 * Items of the index: indexed from the row, skipped and total from the run's report when it has one.
 * The SDK writes `skipped` as a JSON text of details (`total_skipped`), not as a number.
 */
export function itemCounts(meta: IndexMeta): { indexed: number; skipped?: number; total?: number; notIndexed?: number; failed?: number } {
  // While a run goes on, the report is still the previous run's.
  const totals = meta.state === "in_progress" ? {} : reportTotals(meta);
  const details = parsed(meta.skipped);
  const skipped = count(meta.skipped) ?? totals.skipped ?? (isObject(details) ? count(details.total_skipped) : undefined);
  return { indexed: count(meta.indexed) ?? 0, skipped, total: count(meta.total) ?? totals.total, notIndexed: totals.not_indexed, failed: totals.failed };
}

/** `indexed/total`, `?` when the total is not known yet. */
export function itemsLabel(meta: IndexMeta): string {
  const c = itemCounts(meta);
  return `${c.indexed}/${c.total ?? "?"}`;
}

export const isRunning = (row: IndexRow) => row.metadata?.state === "in_progress";

/** The state as the list shows it: `" (stale)"` when a run made no progress for 5 minutes. */
export const stateLabel = (row: IndexRow) => `${row.metadata?.state ?? "unknown"}${row.stale && isRunning(row) ? " (stale)" : ""}`;

export const staleHint = (toolkit: string, index: string) =>
  `stale: no progress for 5 minutes or more; stop it with elitea-cli indexes stop ${quoteArg(toolkit)} ${quoteArg(index)}`;

/** An argument as the user would type it again in a shell. */
export function quoteArg(value: string): string {
  return /^[\w.,:@%+=/-]+$/.test(value) ? value : `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

/** The block `indexes status` prints and `--wait` ends with (AC-3, AC-3b); `ref` is the toolkit as the user typed it. */
export function statusLines(row: IndexRow, toolkit: string, ref = toolkit): string[] {
  const m = row.metadata ?? {};
  const name = indexName(row);
  const state = isRunning(row) && row.stale ? `in_progress (${staleHint(ref, name)})` : (m.state ?? "unknown");
  const c = itemCounts(m);
  const items = [
    `${c.indexed} indexed`,
    `${c.skipped ?? 0} skipped`,
    ...(c.notIndexed ? [`${c.notIndexed} not indexed`] : []),
    ...(c.failed ? [`${c.failed} failed`] : []),
    `${c.total ?? "?"} total`,
  ].join(", ");
  const chunks = count(m.indexed_chunks) ?? count(m.run_chunks);
  const lines = [`Index:    ${name} (${toolkit})`, `State:    ${state}`, `Items:    ${items}`];
  if (chunks !== undefined) lines.push(`Chunks:   ${chunks}`);
  const updated = epochTime(m.updated_on);
  if (updated) lines.push(`Updated:  ${updated}`);
  if (m.error && m.state !== "completed") {
    // A partly indexed run keeps its report in `error`; a failed one its error.
    const label = m.state === "partly_indexed" ? "Report:   " : "Error:    ";
    const [first, ...rest] = String(m.error).trimEnd().split("\n");
    lines.push(`${label}${first}`, ...rest.map((l) => `          ${l}`));
  }
  return lines;
}

/** `status --check` (AC-3a): a CI gate. Completed, partly indexed or waiting for its schedule 0, running 8, failed, cancelled or stale 1. */
export function checkExit(row: IndexRow): number {
  const state = row.metadata?.state;
  if (state === "completed" || state === "partly_indexed" || state === "created") return EXIT.ok;
  if (state === "in_progress") return row.stale ? EXIT.general : EXIT.timeout;
  if (state === "scheduled_reindex") return EXIT.ok;
  if (state === "run_test") return EXIT.timeout;
  return EXIT.general;
}

/** The run history, newest first (the platform keeps it oldest first, sometimes as JSON text). */
export function historyOf(meta: IndexMeta): IndexMeta[] {
  let list: unknown = meta.history;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  return Array.isArray(list) ? (list.filter(isObject) as IndexMeta[]).reverse() : [];
}

/** The saved settings of an index; undefined when it has none (made before settings were saved). */
export function savedSettings(meta: IndexMeta): Doc | undefined {
  let value: unknown = meta.index_configuration;
  if (typeof value === "string") {
    try {
      value = value.trim() ? JSON.parse(value) : undefined;
    } catch {
      return undefined;
    }
  }
  return isObject(value) && Object.keys(value).length ? value : undefined;
}

// ---------------------------------------------------------------------------------------------
// Toolkits that can index
// ---------------------------------------------------------------------------------------------

/** The args schema of one tool of a type (`selected_tools.args_schemas`). */
export function toolArgsSchema(schema: ToolkitType | undefined, tool: string): JsonSchema | undefined {
  const st = schema?.properties?.selected_tools;
  const args = isObject(st?.args_schemas) ? (st!.args_schemas as Record<string, JsonSchema>) : isObject(st?.items) && isObject((st!.items as Doc).args_schemas) ? ((st!.items as Doc).args_schemas as Record<string, JsonSchema>) : {};
  return isObject(args[tool]) ? args[tool] : undefined;
}

/** Why a toolkit cannot index, or undefined when it can (the UI's "Indexing is not available"). */
export function indexingBlocker(toolkit: Toolkit, schema: ToolkitType | undefined): string | undefined {
  const name = toolkitName(toolkit);
  if (schema && !schemaTools(schema).some((t) => t.name === INDEX_TOOL)) return `${name} has no indexing: its type has no index tools`;
  const s = toolkit.settings ?? {};
  if (!s.pgvector_configuration || !s.embedding_model) return `${name} has no indexing: set pgvector_configuration and embedding_model first (elitea-cli toolkits update)`;
  return undefined;
}

/**
 * A tool the toolkit has not selected. The platform starts the run anyway and the SDK answers
 * "Tool '…' not found", so the CLI refuses first, as the UI does ("Index data tool not enabled").
 */
export function toolNotSelected(toolkit: Toolkit, tool: string): string | undefined {
  const selected = selectedNames(toolkit.settings);
  if (selected.length === 0 || selected.includes(tool)) return undefined;
  return `${toolkitName(toolkit)} does not have the ${tool} tool selected; add it to settings.selected_tools with elitea-cli toolkits update`;
}

/** The index settings a type takes: `index_data`'s parameters but the name and clean (from the command). */
export function settingKeys(schema: ToolkitType | undefined): string[] | undefined {
  const args = toolArgsSchema(schema, INDEX_TOOL);
  if (!args?.properties) return undefined;
  return Object.keys(args.properties).filter((k) => !NOT_SETTINGS.has(k));
}

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

/** `--set key=value` (AC-5): the value is read as YAML, so numbers, booleans, lists and objects work. */
export function parseSets(values: string[] | string | undefined): Doc {
  const out: Doc = {};
  for (const v of typeof values === "string" ? [values] : (values ?? [])) {
    const at = v.indexOf("=");
    if (at <= 0) throw usageError(`--set takes key=value, got "${v}"`);
    const key = v.slice(0, at).trim();
    const raw = v.slice(at + 1);
    let value: unknown;
    try {
      value = raw.trim() === "" ? "" : parseYaml(raw);
    } catch {
      value = raw;
    }
    out[key] = value;
  }
  return out;
}

/**
 * The settings in a file: a plain settings object (examples/index.yaml), or what `indexes get -o
 * yaml|json` printed (its `metadata.index_configuration`, other keys ignored). `name` is the index
 * the file names, if it names one.
 */
export function settingsFromDoc(doc: Doc): { settings: Doc; name?: string } {
  const meta = isObject(doc.metadata) ? doc.metadata : undefined;
  if (meta && "index_configuration" in meta) {
    const settings = savedSettings(meta as IndexMeta) ?? {};
    const name = typeof meta.collection === "string" ? meta.collection : typeof settings.index_name === "string" ? settings.index_name : undefined;
    return { settings, name };
  }
  if ("index_configuration" in doc) {
    const settings = isObject(doc.index_configuration) ? doc.index_configuration : {};
    return { settings, name: typeof settings.index_name === "string" ? settings.index_name : undefined };
  }
  return { settings: doc, name: typeof doc.index_name === "string" ? doc.index_name : undefined };
}

/** AC-6, AC-7b: a key the type's `index_data` does not take. Platform keys (`_…`) are not checked. */
export function unknownKey(settings: Doc, keys: string[] | undefined): string | undefined {
  if (!keys) return undefined;
  return Object.keys(settings).find((k) => !NOT_SETTINGS.has(k) && !k.startsWith("_") && !keys.includes(k));
}

export const unknownSettingError = (key: string, toolkit: string, keys: string[]) =>
  usageError(`Unknown setting '${key}' for ${toolkit}. Use one of: ${keys.join(", ")}`);

export function checkName(name: string): void {
  if (name.length < 1 || name.length > NAME_MAX) throw usageError(`Index names are 1–${NAME_MAX} characters`);
}

/** Settings without null values: the SDK reads a null as "not set", so they never count as a change. */
export const withoutNulls = (settings: Doc): Doc => Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== null && v !== undefined));

/** A change set applied to saved settings: a key set to null is removed (AC-12). */
export function applyChanges(saved: Doc, changes: Doc): Doc {
  const out: Doc = { ...saved };
  for (const [k, v] of Object.entries(changes)) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

/** The parameters of a run: the settings, this index's name and clean_index when given. */
export function runParams(name: string, settings: Doc, clean?: boolean): Doc {
  const params: Doc = Object.fromEntries(Object.entries(settings).filter(([k, v]) => k !== "index_name" && v !== null && v !== undefined));
  if (clean !== undefined) params.clean_index = clean;
  params.index_name = name;
  return params;
}

/** Settings as YAML with sorted keys: what `edit` opens and `update --dry-run` compares. */
export function settingsYaml(settings: Doc): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort) : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v;
  return stringify(sort(settings), { lineWidth: 0 });
}

// ---------------------------------------------------------------------------------------------
// Search and check
// ---------------------------------------------------------------------------------------------

export interface SearchHit {
  score?: number;
  source: string;
  text: string;
  raw: unknown;
}

const FOUND_RE = /^Found (\d+) documents? matching the query\s*\n/;

/** No documents: search_index's own sentence, or the older "No documents found by query …". */
export const noHits = (text: string) => /^No documents found/i.test(text.trim());

/** The JSON list a search answered ("Found N documents matching the query\n[…]"); undefined when it is not one. */
export function searchList(result: unknown): unknown[] | undefined {
  if (Array.isArray(result)) return result;
  if (typeof result !== "string") return undefined;
  const text = result.trim();
  const body = FOUND_RE.test(text) ? text.replace(FOUND_RE, "") : text;
  if (!body.startsWith("[")) return undefined;
  try {
    const value = JSON.parse(body) as unknown;
    return Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const oneLine = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v)).replace(/\s+/g, " ").trim();

/**
 * SCORE SOURCE TEXT of one hit (AC-18): SOURCE = where it came from (`metadata.source_info.location`, SDK 0.13),
 * else metadata.source, else its id. Artifact toolkits keep the worker's temp file path in `metadata.source`.
 */
export function searchHit(item: unknown): SearchHit {
  const doc = isObject(item) ? item : {};
  const meta = isObject(doc.metadata) ? doc.metadata : {};
  const info = isObject(meta.source_info) ? meta.source_info : {};
  const source = [info.location, meta.source, info.url, meta.id, info.id].find((v) => typeof v === "string" || typeof v === "number");
  return {
    score: typeof doc.score === "number" ? doc.score : undefined,
    source: source === undefined ? "" : String(source),
    text: oneLine(doc.page_content ?? doc.content ?? doc.text ?? (isObject(item) ? "" : item)),
    raw: item,
  };
}

/** The check report (SDK `index_change_check.build_report`). */
export interface CheckReport {
  status?: string;
  counts?: { added?: number; changed?: number; removed?: number; unchanged?: number; not_indexed?: number };
  warnings?: string[];
  reason?: string;
  [key: string]: unknown;
}

export function checkReport(result: unknown): CheckReport | undefined {
  let value = result;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return isObject(value) && typeof value.status === "string" ? (value as CheckReport) : undefined;
}

/** The lines `indexes check` prints (AC-21). */
export function checkLines(report: CheckReport, toolkit: string, index: string): string[] {
  const c = report.counts ?? {};
  const counts = `${c.added ?? 0} added, ${c.changed ?? 0} changed, ${c.removed ?? 0} removed, ${c.unchanged ?? 0} unchanged`;
  const run = `elitea-cli indexes run ${quoteArg(toolkit)} ${quoteArg(index)}`;
  const head =
    report.status === "up_to_date"
      ? "Up to date"
      : report.status === "add_only"
        ? `New items only: run ${run}`
        : report.status === "needs_clean_reindex"
          ? `Items changed or removed: run ${run} --clean`
          : report.status === "incomplete"
            ? "Could not check every item"
            : `Status: ${report.status}`;
  const lines = [head, `Items: ${counts}${c.not_indexed ? `, ${c.not_indexed} not indexed` : ""}`];
  if (report.reason) lines.push(`Reason: ${report.reason}`);
  for (const w of report.warnings ?? []) lines.push(`Warning: ${w}`);
  return lines;
}
