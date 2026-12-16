import { confirm } from "@inquirer/prompts";
import { parseDocument, unifiedDiff } from "../authoring.js";
import { loadConfig } from "../config.js";
import { ctx } from "../context.js";
import { createTempFile, editFile, removeTempFile } from "../editor.js";
import { AccessDeniedError, EliteaError, type Toolkit, type ToolkitType } from "../elitea.js";
import { CliError, EXIT, needsTerminal, usageError } from "../errors.js";
import {
  CHECK_TOOL,
  FINAL_STATES,
  INDEX_TOOL,
  type IndexMeta,
  type IndexRow,
  type IndexSummary,
  SEARCH_TOOL,
  STEPBACK_TOOL,
  SUMMARY_TOOL,
  applyChanges,
  checkExit,
  checkLines,
  checkName,
  checkReport,
  epochTime,
  findIndex,
  historyOf,
  indexName,
  indexingBlocker,
  isRunning,
  itemCounts,
  itemsLabel,
  noHits,
  parseSets,
  quoteArg,
  runParams,
  savedSettings,
  searchHit,
  searchList,
  settingKeys,
  settingsFromDoc,
  settingsYaml,
  statusLines,
  toolNotSelected,
  unknownKey,
  unknownSettingError,
  withoutNulls,
} from "../indexesCore.js";
import { type OutputFormat, formatTable, parseFormat, printData, printQuiet } from "../output.js";
import { isInteractive } from "../session.js";
import { schemaTools, stable, toolkitName } from "../toolkitsCore.js";
import { readSource } from "./credentials.js";
import { parseTimeout } from "./run.js";
import { type Session, loadToolkit, refusal, session } from "./toolkits.js";
import { withSpinner } from "./common.js";

/**
 * `elitea-cli indexes …` (story #7979): the indexes of a toolkit, from the terminal. No route of
 * its own on EliteA: rows come from `index_meta`, runs, searches and checks are `test_toolkit_tool`
 * calls, settings are saved with `index_config`, a run is stopped with `index_cancel`.
 */

export interface IndexOptions {
  project?: string;
  output?: string;
  json?: boolean;
  yes?: boolean;
  // create / run / update
  file?: string;
  set?: string[] | string;
  clean?: boolean;
  wait?: boolean;
  timeout?: string;
  dryRun?: boolean;
  // status / get
  check?: boolean;
  history?: string;
  // search
  top?: string;
  cutOff?: string;
  filter?: string;
  fullText?: boolean;
  fields?: string;
  stepback?: boolean;
  summary?: boolean;
}

/** `--wait` polls every this many ms (AC-8: progress every 10 s). */
export const POLL_MS = 10_000;
/** Searches and checks are short: the sync mode, as `toolkits test` (seconds). */
const TOOL_TIMEOUT_S = 300;
const HISTORY_DEFAULT = 10;

interface Target {
  s: Session;
  toolkit: Toolkit;
  schema: ToolkitType | undefined;
  /** The toolkit's name, as the messages show it. */
  name: string;
  /** The toolkit as the user typed it, for the commands the messages suggest. */
  ref: string;
}

async function target(query: string, opts: IndexOptions): Promise<Target> {
  const s = await session(opts);
  const { toolkit, schema } = await loadToolkit(s, query);
  return { s, toolkit, schema, name: toolkitName(toolkit), ref: query };
}

/** A toolkit that cannot index → exit 6, nothing sent. */
function requireIndexing(t: Target): void {
  const blocker = indexingBlocker(t.toolkit, t.schema);
  if (blocker) throw new CliError(blocker, EXIT.conflict);
}

function requireTool(t: Target, tool: string): void {
  const missing = toolNotSelected(t.toolkit, tool);
  if (missing) throw new CliError(missing, EXIT.conflict);
}

/** The platform's text, exit by the README table: 400/409/422 → 6, 404 → 5, 403 → 4. */
function platformError(err: unknown): unknown {
  if (err instanceof AccessDeniedError) return err;
  if (err instanceof EliteaError && err.status === 404) return new CliError(err.platform?.text ?? err.message, EXIT.notFound);
  return refusal(err);
}

async function readIndexes(t: Target): Promise<IndexRow[]> {
  try {
    return await t.s.client.listIndexes(t.s.projectId, t.toolkit.id);
  } catch (err) {
    throw platformError(err);
  }
}

async function loadIndex(t: Target, name: string): Promise<IndexRow> {
  return findIndex(await readIndexes(t), name, t.name);
}

const cmd = (t: Target, verb: string, index: string, tail = "") => `elitea-cli indexes ${verb} ${quoteArg(t.ref)} ${quoteArg(index)}${tail}`;

/**
 * A question for a change that cannot be undone (AC-7c): --yes skips it; outside a terminal
 * without --yes → exit 2 and nothing is sent.
 */
async function ask(question: string, refusal: string, opts: IndexOptions): Promise<boolean> {
  if (opts.yes || ctx.yes) return true;
  if (!isInteractive()) throw new CliError(`Refusing to ${refusal} without --yes in a non-interactive shell`, EXIT.usage);
  return confirm({ message: question, default: false });
}

const jsonRow = (t: Target, row: IndexRow) => ({ ...row, cli: { toolkit: { id: t.toolkit.id, name: t.name }, index: indexName(row) } });

// ---------------------------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------------------------

interface ListRow {
  toolkit?: { id: number; name: string };
  id: string;
  name: string;
  state: string;
  stale: boolean;
  indexed: number | null;
  total: number | null;
  updated_on: number | null;
  scheduled: boolean | null;
}

function listRows(rows: IndexRow[], summary: IndexSummary[] | undefined, toolkit?: Toolkit): ListRow[] {
  const scheduled = new Map((summary ?? []).map((r) => [r.name, r.scheduled]));
  return rows.map((r) => ({
    ...(toolkit ? { toolkit: { id: toolkit.id, name: toolkitName(toolkit) } } : {}),
    id: r.id,
    name: indexName(r),
    state: r.metadata?.state ?? "unknown",
    stale: Boolean(r.stale && isRunning(r)),
    indexed: typeof r.metadata?.indexed === "number" ? r.metadata.indexed : null,
    total: itemCounts(r.metadata ?? {}).total ?? null,
    updated_on: typeof r.metadata?.updated_on === "number" ? r.metadata.updated_on : null,
    scheduled: summary ? (scheduled.get(indexName(r)) ?? false) : null,
  }));
}

function printList(rows: ListRow[], format: OutputFormat, withToolkit: boolean): void {
  if (format !== "text") return printData(format, rows);
  const header = [...(withToolkit ? ["TOOLKIT"] : []), "NAME", "STATE", "INDEXED", "UPDATED", "SCHEDULED"];
  const cells = rows.map((r) => [
    ...(withToolkit ? [r.toolkit?.name ?? ""] : []),
    r.name,
    `${r.state}${r.stale ? " (stale)" : ""}`,
    itemsLabel({ indexed: r.indexed, total: r.total }),
    epochTime(r.updated_on),
    r.scheduled === null ? "?" : r.scheduled ? "yes" : "no",
  ]);
  for (const line of formatTable(header, cells, Number.MAX_SAFE_INTEGER)) console.log(line);
}

/** Both reads of one toolkit: the rows, and the short list (the only one that says what is scheduled). */
async function readBoth(t: Pick<Target, "s" | "toolkit">): Promise<{ rows: IndexRow[]; summary?: IndexSummary[] }> {
  const [rows, summary] = await Promise.all([
    t.s.client.listIndexes(t.s.projectId, t.toolkit.id),
    t.s.client.indexSummary(t.s.projectId, t.toolkit.id).catch(() => undefined),
  ]);
  return { rows, summary };
}

/** `indexes list [toolkit]` (AC-1, AC-2). */
export async function listCommand(query: string | undefined, opts: IndexOptions): Promise<number> {
  const format = parseFormat(opts, true);
  if (query !== undefined) {
    const t = await target(query, opts);
    requireIndexing(t);
    let read: Awaited<ReturnType<typeof readBoth>>;
    try {
      read = await readBoth(t);
    } catch (err) {
      throw platformError(err);
    }
    const rows = listRows(read.rows, read.summary);
    if (rows.length === 0 && format === "text") {
      console.error(`No indexes in ${t.name}`);
      return EXIT.ok;
    }
    printList(rows, format, false);
    return EXIT.ok;
  }
  // AC-2: every toolkit whose type indexes; toolkits without PGVector settings are skipped.
  const s = await session(opts);
  const types = await s.types();
  const candidates = (await s.toolkits()).filter((tk) => schemaTools(types[tk.type]).some((tool) => tool.name === INDEX_TOOL));
  let failed = false;
  const results = await Promise.all(
    candidates.map(async (toolkit) => {
      try {
        const read = await readBoth({ s, toolkit });
        return listRows(read.rows, read.summary, toolkit);
      } catch (err) {
        const text = err instanceof EliteaError ? (err.platform?.text ?? err.message) : (err as Error).message;
        if (/pgvector configuration is missing|embedding model/i.test(text)) return [];
        failed = true;
        console.error(`${toolkitName(toolkit)}: indexes not read (${text})`);
        return [];
      }
    }),
  );
  const rows = results.flat();
  if (rows.length === 0 && format === "text") console.error(`No indexes in project ${s.projectId}`);
  else printList(rows, format, true);
  return failed ? EXIT.general : EXIT.ok;
}

// ---------------------------------------------------------------------------------------------
// status, get
// ---------------------------------------------------------------------------------------------

/** `indexes status <toolkit> <index> [--check]` (AC-3, AC-3a, AC-3b). */
export async function statusCommand(query: string, index: string, opts: IndexOptions): Promise<number> {
  const format = parseFormat(opts, true);
  const t = await target(query, opts);
  requireIndexing(t);
  const row = await loadIndex(t, index);
  if (format !== "text") printData(format, jsonRow(t, row));
  else for (const line of statusLines(row, t.name, t.ref)) console.log(line);
  return opts.check ? checkExit(row) : EXIT.ok;
}

function historyLimit(value: string | undefined): number {
  if (value === undefined) return HISTORY_DEFAULT;
  if (value === "all") return Number.POSITIVE_INFINITY;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw usageError(`--history takes a number of entries or "all", got "${value}"`);
  return n;
}

/** One history entry on one line; its error or report by its first line (-o yaml has all of it). */
const historyLine = (h: IndexMeta) =>
  [epochTime(h.updated_on), h.state ?? "", itemsLabel(h), h.initiator ? `by ${h.initiator}` : "", h.error ? `${h.state === "failed" ? "error" : "report"}: ${String(h.error).trim().split("\n")[0]}` : ""]
    .filter(Boolean)
    .join("  ");

/** `indexes get <toolkit> <index> [--history n|all]` (AC-4). */
export async function getCommand(query: string, index: string, opts: IndexOptions): Promise<number> {
  const format = parseFormat(opts, true);
  const limit = historyLimit(opts.history);
  const t = await target(query, opts);
  requireIndexing(t);
  let read: Awaited<ReturnType<typeof readBoth>>;
  try {
    read = await readBoth(t);
  } catch (err) {
    throw platformError(err);
  }
  const row = findIndex(read.rows, index, t.name);
  const scheduled = read.summary?.find((r) => r.name === index)?.scheduled;
  if (format !== "text") {
    const history = historyOf(row.metadata);
    const shown = Number.isFinite(limit) ? history.slice(0, limit).reverse() : history.reverse();
    printData(format, { ...jsonRow(t, { ...row, metadata: { ...row.metadata, history: shown } }), scheduled: scheduled ?? null });
    return EXIT.ok;
  }
  for (const line of statusLines(row, t.name, t.ref)) console.log(line);
  console.log(`Scheduled: ${scheduled === undefined ? "?" : scheduled ? "yes" : "no"}`);
  const last = row.last_successful_run;
  console.log(`Last successful run: ${last ? `${epochTime(last.updated_on)}${typeof last.indexed === "number" ? ` (${last.indexed} items)` : ""}` : "never"}`);
  if (row.metadata.initiator) console.log(`Started by: ${row.metadata.initiator}`);
  const settings = savedSettings(row.metadata);
  if (settings) {
    console.log("Settings:");
    for (const line of settingsYaml(settings).trimEnd().split("\n")) console.log(`  ${line}`);
  } else {
    console.log("Settings: none saved");
  }
  const history = historyOf(row.metadata);
  const shown = history.slice(0, limit);
  console.log(`History (${shown.length} of ${history.length}, newest first):`);
  for (const h of shown) console.log(`  ${historyLine(h)}`);
  return EXIT.ok;
}

// ---------------------------------------------------------------------------------------------
// create, run, --wait
// ---------------------------------------------------------------------------------------------

/** Settings from -f and --set; `name` is the index the file names, if it names one. */
async function settingsInput(opts: IndexOptions): Promise<{ settings: Record<string, unknown>; name?: string; given: boolean }> {
  let settings: Record<string, unknown> = {};
  let name: string | undefined;
  if (opts.file !== undefined) {
    const { text, source } = await readSource(opts.file);
    ({ settings, name } = settingsFromDoc(parseDocument(text, source)));
  }
  const sets = parseSets(opts.set);
  return { settings: { ...settings, ...sets }, name, given: opts.file !== undefined || Object.keys(sets).length > 0 };
}

function checkKeys(t: Target, settings: Record<string, unknown>): void {
  const keys = settingKeys(t.schema);
  const bad = unknownKey(settings, keys);
  if (bad !== undefined) throw unknownSettingError(bad, t.name, keys!);
}

async function waitTimeout(opts: IndexOptions): Promise<number> {
  return parseTimeout(opts.timeout, (await loadConfig()).settings.timeout);
}

/** POST test_toolkit_tool index_data, async. A run already going → the platform's text and how to stop it (AC-10). */
async function startRun(t: Target, index: string, params: Record<string, unknown>): Promise<string> {
  let answer: { task_id?: string };
  try {
    answer = await t.s.client.startToolkitTool(t.s.projectId, t.toolkit, INDEX_TOOL, params);
  } catch (err) {
    const text = err instanceof EliteaError ? (err.platform?.text ?? "") : "";
    if (err instanceof EliteaError && !(err instanceof AccessDeniedError) && /already in progress|was in progress/i.test(text)) {
      throw new CliError(`${text}\nStop it with ${cmd(t, "stop", index)}`, EXIT.conflict);
    }
    throw platformError(err);
  }
  if (!answer?.task_id) throw new CliError(`EliteA did not start indexing '${index}' (no task id in its answer)`, EXIT.general);
  return answer.task_id;
}

/** After the start: the sentence, or the task id (-q), or `{task_id, toolkit, index}`; then --wait. */
async function afterStart(t: Target, index: string, taskId: string, sentence: string, opts: IndexOptions, timeout: number, restoreClean: boolean): Promise<number> {
  const format = parseFormat(opts, true);
  if (!opts.wait) {
    if (printQuiet(taskId)) return EXIT.ok;
    if (format !== "text") printData(format, { task_id: taskId, toolkit: { id: t.toolkit.id, name: t.name }, index });
    else console.log(sentence);
    if (restoreClean) console.error(`EliteA saved clean_index: true with this run, so scheduled runs re-index every item too; set it back with ${cmd(t, "update", index)} -f (clean_index: false) when the run ends`);
    return EXIT.ok;
  }
  console.error(sentence);
  return waitForRun(t, index, taskId, timeout, format, restoreClean);
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });

/** True when the task is gone: a final status, or a task the node no longer knows. */
async function taskEnded(t: Target, taskId: string): Promise<boolean> {
  try {
    const task = await t.s.client.getTask(t.s.projectId, taskId);
    return typeof task?.status === "string" && !["pending", "running"].includes(task.status);
  } catch (err) {
    return err instanceof EliteaError && err.status === 400 && /unknown task/i.test(err.platform?.text ?? "");
  }
}

const progressLine = (index: string, m: IndexMeta) => {
  const c = itemCounts(m);
  return `${index}: ${c.total === undefined ? c.indexed : `${c.indexed}/${c.total}`} items`;
};

/**
 * `--wait` (AC-8…AC-11): poll the row every 10 s until this run (the row's task id is the one
 * started) ends. A run whose task ended, or that is stale, on two polls in a row stopped without
 * finishing. Over --timeout → exit 8 and the run goes on; Ctrl-C → exit 130 and the run goes on.
 */
async function waitForRun(t: Target, index: string, taskId: string, timeoutMin: number, format: OutputFormat, restoreClean: boolean): Promise<number> {
  const deadline = Date.now() + timeoutMin * 60_000;
  const abort = new AbortController();
  const onSigint = () => abort.abort();
  process.once("SIGINT", onSigint);
  let ended = 0;
  let stale = 0;
  let row: IndexRow;
  try {
    for (;;) {
      const rows = await readIndexes(t);
      const found = rows.find((r) => indexName(r) === index);
      if (!found) throw new CliError(`Index '${index}' was deleted while it was indexing`, EXIT.general);
      row = found;
      const ours = row.metadata?.task_id === taskId;
      if (ours && FINAL_STATES.has(row.metadata.state ?? "")) break;
      ended = (await taskEnded(t, taskId)) ? ended + 1 : 0;
      stale = ours && row.stale ? stale + 1 : 0;
      if (ended >= 2 || stale >= 2) {
        if (format !== "text") printData(format, jsonRow(t, row));
        console.error(
          ours
            ? `The indexing run stopped without finishing; see ${cmd(t, "status", index)}`
            : `Another run of '${index}' took over the index; see ${cmd(t, "status", index)}`,
        );
        return EXIT.general;
      }
      if (!ctx.quiet) console.error(progressLine(index, row.metadata ?? {}));
      if (Date.now() >= deadline) {
        if (format !== "text") printData(format, jsonRow(t, row));
        console.error(`Indexing goes on in EliteA; see ${cmd(t, "status", index)}`);
        return EXIT.timeout;
      }
      await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), abort.signal);
      if (abort.signal.aborted) {
        console.error(`Stopped waiting; indexing goes on in EliteA; see ${cmd(t, "status", index)}`);
        return EXIT.interrupted;
      }
    }
  } finally {
    process.off("SIGINT", onSigint);
  }
  if (format !== "text") printData(format, jsonRow(t, row));
  else for (const line of statusLines(row, t.name, t.ref)) console.log(line);
  if (restoreClean) await setCleanBack(t, index, row);
  const state = row.metadata.state;
  if (state === "partly_indexed") console.error(`Some items were not indexed; see ${cmd(t, "get", index)}`);
  return state === "completed" || state === "partly_indexed" ? EXIT.ok : EXIT.general;
}

/** `run --clean --wait`: EliteA saved `clean_index: true` with the run; scheduled runs must not inherit it. */
async function setCleanBack(t: Target, index: string, row: IndexRow): Promise<void> {
  const settings = savedSettings(row.metadata);
  if (!settings || settings.clean_index !== true) return;
  try {
    await t.s.client.saveIndexSettings(t.s.projectId, t.toolkit.id, index, { ...settings, clean_index: false });
    console.error("Saved settings: clean_index set back to false");
  } catch (err) {
    const text = err instanceof EliteaError ? (err.platform?.text ?? err.message) : (err as Error).message;
    console.error(`Could not set clean_index back to false (${text}); scheduled runs re-index every item until you do: ${cmd(t, "update", index)} -f`);
  }
}

/** `indexes create <toolkit> <index> [-f file] [--set k=v] [--wait]` (AC-5, AC-6, AC-8, AC-9). */
export async function createCommand(query: string, index: string, opts: IndexOptions): Promise<number> {
  parseFormat(opts, true);
  checkName(index);
  const timeout = opts.wait || opts.timeout !== undefined ? await waitTimeout(opts) : 0;
  const input = await settingsInput(opts);
  if (input.name !== undefined && input.name !== index) throw usageError(`The settings file is for index '${input.name}'; the command names '${index}'`);
  const t = await target(query, opts);
  requireIndexing(t);
  requireTool(t, INDEX_TOOL);
  checkKeys(t, input.settings);
  const rows = await readIndexes(t);
  if (rows.some((r) => indexName(r) === index)) throw new CliError(`Index '${index}' already exists; use ${cmd(t, "run", index)}`, EXIT.conflict);
  const taskId = await startRun(t, index, runParams(index, input.settings));
  return afterStart(t, index, taskId, `Started indexing '${index}' in ${t.name}`, opts, timeout, false);
}

/** `indexes run <toolkit> <index> [--clean] [-f file] [--set k=v] [--wait]` (AC-7…AC-11). */
export async function runCommand(query: string, index: string, opts: IndexOptions): Promise<number> {
  parseFormat(opts, true);
  const timeout = opts.wait || opts.timeout !== undefined ? await waitTimeout(opts) : 0;
  const input = await settingsInput(opts);
  if (input.name !== undefined && input.name !== index) throw usageError("An index cannot be renamed");
  const t = await target(query, opts);
  requireIndexing(t);
  requireTool(t, INDEX_TOOL);
  const row = await loadIndex(t, index);
  const saved = savedSettings(row.metadata);
  if (!saved && !input.given) {
    throw new CliError(`'${index}' has no saved settings; run it with -f or save them with ${cmd(t, "update", index)} -f`, EXIT.conflict);
  }
  checkKeys(t, input.settings);
  // AC-7b: a saved key the type no longer takes (one set to null with --set is dropped first).
  const settings = applyChanges(saved ?? {}, input.settings);
  const stale = unknownKey(settings, settingKeys(t.schema));
  if (stale !== undefined) throw new CliError(`Saved setting '${stale}' is not known to ${t.name}; fix it with ${cmd(t, "edit", index)}`, EXIT.conflict);
  if (opts.clean && !(await ask(`Re-index every item of '${index}' from the source?`, `re-index every item of '${index}'`, opts))) return EXIT.ok;
  const restoreClean = Boolean(opts.clean) && settings.clean_index !== true;
  const taskId = await startRun(t, index, runParams(index, settings, Boolean(opts.clean)));
  if (input.given) console.error("EliteA keeps these settings as the index's saved settings");
  return afterStart(t, index, taskId, `Started re-indexing '${index}'`, opts, timeout, restoreClean);
}

// ---------------------------------------------------------------------------------------------
// update, edit
// ---------------------------------------------------------------------------------------------

/** Compare, then save only a change (AC-12, AC-13); --dry-run prints the diff instead. */
async function saveSettings(t: Target, index: string, saved: Record<string, unknown>, next: Record<string, unknown>, opts: IndexOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const strip = (s: Record<string, unknown>) => withoutNulls(Object.fromEntries(Object.entries(s).filter(([k]) => k !== "index_name")));
  const before = strip(saved);
  const after = strip(next);
  if (stable(before) === stable(after)) {
    if (format !== "text") printData(format, { changed: false, index, settings: before });
    else console.log("No changes");
    return;
  }
  if (opts.dryRun) {
    const diff = unifiedDiff(settingsYaml(before), settingsYaml(after), `${index} (saved)`, `${index} (file)`);
    if (format !== "text") printData(format, { changed: true, dry_run: true, index, diff });
    else process.stdout.write(diff.endsWith("\n") ? diff : `${diff}\n`);
    return;
  }
  let answer: { configuration?: Record<string, unknown> };
  try {
    answer = await t.s.client.saveIndexSettings(t.s.projectId, t.toolkit.id, index, { ...after, index_name: index });
  } catch (err) {
    throw platformError(err);
  }
  if (format !== "text") printData(format, { changed: true, index, settings: answer?.configuration ?? after });
  else console.log(`Saved settings of '${index}'; the next run uses them`);
}

/** `indexes update <toolkit> <index> -f <file|->  [--dry-run]` (AC-12, AC-13). */
export async function updateCommand(query: string, index: string, opts: IndexOptions): Promise<void> {
  parseFormat(opts, true);
  if (opts.file === undefined) throw usageError("Give the settings with -f <file> (- reads stdin); `indexes get -o yaml` prints them");
  const input = await settingsInput(opts);
  if (input.name !== undefined && input.name !== index) throw usageError("An index cannot be renamed");
  const t = await target(query, opts);
  requireIndexing(t);
  checkKeys(t, input.settings);
  const row = await loadIndex(t, index);
  const saved = savedSettings(row.metadata) ?? {};
  await saveSettings(t, index, saved, applyChanges(saved, input.settings), opts);
}

/** `indexes edit <toolkit> <index>` (AC-14): the saved settings in $VISUAL/$EDITOR; a key deleted there is removed. */
export async function editCommand(query: string, index: string, opts: IndexOptions, run?: (path: string) => Promise<number>): Promise<void> {
  parseFormat(opts, true);
  if (!isInteractive()) throw needsTerminal("edit", `use elitea-cli indexes update ${quoteArg(query)} ${quoteArg(index)} -f <file>`);
  const t = await target(query, opts);
  requireIndexing(t);
  const row = await loadIndex(t, index);
  const saved = savedSettings(row.metadata) ?? {};
  const shown = Object.fromEntries(Object.entries(saved).filter(([k]) => k !== "index_name"));
  const header = `# Settings of index '${index}' of ${t.name}. Save and close to apply; a deleted key is removed.\n`;
  const path = await createTempFile(`${index.replace(/[^\w.-]/g, "_")}.yaml`, header + settingsYaml(shown));
  let text: string;
  try {
    text = await editFile(path, run);
  } finally {
    await removeTempFile(path);
  }
  const edited = text.replace(/^#.*\n/gm, "").trim() ? parseDocument(text, "the edited settings") : {};
  const { settings, name } = settingsFromDoc(edited);
  if (name !== undefined && name !== index) throw usageError("An index cannot be renamed");
  checkKeys(t, settings);
  const removed = Object.fromEntries(Object.keys(shown).filter((k) => !(k in settings)).map((k) => [k, null]));
  await saveSettings(t, index, saved, applyChanges(saved, { ...removed, ...settings }), opts);
}

// ---------------------------------------------------------------------------------------------
// stop, delete
// ---------------------------------------------------------------------------------------------

/** Stops the run of a row; true when it was stopped, false when it had already stopped. */
async function stopRun(t: Target, row: IndexRow): Promise<boolean> {
  const answer = await t.s.client.stopIndex(t.s.projectId, t.toolkit.id, indexName(row), row.metadata.task_id ?? null);
  return answer?.cancelled === true;
}

/** `indexes stop <toolkit> <index>` (AC-15). */
export async function stopCommand(query: string, index: string, opts: IndexOptions): Promise<void> {
  const t = await target(query, opts);
  requireIndexing(t);
  const row = await loadIndex(t, index);
  if (!isRunning(row)) {
    console.log(`'${index}' is not running`);
    return;
  }
  if (!(await ask(`Stop indexing '${index}'? Items indexed in this run are removed; earlier data stays.`, `stop indexing '${index}'`, opts))) return;
  let stopped: boolean;
  try {
    stopped = await stopRun(t, row);
  } catch (err) {
    throw platformError(err);
  }
  console.log(stopped ? `Stopped '${index}'` : `'${index}' had already stopped`);
}

/** `indexes delete <toolkit> <index>` (AC-16, AC-17). */
export async function deleteCommand(query: string, index: string, opts: IndexOptions): Promise<void> {
  const t = await target(query, opts);
  requireIndexing(t);
  const row = await loadIndex(t, index);
  if (isRunning(row)) {
    if (!(await ask(`'${index}' is running. Stop it and delete?`, `stop and delete index '${index}'`, opts))) return;
    try {
      if (await stopRun(t, row)) console.error(`Stopped '${index}'`);
    } catch (err) {
      const said = platformError(err);
      throw new CliError(`Could not stop '${index}'; nothing was deleted\n${(said as Error).message}`, said instanceof CliError ? said.exitCode : EXIT.conflict);
    }
  } else if (!(await ask(`Delete index '${index}' of ${t.name} with all its data? Its schedule is deleted too.`, `delete index '${index}'`, opts))) {
    return;
  }
  try {
    await t.s.client.deleteIndex(t.s.projectId, t.toolkit.id, row.id);
  } catch (err) {
    throw platformError(err);
  }
  if (!printQuiet(row.id)) console.log(`Deleted '${index}'`);
}

// ---------------------------------------------------------------------------------------------
// search, check
// ---------------------------------------------------------------------------------------------

/** One tool call in the sync mode; the tool's own error → exit 6 with its text. */
async function callTool(t: Target, tool: string, params: Record<string, unknown>, label: string): Promise<unknown> {
  let answer: Awaited<ReturnType<typeof t.s.client.testToolkitTool>>;
  try {
    answer = await withSpinner(label, t.s.client.testToolkitTool(t.s.projectId, t.toolkit, tool, params, TOOL_TIMEOUT_S));
  } catch (err) {
    if (err instanceof EliteaError && err.status === 400 && /^timeout$/i.test(err.platform?.text ?? "")) {
      throw new CliError(`${tool} did not finish in ${TOOL_TIMEOUT_S} s; it was stopped`, EXIT.timeout);
    }
    throw platformError(err);
  }
  const result = answer?.result ?? {};
  if (result.success === false || result.error) throw new CliError(String(result.error || `${tool} failed without a message`), EXIT.conflict);
  return result.result;
}

function searchParams(query: string, index: string, opts: IndexOptions): Record<string, unknown> {
  if (opts.stepback && opts.summary) throw usageError("--stepback and --summary cannot be used together");
  if (opts.fields !== undefined && (opts.stepback || opts.summary)) throw usageError("--fields works only with the plain search (not --stepback or --summary)");
  const params: Record<string, unknown> = { query, index_name: index };
  if (opts.top !== undefined) {
    const n = Number(opts.top);
    if (!Number.isInteger(n) || n < 1) throw usageError(`--top must be a whole number of 1 or more, got "${opts.top}"`);
    params.search_top = n;
  }
  if (opts.cutOff !== undefined) {
    const n = Number(opts.cutOff);
    if (opts.cutOff.trim() === "" || !Number.isFinite(n) || n < 0 || n > 1) throw usageError(`--cut-off must be from 0 to 1, got "${opts.cutOff}"`);
    params.cut_off = n;
  }
  if (opts.filter !== undefined) {
    let value: unknown;
    try {
      value = JSON.parse(opts.filter);
    } catch {
      value = undefined;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw usageError("--filter must be a JSON object");
    params.filter = value;
  }
  if (opts.fullText) params.full_text_search = { enabled: true };
  if (opts.fields !== undefined) {
    const fields = opts.fields.split(",").map((f) => f.trim()).filter(Boolean);
    if (!fields.length) throw usageError("--fields takes field names separated by commas, e.g. --fields page_content,metadata.source");
    params.output_fields = fields;
  }
  return params;
}

/** `indexes search <toolkit> [index] <query>` (AC-18…AC-20). */
export async function searchCommand(query: string, indexOrQuery: string, maybeQuery: string | undefined, opts: IndexOptions): Promise<number> {
  const format = parseFormat(opts, true);
  const index = maybeQuery === undefined ? "" : indexOrQuery;
  const text = maybeQuery ?? indexOrQuery;
  if (!text.trim()) throw usageError("Give the search text");
  const params = searchParams(text, index, opts);
  const tool = opts.summary ? SUMMARY_TOOL : opts.stepback ? STEPBACK_TOOL : SEARCH_TOOL;
  const t = await target(query, opts);
  requireIndexing(t);
  requireTool(t, tool);
  if (index) await loadIndex(t, index);
  const result = await callTool(t, tool, params, opts.summary ? "Searching and summarizing" : "Searching");
  if (opts.summary) {
    if (format !== "text") printData(format, { answer: result ?? null });
    else {
      const out = typeof result === "string" ? result : JSON.stringify(result, null, 2);
      process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
    }
    return EXIT.ok;
  }
  if (typeof result === "string" && noHits(result)) {
    if (format !== "text") printData(format, []);
    else console.log("No documents found");
    return EXIT.ok;
  }
  const list = searchList(result);
  if (!list) {
    if (format !== "text") printData(format, result ?? null);
    else {
      const out = typeof result === "string" ? result : JSON.stringify(result, null, 2);
      process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
    }
    console.error("Could not read the results as a list");
    return EXIT.ok;
  }
  if (format !== "text") {
    printData(format, list);
    return EXIT.ok;
  }
  if (list.length === 0) {
    console.log("No documents found");
    return EXIT.ok;
  }
  const hits = list.map(searchHit);
  const cells = hits.map((h) => [h.score === undefined ? "" : h.score.toFixed(3), h.source, h.text]);
  for (const line of formatTable(["SCORE", "SOURCE", "TEXT"], cells, process.stdout.columns)) console.log(line);
  return EXIT.ok;
}

/** `indexes check <toolkit> <index>` (AC-21). */
export async function checkCommand(query: string, index: string, opts: IndexOptions): Promise<number> {
  const format = parseFormat(opts, true);
  const t = await target(query, opts);
  requireIndexing(t);
  if (t.schema && !schemaTools(t.schema).some((tool) => tool.name === CHECK_TOOL)) throw new CliError("This toolkit cannot check an index for changes.", EXIT.conflict);
  requireTool(t, CHECK_TOOL);
  await loadIndex(t, index);
  const result = await callTool(t, CHECK_TOOL, { index_name: index }, "Checking");
  const report = checkReport(result);
  if (format !== "text") {
    printData(format, report ?? result ?? null);
    return EXIT.ok;
  }
  if (!report) {
    const out = typeof result === "string" ? result : JSON.stringify(result, null, 2);
    process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
    console.error("Could not read the check report");
    return EXIT.ok;
  }
  for (const line of checkLines(report, t.ref, index)) console.log(line);
  return EXIT.ok;
}

