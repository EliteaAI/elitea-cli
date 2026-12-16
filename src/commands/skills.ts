import { confirm, search } from "@inquirer/prompts";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseDocument, stableJson, unifiedDiff } from "../authoring.js";
import { loadConfig } from "../config.js";
import { ctx } from "../context.js";
import { createTempFile, editFile, removeTempFile } from "../editor.js";
import {
  type AgentVersionSummary,
  type EliteaClient,
  EliteaError,
  type EliteaSkill,
  type EliteaSkillDetails,
  type SkillRunResponse,
  type SkillVersion,
} from "../elitea.js";
import { CliError, EXIT, needsTerminal, notFoundError, usageError } from "../errors.js";
import { readStdin } from "../interaction.js";
import { findModel } from "../models.js";
import { type OutputFormat, type Column, formatTable, parseFormat, printData, printQuiet, render } from "../output.js";
import { findAgents } from "../resolve.js";
import { isInteractive } from "../session.js";
import {
  type SkillChanges,
  diffViews,
  fileVersionName,
  hasChanges,
  runAnswer,
  skillChanges,
  skillCreateBody,
  skillEditorText,
  tagNames,
  versionView,
} from "../skillsCore.js";
import { FOLDERS_DOWN } from "../foldersCore.js";
import { parseLimit } from "./agents.js";
import { folderColumn, idsOf, inFolder, keepRows } from "./folders.js";
import { projectSession, withSpinner } from "./common.js";
import { parseTimeout, readInput } from "./run.js";

/**
 * `skills …` (story #7932): the agent commands for skills — list, get, versions, run, create,
 * update, edit, version create|default and delete — on elitea_core's skill API.
 */

type Doc = Record<string, unknown>;

export interface SkillOptions {
  search?: string;
  tag?: string[];
  status?: string[];
  mine?: boolean;
  limit?: string;
  inFolder?: string;
  skillVersion?: string;
  file?: string;
  model?: string;
  timeout?: string;
  from?: string;
  dryRun?: boolean;
  yes?: boolean;
  project?: string;
  output?: string;
  json?: boolean;
}

/** Version statuses `skills list --status` takes (the platform's PublishStatus values). */
export const SKILL_STATUSES = ["draft", "published", "on_moderation", "rejected", "user_approval", "unpublished", "embedded"] as const;

export const RUN_HELP = "Runs the skill alone: its instructions are the system prompt; no tools are available.";
const NEW_VERSION_HINT = "Create a new version with `elitea-cli skills version create`";

// ---------------------------------------------------------------------------------------------
// naming
// ---------------------------------------------------------------------------------------------

async function pickSkill(skills: EliteaSkill[]): Promise<EliteaSkill> {
  return search<EliteaSkill>({
    message: "Skill",
    pageSize: 12,
    source: (term) => {
      const t = (term ?? "").toLowerCase();
      return skills
        .filter((s) => !t || s.name.toLowerCase().includes(t) || String(s.id) === t)
        .map((s) => ({ name: `${s.name}  (${s.id})`, value: s, description: s.description ?? undefined }));
    },
  });
}

/** One skill by id, exact name, name in any case or a unique part of it; else exit 5. No name: the picker. */
export async function resolveSkill(client: EliteaClient, projectId: number, query: string | undefined, usage: string): Promise<EliteaSkill> {
  const skills = await client.listSkills(projectId);
  if (skills.length === 0) throw notFoundError(`No skills in project ${projectId}`);
  if (query === undefined) {
    if (!isInteractive()) throw needsTerminal("The skill picker", `name the skill: ${usage}`);
    return pickSkill(skills);
  }
  const hits = findAgents(skills, query);
  if (hits.length !== 1) {
    const hint = hits.length > 1 ? `matches several: ${hits.map((s) => `${s.name} (${s.id})`).join(", ")}` : "not found";
    throw notFoundError(`Skill "${query}" ${hint} — run \`elitea-cli skills list\``);
  }
  return hits[0]!;
}

/** The default version as EliteA picks it: meta.default_version_id, else base, else the oldest. */
export function defaultVersion(details: EliteaSkillDetails): AgentVersionSummary | undefined {
  const byId = details.versions.find((v) => v.id === details.default_version_id);
  if (byId) return byId;
  const base = details.versions.find((v) => v.name === "base");
  if (base) return base;
  return [...details.versions].sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")))[0];
}

/** A version by name or id; the default version without one. */
export function resolveSkillVersion(details: EliteaSkillDetails, version?: string): AgentVersionSummary {
  if (version === undefined) {
    const match = defaultVersion(details);
    if (!match) throw notFoundError(`Skill "${details.name}" has no versions`);
    return match;
  }
  const byName = details.versions.find((v) => v.name === version);
  const byId = details.versions.find((v) => String(v.id) === version.trim());
  // #7930: "3" naming version 3 and another version called "3" is ambiguous, not a silent pick.
  if (byName && byId && byName !== byId) {
    throw notFoundError(`Version "${version}" of skill "${details.name}" matches several: ${byId.name} (id ${byId.id}), ${byName.name} (id ${byName.id}) — pass '${byId.name}' or '${byName.id}' instead`);
  }
  const match = byName ?? byId;
  if (!match) throw notFoundError(`Skill "${details.name}" has no version "${version}". Versions: ${details.versions.map((v) => v.name).join(", ")}`);
  return match;
}

/** The skill, the version named by `--skill-version` (else the default) and that version in full. */
export async function target(query: string | undefined, opts: SkillOptions, verb: string) {
  const { client, projectId, baseUrl } = await projectSession(opts.project);
  const skill = await resolveSkill(client, projectId, query, `elitea-cli skills ${verb} <skill>`);
  const first = await client.getSkill(projectId, skill.id);
  const summary = resolveSkillVersion(first, opts.skillVersion);
  const details = first.version_details?.id === summary.id ? first : await client.getSkill(projectId, skill.id, summary.id);
  const version = details.version_details;
  if (!version) throw notFoundError(`Skill "${details.name}" has no version "${summary.name}"`);
  return { client, projectId, baseUrl, details, summary, version };
}

const where = (details: { name: string }, version: { name: string }) => `${details.name}/${version.name}`;

/** sha256 of what a file compares (instructions, tags, run settings): the "what you opened" mark (AC-18). */
export function versionSha(v: Pick<SkillVersion, "instructions" | "tags" | "run_settings">): string {
  return createHash("sha256").update(stableJson(versionView(v))).digest("hex");
}

/** sha256 of the skill's description when it was read: a file's old description must not undo a newer one. */
export const descriptionSha = (description: string | null | undefined) => createHash("sha256").update(description ?? "").digest("hex");

/** What the file (or the editor) was made from; undefined parts are not checked. */
interface ReadMark {
  version?: string;
  description?: string;
}

// ---------------------------------------------------------------------------------------------
// list / get / versions
// ---------------------------------------------------------------------------------------------

function parseSkillStatuses(values: string[] | undefined): string[] | undefined {
  if (!values?.length) return undefined;
  const statuses = values.flatMap((v) => v.split(",")).map((v) => v.trim());
  const bad = statuses.find((s) => !(SKILL_STATUSES as readonly string[]).includes(s));
  if (bad !== undefined) throw usageError(`Unknown status '${bad}'. Use one of: ${SKILL_STATUSES.join(", ")}`);
  return statuses;
}

/** Tag names → ids (AC-2a); the tags endpoint covers skill tags too. Unknown → exit 5. */
async function skillTagIds(client: EliteaClient, projectId: number, names: string[] | undefined): Promise<number[] | undefined> {
  if (!names?.length) return undefined;
  const tags = await client.listTags(projectId);
  return names.map((name) => {
    const tag = tags.find((t) => t.name === name) ?? tags.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (!tag) throw notFoundError(`No tag named '${name}' in this project`);
    return tag.id;
  });
}

const oneLine = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/** ID NAME PUBLISHED TAGS DESCRIPTION, then FOLDER (#7997 AC-5): DESCRIPTION is the one cut to fit. */
const listColumns = (folder: (row: unknown) => string): Column<EliteaSkill>[] => [
  { header: "ID", value: (s) => s.id },
  { header: "NAME", value: (s) => s.name },
  { header: "PUBLISHED", value: (s) => (s.has_published_version ? "yes" : "no") },
  { header: "TAGS", value: (s) => tagNames(s.tags).map((t) => t.name).join(",") },
  { header: "DESCRIPTION", value: (s) => oneLine(s.description), flex: true },
  { header: "FOLDER", value: folder },
];

/** `skills` / `skills list` (AC-1, AC-2, AC-2a; #7997 AC-5, AC-6). */
export async function listSkillsCommand(opts: SkillOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const statuses = parseSkillStatuses(opts.status);
  const maxTotal = parseLimit(opts.limit);
  const { client, projectId } = await projectSession(opts.project);
  const filter = await inFolder(client, projectId, ["skill"], opts.inFolder);
  const tagIds = await skillTagIds(client, projectId, opts.tag);
  const authorId = opts.mine ? (await client.getUser()).id : undefined;
  const [listed, column] = await Promise.all([
    client.listSkills(projectId, { query: opts.search, tagIds, statuses, authorId, maxTotal: filter?.none ? undefined : maxTotal, ids: idsOf(filter) }),
    format === "text" ? folderColumn(client, projectId, "skill") : Promise.resolve(undefined),
  ]);
  const kept = keepRows(listed, filter);
  const skills = filter?.none && maxTotal !== undefined ? kept.slice(0, maxTotal) : kept;
  if (column?.down && skills.length) console.error(FOLDERS_DOWN);
  render(skills, listColumns(column?.cell ?? (() => "")), format, "skills");
}

const listOrNone = (items: string[]) => (items.length ? items.join(", ") : "(none)");
const when = (iso: string | undefined) => (iso ? iso.replace("T", " ").slice(0, 16) : "");
const indent = (text: string) =>
  text
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n");

export const INSTRUCTION_PREVIEW_LINES = 20;

/** Text view of a skill and one version (AC-3). */
export function formatSkill(details: EliteaSkillDetails, version: SkillVersion): string[] {
  const def = defaultVersion(details);
  const model = version.run_settings?.llm_settings?.model_name;
  const author = version.author?.email || version.author?.name || "";
  const out = [
    `ID:              ${details.id}`,
    `Name:            ${details.name}`,
    `Description:     ${oneLine(details.description) || "(none)"}`,
    `Default version: ${def ? `${def.name} (${def.id})` : "(none)"}`,
    "",
    `Version:         ${version.name} (${version.id})${version.status ? ` — ${version.status}` : ""}`,
    `Author:          ${author || "(unknown)"}`,
    `Created:         ${when(version.created_at) || "(unknown)"}`,
    `Run model:       ${model || "project default"}`,
  ];
  if (version.run_settings?.ignore_project_context === true) out.push("Project context: ignored");
  out.push(`Tags:            ${listOrNone(tagNames(version.tags).map((t) => t.name))}`, "");
  const lines = (version.instructions ?? "").split("\n");
  out.push("Instructions:", indent(lines.slice(0, INSTRUCTION_PREVIEW_LINES).join("\n") || "(empty)"));
  if (lines.length > INSTRUCTION_PREVIEW_LINES) out.push(`  … ${lines.length - INSTRUCTION_PREVIEW_LINES} more lines (full text with -o yaml)`);
  return out;
}

/** What `get -o json|yaml` prints: the platform object plus `cli` (AC-4). */
function getView(details: EliteaSkillDetails, version: SkillVersion): Doc {
  const def = defaultVersion(details);
  return {
    ...details,
    cli: {
      default_version: def ? { id: def.id, name: def.name } : null,
      skill: { id: details.id, name: details.name },
      // What `update -f` compares to find out whether the skill changed since (AC-18).
      read_sha256: versionSha(version),
      description_sha256: descriptionSha(details.description),
    },
  };
}

/** `skills get` (AC-3, AC-4). */
export async function getSkillCommand(query: string | undefined, opts: SkillOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const { details, version } = await target(query, opts, "get");
  if (format !== "text") printData(format, getView(details, version));
  else for (const line of formatSkill(details, version)) console.log(line);
}

/** Version table, `*` on the default (AC-6). */
export function formatSkillVersions(details: EliteaSkillDetails, columns = 120): string[] {
  const def = defaultVersion(details)?.id;
  const rows = details.versions.map((v) => [String(v.id), v.name, v.status ?? "", v.id === def ? "*" : "", v.author_name || v.author_email || "", when(v.created_at)]);
  return formatTable(["ID", "NAME", "STATUS", "DEFAULT", "AUTHOR", "CREATED"], rows, columns);
}

/** `skills versions` (AC-6). */
export async function skillVersionsCommand(query: string | undefined, opts: SkillOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const { client, projectId } = await projectSession(opts.project);
  const skill = await resolveSkill(client, projectId, query, "elitea-cli skills versions <skill>");
  const details = await client.getSkill(projectId, skill.id);
  if (format !== "text") {
    const def = defaultVersion(details)?.id;
    printData(format, details.versions.map((v) => ({ ...v, default: v.id === def })));
    return;
  }
  for (const line of formatSkillVersions(details, process.stdout.columns)) console.log(line);
}

// ---------------------------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------------------------

export type SkillRunStatus = "finished" | "failed" | "timeout" | "interrupted";

export interface SkillRunReport {
  status: SkillRunStatus;
  answer: string | null;
  skill: { id: number; name: string };
  version: { id: number; name: string };
  model: string | null;
  model_fallback: boolean;
}

const RUN_EXIT: Record<SkillRunStatus, number> = { finished: EXIT.ok, failed: EXIT.general, timeout: EXIT.timeout, interrupted: EXIT.interrupted };

function reportRun(format: OutputFormat, r: SkillRunReport, error?: string): number {
  if (format === "text") {
    if (r.status === "finished") console.log(r.answer ?? "");
  } else {
    printData(format, r);
  }
  const note: Record<SkillRunStatus, string | undefined> = {
    finished: undefined,
    failed: error || "The skill run failed",
    timeout: "The skill is still running on EliteA; see its Run History",
    interrupted: "Stopped waiting; the skill is still running on EliteA; see its Run History",
  };
  if (note[r.status]) console.error(note[r.status]);
  return RUN_EXIT[r.status];
}

/** `skills run` (AC-7…AC-12): one sync run of the saved version, no tools. */
export async function runSkillCommand(query: string | undefined, message: string | undefined, opts: SkillOptions): Promise<number> {
  const format = parseFormat(opts, true);
  const timeoutMin = parseTimeout(opts.timeout, (await loadConfig()).settings.timeout);
  // The input is checked before anything is sent (AC-9).
  const text = await readInput("skill", message, opts.file);
  const { client, projectId, details, summary, version } = await target(query, opts, "run");

  let llm: Doc | undefined;
  if (opts.model !== undefined) {
    const model = findModel(await client.getModels(projectId), opts.model);
    if (!model) throw notFoundError(`Model '${opts.model}' is not available in this project (see elitea-cli models)`);
    llm = { model_name: model.name, model_project_id: model.project_id };
  }
  const requested = (llm?.model_name as string | undefined) ?? version.run_settings?.llm_settings?.model_name ?? undefined;

  const stop = new AbortController();
  let why: "timeout" | "interrupted" | undefined;
  const timer = setTimeout(() => {
    why = "timeout";
    stop.abort();
  }, timeoutMin * 60_000);
  const onSigint = () => {
    why = "interrupted";
    stop.abort();
  };
  process.once("SIGINT", onSigint);
  const base = (status: SkillRunStatus, answer: string | null, res?: SkillRunResponse): SkillRunReport => ({
    status,
    answer,
    skill: { id: details.id, name: details.name },
    version: { id: summary.id, name: summary.name },
    model: res?.model?.model_name ?? null,
    model_fallback: Boolean(res?.model_fallback),
  });
  let res: SkillRunResponse;
  try {
    res = await withSpinner(`${details.name} is working…`, client.runSkill(projectId, details.id, summary.id, { user_input: text, ...(llm ? { llm_settings: llm } : {}) }, stop.signal));
  } catch (err) {
    // Stopped waiting (or the connection gave up): the run goes on on EliteA (AC-11).
    if (why || isWaitTimeout(err)) return reportRun(format, base(why === "interrupted" ? "interrupted" : "timeout", null));
    throw err;
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", onSigint);
  }
  if (res.model_fallback) {
    const ran = res.model?.model_name ? ` (${res.model.model_name})` : "";
    console.error(`${requested ? `Model '${requested}'` : "The requested model"} was not available; the project default ran${ran}`);
  }
  if (res.error === "Timeout") return reportRun(format, base("timeout", null, res));
  if (res.error !== undefined && res.error !== null) return reportRun(format, base("failed", String(res.error), res), String(res.error));
  return reportRun(format, base("finished", runAnswer(res.result), res));
}

/**
 * The HTTP client stopped waiting for the reply (undici's headers or body timeout): the run was
 * sent. A connect timeout is not one: nothing reached EliteA, so it stays an error.
 */
function isWaitTimeout(err: unknown): boolean {
  return err instanceof EliteaError && err.status === 0 && /\b(Headers|Body) Timeout Error\b/.test(err.message);
}

// ---------------------------------------------------------------------------------------------
// create / update / edit
// ---------------------------------------------------------------------------------------------

async function readSource(path: string): Promise<string> {
  try {
    return path === "-" ? await readStdin("-f -") : await readFile(path, "utf8");
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw usageError(`Cannot read ${path}: ${(err as Error).message}`);
  }
}

const sourceName = (path: string) => (path === "-" ? "stdin" : path);

function report(format: OutputFormat, data: unknown, id: number | undefined, sentence: string): void {
  if (printQuiet(id)) return;
  if (format !== "text") printData(format, data);
  else console.log(sentence);
}

/**
 * A platform refusal of a write as its own text, one line per field error, exit 6 (AC-14, AC-17,
 * AC-23). 409s are refusals too (published, attached, duplicate name), never "changed by someone".
 */
export function skillRefusal(err: unknown, hint?: (text: string) => string | undefined): unknown {
  if (!(err instanceof EliteaError) || ![400, 404, 409, 422].includes(err.status)) return err;
  if (err.status === 404) return err;
  const text = err.platform?.text ?? "";
  const lines = [text, ...(err.platform?.fields ?? [])].filter(Boolean);
  if (lines.length === 0) lines.push(err.message);
  const extra = hint?.(lines.join("\n"));
  if (extra) lines.push(extra);
  return new CliError(lines.join("\n"), EXIT.conflict);
}

const publishedHint = (text: string) => (/is (published|embedded) and can ?not be updated/i.test(text) ? NEW_VERSION_HINT : undefined);

/** `skills create -f` (AC-13, AC-14, AC-14a). */
export async function createSkillCommand(opts: SkillOptions): Promise<void> {
  const format = parseFormat(opts);
  if (opts.file === undefined) throw usageError("Give the skill as a JSON or YAML file: elitea-cli skills create -f <file>");
  const source = sourceName(opts.file);
  const body = skillCreateBody(parseDocument(await readSource(opts.file), source), source);
  const { client, projectId } = await projectSession(opts.project);

  let existing: EliteaSkill | undefined;
  if (typeof body.name === "string" && body.name) {
    existing = (await client.listSkills(projectId, { query: body.name }).catch(() => [] as EliteaSkill[])).find((s) => s.name === body.name);
  }
  let created: EliteaSkillDetails;
  try {
    created = await client.createSkill(projectId, body);
  } catch (err) {
    throw skillRefusal(err);
  }
  if (existing) console.error(`Note: another skill is named '${existing.name}' (${existing.id})`);
  const v = created.version_details;
  report(format, created, created.id, `Created skill '${created.name}' (${created.id}), version ${v?.name ?? "base"} (${v?.id ?? "?"})`);
}

/**
 * AC-18: the version must still be what the file (or the editor) was made from, and so must the
 * description when the file sends one (else an old description in a `get -o yaml` file would undo
 * someone's newer one). Changed: ask; no, or no terminal → exit 6, nothing sent; --yes overwrites.
 */
async function ensureUnchanged(
  client: EliteaClient,
  projectId: number,
  details: EliteaSkillDetails,
  version: SkillVersion,
  read: ReadMark,
  changes: SkillChanges,
): Promise<void> {
  const fresh = await client.getSkill(projectId, details.id, version.id);
  const now = fresh.version_details;
  const versionChanged = Boolean(now) && versionSha(now!) !== (read.version ?? versionSha(version));
  // Only when the file sends a description: one it leaves alone is never overwritten.
  const descriptionChanged = "description" in changes.skill && read.description !== undefined && descriptionSha(fresh.description) !== read.description;
  if (!versionChanged && !descriptionChanged) return;
  const message = `${where(details, version)} was changed on the server since you opened it`;
  if (ctx.yes) return;
  if (!isInteractive()) throw new CliError(`${message}; nothing sent (--yes overwrites)`, EXIT.conflict);
  if (!(await confirm({ message: `${message}. Overwrite?`, default: false }))) throw new CliError("Nothing sent", EXIT.conflict);
}

/** Save the skill first, then the version (AC-17b): a refused version says what was saved. */
async function saveChanges(client: EliteaClient, projectId: number, details: EliteaSkillDetails, version: SkillVersion, changes: SkillChanges): Promise<void> {
  const skillSaved = Object.keys(changes.skill).length > 0;
  if (skillSaved) {
    try {
      await client.updateSkill(projectId, details.id, changes.skill);
    } catch (err) {
      throw skillRefusal(err);
    }
  }
  if (Object.keys(changes.version).length === 0) return;
  try {
    await client.updateSkillVersion(projectId, details.id, version.id, changes.version);
  } catch (err) {
    const refused = skillRefusal(err, publishedHint);
    if (!skillSaved) throw refused;
    const reason = refused instanceof Error ? refused.message : String(refused);
    throw new CliError(`Saved the description; the version was not saved: ${reason}`, refused instanceof CliError ? refused.exitCode : EXIT.conflict);
  }
}

/** `skills update -f` (AC-15…AC-18). */
export async function updateSkillCommand(query: string, opts: SkillOptions): Promise<void> {
  const format = parseFormat(opts);
  if (opts.file === undefined) throw usageError("Give the skill file with -f <file> (as `elitea-cli skills get -o yaml` prints it)");
  const source = sourceName(opts.file);
  const doc = parseDocument(await readSource(opts.file), source);
  const { client, projectId, details, version } = await target(query, opts, "update");

  const named = fileVersionName(doc);
  if (named !== undefined && named !== version.name) {
    throw new CliError(
      `The file is version '${named}', not ${where(details, version)}: update does not rename versions (pass --skill-version ${named} to change that one)`,
      EXIT.conflict,
    );
  }
  const changes = skillChanges(details, version, doc, source);
  if (opts.dryRun) {
    const { before, after } = diffViews(details, version, changes);
    const diff = unifiedDiff(before, after, `${where(details, version)} (EliteA)`, source);
    if (diff) process.stdout.write(diff);
    else console.error("No changes");
    return;
  }
  if (!hasChanges(changes)) {
    console.error("No changes");
    return;
  }
  const cli = doc.cli as Doc | undefined;
  const mark: ReadMark = {
    version: typeof cli?.read_sha256 === "string" ? cli.read_sha256 : undefined,
    description: typeof cli?.description_sha256 === "string" ? cli.description_sha256 : undefined,
  };
  await ensureUnchanged(client, projectId, details, version, mark, changes);
  await saveChanges(client, projectId, details, version, changes);
  const after = await client.getSkill(projectId, details.id, version.id);
  report(format, after.version_details ? getView(after, after.version_details) : after, version.id, `Updated ${where(details, version)}`);
}

const slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "skill";

/** `skills edit` (AC-19): the version as YAML in $VISUAL/$EDITOR, saved on close by AC-15's rules. */
export async function editSkillCommand(query: string, opts: SkillOptions, run?: (path: string) => Promise<number>): Promise<void> {
  const format = parseFormat(opts);
  if (!isInteractive()) throw needsTerminal("edit", "use skills update -f");
  const { client, projectId, details, version } = await target(query, opts, "edit");
  const original = skillEditorText(details, version);
  const path = await createTempFile(`${slug(details.name)}-${slug(version.name)}.yaml`, original);
  const keep = () => console.error(`Your edits are kept in ${path} (delete it when done)`);
  const mark: ReadMark = { version: versionSha(version), description: descriptionSha(details.description) };

  for (let round = 0; ; round++) {
    let text: string;
    try {
      text = await editFile(path, run);
    } catch (err) {
      if (round === 0) await removeTempFile(path);
      else keep();
      throw err;
    }
    if (!text.trim()) {
      await removeTempFile(path);
      throw usageError("Empty file; nothing saved");
    }
    if (text === original) {
      await removeTempFile(path);
      console.error("No changes");
      return;
    }
    try {
      const changes = skillChanges(details, version, parseDocument(text, path), path);
      if (!hasChanges(changes)) {
        await removeTempFile(path);
        console.error("No changes");
        return;
      }
      await ensureUnchanged(client, projectId, details, version, mark, changes);
      await saveChanges(client, projectId, details, version, changes);
      await removeTempFile(path);
      const after = await client.getSkill(projectId, details.id, version.id);
      report(format, after.version_details ? getView(after, after.version_details) : after, version.id, `Updated ${where(details, version)}`);
      return;
    } catch (err) {
      const fixable =
        err instanceof CliError &&
        (err.exitCode === EXIT.usage || (err.exitCode === EXIT.conflict && !/changed on the server|Nothing sent|Saved the description|can ?not be updated/i.test(err.message)));
      if (!fixable) {
        keep();
        throw err;
      }
      console.error(err.message);
      if (!(await confirm({ message: "Edit again?", default: true }))) {
        keep();
        throw new CliError("Nothing saved", err.exitCode);
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// versions
// ---------------------------------------------------------------------------------------------

/** `skills version create <skill> <name> [--from]` (AC-20): a copy of --from with its files. */
export async function skillVersionCreateCommand(query: string, name: string, opts: SkillOptions): Promise<void> {
  const format = parseFormat(opts);
  if (!name.trim()) throw usageError("The version name is empty");
  const { client, projectId, details, version: source } = await target(query, { ...opts, skillVersion: opts.from }, "version create");
  const rs = versionView(source).run_settings;
  const body: Doc = {
    name,
    instructions: source.instructions,
    tags: tagNames(source.tags),
    ...(source.meta ? { meta: source.meta } : {}),
    ...(rs ? { run_settings: rs } : {}),
    files_from_version_id: source.id,
  };
  let created: SkillVersion;
  try {
    created = await client.createSkillVersion(projectId, details.id, body);
  } catch (err) {
    throw skillRefusal(err);
  }
  report(format, created, created.id, `Created version '${created.name}' (${created.id}) of ${details.name}`);
}

/** `skills version default <skill> <version>` (AC-21). */
export async function skillVersionDefaultCommand(query: string, version: string, opts: SkillOptions): Promise<void> {
  const format = parseFormat(opts);
  const { client, projectId } = await projectSession(opts.project);
  const skill = await resolveSkill(client, projectId, query, "elitea-cli skills version default <skill> <version>");
  const details = await client.getSkill(projectId, skill.id);
  const summary = resolveSkillVersion(details, version);
  let result: EliteaSkillDetails;
  try {
    result = await client.setSkillDefaultVersion(projectId, details.id, summary.id);
  } catch (err) {
    throw skillRefusal(err);
  }
  report(format, result, summary.id, `Default version of ${details.name}: ${summary.name} (${summary.id})`);
}

// ---------------------------------------------------------------------------------------------
// delete
// ---------------------------------------------------------------------------------------------

/** "<question> (y/N)"; --yes skips it, no terminal without --yes → exit 2 and nothing changes. */
async function confirmDelete(question: string, what: string, yes: boolean | undefined): Promise<boolean> {
  if (yes || ctx.yes) return true;
  if (!isInteractive()) throw new CliError(`Refusing to delete ${what} without --yes in a non-interactive shell`, EXIT.usage);
  return confirm({ message: question, default: false });
}

export const ATTACHED_HINT = "Detach it from those agents first (elitea-cli agents skills remove <agent> <skill>), then delete it again";

/** `skills delete <skill> [--skill-version <v>]` (AC-22, AC-23). */
export async function deleteSkillCommand(query: string, opts: SkillOptions): Promise<void> {
  const { client, projectId } = await projectSession(opts.project);
  const skill = await resolveSkill(client, projectId, query, "elitea-cli skills delete <skill>");
  const details = await client.getSkill(projectId, skill.id);

  if (opts.skillVersion === undefined) {
    const ok = await confirmDelete(`Delete skill '${details.name}' (${details.id}) and all its versions? Agents that use it lose it.`, `skill '${details.name}'`, opts.yes);
    if (!ok) return;
    try {
      await client.deleteSkill(projectId, details.id);
    } catch (err) {
      throw skillRefusal(err);
    }
    if (!printQuiet(details.id)) console.log(`Deleted skill '${details.name}' (${details.id})`);
    return;
  }

  const version = resolveSkillVersion(details, opts.skillVersion);
  const wasDefault = defaultVersion(details)?.id === version.id;
  const ok = await confirmDelete(`Delete version '${version.name}' of skill '${details.name}'?`, `version '${version.name}' of skill '${details.name}'`, opts.yes);
  if (!ok) return;
  try {
    await client.deleteSkill(projectId, details.id, version.id);
  } catch (err) {
    throw skillRefusal(err, (text) => {
      if (/only version/i.test(text)) return `To delete the whole skill: elitea-cli skills delete ${details.id}`;
      if (/attached to/i.test(text)) return ATTACHED_HINT;
      return undefined;
    });
  }
  if (printQuiet(version.id)) return;
  console.log(`Deleted version '${version.name}' (${version.id}) of ${details.name}`);
  if (wasDefault) {
    const now = defaultVersion(await client.getSkill(projectId, details.id));
    if (now) console.log(`Default version is now ${now.name} (${now.id})`);
  }
}
