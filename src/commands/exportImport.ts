import { readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { search } from "@inquirer/prompts";
import { ctx } from "../context.js";
import {
  AccessDeniedError,
  type EliteaAgent,
  type EliteaClient,
  type EliteaProject,
  type ImportAnswerBody,
  type ModelCatalog,
  NoAnswerError,
  PUBLIC_PROJECT_ID,
  type Toolkit,
  projectLabel,
  projectName,
} from "../elitea.js";
import { CliError, EXIT, needsTerminal, notFoundError, usageError } from "../errors.js";
import {
  type Doc,
  type ImportReport,
  NO_MODELS_WARNING,
  NotAnExport,
  bundleCounts,
  classifyAnswer,
  dryRunLines,
  exportKind,
  exportWarnings,
  failureLines,
  forkPayload,
  mdCounts,
  mdNamesCredentials,
  modelChangedLine,
  newApplicationIds,
  prepareImport,
  readExport,
  resultLines,
} from "../exportImportCore.js";
import { readStdin } from "../interaction.js";
import { parseFormat, printData } from "../output.js";
import { type ItemKind, findAgents, isPipeline, pickAgent } from "../resolve.js";
import { isInteractive } from "../session.js";
import { dispositionFilename } from "../skillFolder.js";
import { findToolkits, toolkitName } from "../toolkitsCore.js";
import { isZip } from "../zip.js";
import { projectSession, withSpinner } from "./common.js";
import { chooseProject, sortProjects } from "./project.js";
import { exists, folderRefusal, writeBytes } from "./skillFolders.js";
import { resolveSkill, resolveSkillVersion } from "./skills.js";

/**
 * `agents|pipelines|toolkits export|import|fork` and `skills fork` (story #7980). Export saves the
 * platform's file; import posts the JSON `import_wizard` takes (an `.md`/`.zip` is read with the
 * web UI's parser first); fork exports with `fork=true` from the source and posts that to `fork`.
 */

export interface TransferOptions {
  project?: string;
  format?: string;
  agentVersion?: string;
  pipelineVersion?: string;
  skillVersion?: string;
  out?: string;
  force?: boolean;
  dryRun?: boolean;
  toProject?: string;
  output?: string;
  json?: boolean;
}

export const CREDENTIALS_NOTE = "Credentials are not exported: the file names them, and the target project needs its own";
export const PREVIEW_NOTE = "Preview only: the import can differ if the project changes";

const plural = (n: number, word: string) => `${n} ${word}(s)`;
const today = () => new Date().toISOString().slice(0, 10);

/** Messages go to stderr when the file itself goes to stdout (`-O -`, AC-3b). */
const say = (toStdout: boolean) => (line: string) => (toStdout ? console.error(line) : console.log(line));

// ---------------------------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------------------------

const versionFlag = (kind: ItemKind) => (kind === "pipeline" ? "--pipeline-version" : "--agent-version");

/** AC-3a: every name resolves, and to the right kind; a pipeline given to `agents …` is refused. */
function resolveApplications(all: EliteaAgent[], queries: string[], kind: ItemKind, verb: string): EliteaAgent[] {
  const label = kind === "pipeline" ? "Pipeline" : "Agent";
  const out: EliteaAgent[] = [];
  for (const q of queries) {
    const hits = findAgents(all, q);
    if (hits.length === 0) throw notFoundError(`${label} "${q}" not found — run \`elitea-cli ${kind === "pipeline" ? "pipelines list" : "agents"}\``);
    if (hits.length > 1) throw notFoundError(`${label} "${q}" matches several: ${hits.map((a) => `${a.name} (${a.id})`).join(", ")} — use the id`);
    const hit = hits[0]!;
    if (kind === "agent" && isPipeline(hit)) throw notFoundError(`'${hit.name}' is a pipeline; use elitea-cli pipelines ${verb}`);
    if (kind === "pipeline" && !isPipeline(hit)) throw notFoundError(`'${hit.name}' is an agent; use elitea-cli agents ${verb}`);
    if (!out.some((a) => a.id === hit.id)) out.push(hit);
  }
  return out;
}

async function pickApplications(client: EliteaClient, projectId: number, queries: string[], kind: ItemKind, verb: string): Promise<EliteaAgent[]> {
  const all = await client.listAgents(projectId, { type: "all" });
  if (queries.length > 0) return resolveApplications(all, queries, kind, verb);
  const usage = `elitea-cli ${kind}s ${verb} <${kind}>`;
  if (!isInteractive()) throw needsTerminal(`The ${kind} picker`, `name the ${kind}: ${usage}`);
  const pool = all.filter((a) => (kind === "pipeline" ? isPipeline(a) : !isPipeline(a)));
  if (pool.length === 0) throw notFoundError(`No ${kind}s in project ${projectId}`);
  return [await pickAgent(pool)];
}

/** AC-3: the version's id from the entity's versions; "No version '<v>' in <name>" (exit 5). */
async function versionIdOf(client: EliteaClient, projectId: number, app: EliteaAgent, version: string): Promise<number> {
  const details = await client.getAgent(projectId, app.id);
  const match = details.versions.find((v) => v.name === version) ?? details.versions.find((v) => String(v.id) === version);
  if (!match) throw notFoundError(`No version '${version}' in ${details.name}`);
  return match.id;
}

// ---------------------------------------------------------------------------------------------
// Writing the file
// ---------------------------------------------------------------------------------------------

/**
 * Where the export goes (AC-3b): `-O` as given (a folder gets the platform's name); a ZIP answer
 * to a path that doesn't end in `.zip` gets `.zip` added (and the caller says so).
 */
async function targetPath(out: string | undefined, name: string, zip: boolean): Promise<{ path: string; added: boolean }> {
  let path = resolve(out ?? name);
  if (out !== undefined && (/[\\/]$/.test(out) || (await stat(path).then((s) => s.isDirectory(), () => false)))) path = join(path, name);
  if (zip && !path.toLowerCase().endsWith(".zip")) return { path: `${path}.zip`, added: true };
  return { path, added: false };
}

async function saveExport(data: Uint8Array, out: string | undefined, name: string, force: boolean | undefined): Promise<{ path: string; added: boolean } | undefined> {
  if (out === "-") {
    process.stdout.write(data);
    return undefined;
  }
  const target = await targetPath(out, name, isZip(data));
  if (!force && (await exists(target.path))) throw new CliError(`${target.path} exists; pass --force to overwrite`, EXIT.conflict);
  await writeBytes(target.path, data);
  return target;
}

// ---------------------------------------------------------------------------------------------
// agents|pipelines export
// ---------------------------------------------------------------------------------------------

/** `agents|pipelines export <name>… [--format json|md] [--agent-version v] [-O path] [--force]` (AC-1…AC-6). */
export async function exportApplicationsCommand(kind: ItemKind, queries: string[], opts: TransferOptions): Promise<void> {
  const format = (opts.format ?? "json").toLowerCase();
  if (format !== "json" && format !== "md") throw usageError(`--format is json or md, got "${opts.format}"`);
  const version = kind === "pipeline" ? (opts.pipelineVersion ?? opts.agentVersion) : opts.agentVersion;
  if (version !== undefined && queries.length > 1) throw usageError(`${versionFlag(kind)} takes one ${kind}`);
  const output = parseFormat(opts);
  const toStdout = opts.out === "-";

  const { client, projectId } = await projectSession(opts.project);
  const apps = await pickApplications(client, projectId, queries, kind, "export");
  const versionIds = version === undefined ? undefined : [await versionIdOf(client, projectId, apps[0]!, version)];
  const res = await withSpinner(
    `Exporting ${apps.map((a) => a.name).join(", ")}`,
    client.exportApplications(projectId, apps.map((a) => a.id), { format, versionIds, asFile: format === "json" }),
  );

  const zip = isZip(res.data);
  const fallback = format === "json" ? `elitea_agents_${today()}.json` : `${apps[0]!.name}.${kind}.${zip ? "zip" : "md"}`;
  const name = dispositionFilename(res.filename ?? null) ?? fallback;
  const saved = await saveExport(res.data, opts.out, name, opts.force);

  let counts: { applications: number; toolkits: number; skills: number };
  let credentials: boolean;
  let warnings: string[] = [];
  if (format === "json") {
    const bundle = JSON.parse(res.data.toString("utf8")) as Doc;
    const c = bundleCounts(bundle);
    counts = c;
    credentials = c.credentials;
    warnings = exportWarnings(bundle);
  } else {
    const kindOfFile = zip ? "zip" : "md";
    counts = mdCounts(kindOfFile, res.data);
    credentials = mdNamesCredentials(kindOfFile, res.data);
  }

  for (const w of warnings) console.error(w);
  if (saved?.added) console.error(`EliteA sent a ZIP; saved as ${saved.path}`);
  if (credentials && !ctx.quiet) console.error(CREDENTIALS_NOTE);
  if (output !== "text") {
    if (toStdout) return;
    return printData(output, { path: saved?.path, bytes: res.data.length, format: zip ? "zip" : format, ...counts, warnings });
  }
  if (ctx.quiet) {
    if (saved) console.log(saved.path);
    return;
  }
  const where = saved ? saved.path : "stdout";
  say(toStdout)(`Exported ${plural(counts.applications, kind === "pipeline" ? "pipeline" : "agent")}, ${plural(counts.toolkits, "toolkit")}, ${plural(counts.skills, "skill")} to ${where}`);
}

// ---------------------------------------------------------------------------------------------
// toolkits export
// ---------------------------------------------------------------------------------------------

async function allToolkits(client: EliteaClient, projectId: number): Promise<Toolkit[]> {
  const [plain, mcp] = await Promise.all([client.listToolkits(projectId), client.listToolkits(projectId, { mcp: true })]);
  const seen = new Set<number>();
  return [...plain, ...mcp].filter((t) => !seen.has(t.id) && Boolean(seen.add(t.id)));
}

async function resolveToolkits(client: EliteaClient, projectId: number, queries: string[]) {
  const rows = await allToolkits(client, projectId);
  return queries.map((q) => {
    const hits = findToolkits(rows, q);
    if (hits.length === 1) return hits[0]!;
    if (hits.length === 0) throw notFoundError(`Toolkit "${q}" not found in project ${projectId} — run \`elitea-cli toolkits list\``);
    throw notFoundError(`Toolkit "${q}" matches several: ${hits.map((t) => `${toolkitName(t)} (${t.id})`).join(", ")} — use the id`);
  });
}

/** `toolkits export <toolkit>… [-O path] [--force]` (AC-5): JSON only. */
export async function exportToolkitsCommand(queries: string[], opts: TransferOptions): Promise<void> {
  if (opts.format !== undefined && opts.format.toLowerCase() !== "json") throw usageError("Toolkits export as JSON only");
  const output = parseFormat(opts);
  const toStdout = opts.out === "-";
  const { client, projectId } = await projectSession(opts.project);
  const toolkits = await resolveToolkits(client, projectId, queries);
  const ids = [...new Set(toolkits.map((t) => t.id))];
  const res = await withSpinner(`Exporting ${toolkits.map(toolkitName).join(", ")}`, client.exportToolkits(projectId, ids, { asFile: true }));
  const name = dispositionFilename(res.filename ?? null) ?? `elitea_toolkits_${today()}.json`;
  const saved = await saveExport(res.data, opts.out, name, opts.force);
  const bundle = JSON.parse(res.data.toString("utf8")) as Doc;
  const counts = bundleCounts(bundle);
  for (const w of exportWarnings(bundle)) console.error(w);
  if (counts.credentials && !ctx.quiet) console.error(CREDENTIALS_NOTE);
  if (output !== "text") {
    if (toStdout) return;
    return printData(output, { path: saved?.path, bytes: res.data.length, toolkits: counts.toolkits });
  }
  if (ctx.quiet) {
    if (saved) console.log(saved.path);
    return;
  }
  say(toStdout)(`Exported ${plural(counts.toolkits, "toolkit")} to ${saved ? saved.path : "stdout"}`);
}

// ---------------------------------------------------------------------------------------------
// import
// ---------------------------------------------------------------------------------------------

async function readImportFile(file: string): Promise<{ kind: "json" | "md" | "zip"; data: Buffer; label: string }> {
  if (file === "-") {
    const text = await readStdin("<file>");
    // stdin has no name: a JSON export, or an .md one by its front matter.
    return { kind: text.replace(/^﻿/, "").trimStart().startsWith("---") ? "md" : "json", data: Buffer.from(text, "utf8"), label: "stdin" };
  }
  const kind = exportKind(file);
  if (!kind) throw usageError("Use a .json, .md or .zip export file");
  try {
    return { kind, data: await readFile(file), label: file };
  } catch (err) {
    throw usageError(`Cannot read ${file}: ${(err as Error).message}`);
  }
}

/** The models of the target, to replace the ones it lacks (AC-11c); undefined when they can't be read. */
const modelsOf = (client: EliteaClient, projectId: number): Promise<ModelCatalog | undefined> => client.getModels(projectId).catch(() => undefined);

/** `agents|pipelines|toolkits import <file|-> [--dry-run]` (AC-7…AC-13): one command for all three. */
export async function importCommand(file: string, opts: TransferOptions): Promise<void> {
  const output = parseFormat(opts);
  const source = await readImportFile(file);
  let parsed;
  try {
    parsed = readExport(source.kind, source.data);
  } catch (err) {
    if (err instanceof NotAnExport) throw usageError(`${source.label} is not an EliteA export: ${err.why}`);
    throw err;
  }
  if (parsed.newerFormat !== undefined) console.error(`This export was made by a newer EliteA (format ${parsed.newerFormat}); import may lose data`);
  for (const s of parsed.skipped) console.error(`Skipped ${s.member}: ${s.why}`);

  const { client, projectId } = await projectSession(opts.project);
  const catalog = await modelsOf(client, projectId);
  const prep = prepareImport(parsed.data, catalog);
  if (prep.items.length === 0) throw usageError(`${source.label} is not an EliteA export: it holds nothing to import`);
  if (prep.noModels) console.error(NO_MODELS_WARNING);

  if (opts.dryRun) {
    const [toolkits, credentials] = await Promise.all([
      Promise.all([client.listToolkits(projectId), client.listToolkits(projectId, { mcp: true })]).then(([a, b]) => [...a, ...b]),
      client.listCredentials(projectId, { includeShared: true }),
    ]);
    const lines = dryRunLines(prep, { toolkits, credentials });
    if (output !== "text") return printData(output, { items: lines, preview_only: true });
    for (const line of lines) console.log(line);
    console.error(PREVIEW_NOTE);
    return;
  }

  // AC-10: names that exist already, read before the import; a failed read means no notes.
  const before = await client.listAgents(projectId, { type: "all" }).catch(() => undefined);
  let answer: { status: number; answer: ImportAnswerBody };
  try {
    answer = await withSpinner(`Importing ${basename(source.label)}`, client.importWizard(projectId, prep.items));
  } catch (err) {
    throw folderRefusal(noAnswer(err, `project ${projectId}`));
  }
  const report = classifyAnswer(answer.answer, prep.items);
  printOutcome(report, answer, output, { before, models: prep.models });
}

function sameNameNotes(report: ImportReport, before: EliteaAgent[] | undefined): void {
  if (!before) return;
  for (const o of report.outcomes) {
    if (o.status !== "imported" || (o.kind !== "agent" && o.kind !== "pipeline")) continue;
    const other = before.find((a) => a.name === o.name && a.id !== o.id);
    if (other) console.error(`Note: another ${o.kind} is named '${o.name}' (${other.id})`);
  }
}

/** The lines of AC-8/AC-9 and the exit: 6 when anything was not imported (207, 400). */
function printOutcome(
  report: ImportReport,
  answer: { status: number; answer: ImportAnswerBody },
  output: "text" | "json" | "yaml",
  extra: { before?: EliteaAgent[]; models?: ReturnType<typeof prepareImport>["models"]; verb?: string; project?: string; lead?: string[] },
): void {
  const failed = report.failures.length > 0 || answer.status === 400;
  sameNameNotes(report, extra.before);
  if (output !== "text") {
    printData(output, answer.answer);
  } else if (ctx.quiet) {
    for (const id of newApplicationIds(report)) console.log(String(id));
  } else {
    for (const line of extra.lead ?? []) console.log(line);
    for (const line of resultLines(report, { verb: extra.verb, project: extra.project })) console.log(line);
    for (const m of extra.models ?? []) if (report.outcomes.some((o) => o.status === "imported" && o.name === m.agent)) console.log(modelChangedLine(m));
  }
  if (!failed) return;
  const lines = failureLines(report, extra.verb);
  if (lines.length === 0) lines.push(`Nothing was ${extra.verb === "Forked" ? "forked" : "imported"}`);
  throw new CliError(lines.join("\n"), EXIT.conflict);
}

// ---------------------------------------------------------------------------------------------
// fork
// ---------------------------------------------------------------------------------------------

/** "Fork goes to a team or private project; publish to share in the public project" (open question 3). */
export const PUBLIC_TARGET = "Fork goes to a team or private project; publish to share in the public project";

/** `--to-project` (AC-18): by id or name like `-p`; the public project is refused; a picker in a terminal. */
async function forkTarget(client: EliteaClient, sourceId: number, requested: string | undefined, sameHint: string): Promise<EliteaProject> {
  const user = await client.getUser();
  let target: EliteaProject;
  if (requested !== undefined) {
    const q = requested.trim();
    if (q === String(PUBLIC_PROJECT_ID)) throw usageError(PUBLIC_TARGET);
    const all = await client.listProjects(user.personal_project_id);
    const pub = all.find((p) => p.id === PUBLIC_PROJECT_ID);
    if (pub && pub.name.toLowerCase() === q.toLowerCase()) throw usageError(PUBLIC_TARGET);
    target = await chooseProject(client, user, { requested: q });
  } else {
    if (!isInteractive()) throw needsTerminal("The project picker", "name the target: --to-project <id|name>");
    const projects = sortProjects(await client.listProjects(user.personal_project_id), user).filter((p) => p.id !== sourceId);
    if (projects.length === 0) throw notFoundError("No other project to fork into");
    target = await search<EliteaProject>({
      message: "Fork into",
      pageSize: 12,
      source: (term) => {
        const t = (term ?? "").toLowerCase();
        return projects.filter((p) => !t || p.name.toLowerCase().includes(t) || String(p.id) === t).map((p) => ({ name: projectLabel(p, user), value: p }));
      },
    });
  }
  if (target.id === sourceId) throw usageError(`Fork goes to another project; ${sameHint}`);
  return { ...target, name: projectName(target, user) };
}

/** AC-19: a 403 from the target is the platform's text and what is needed. */
function forkRefusal(err: unknown, target: EliteaProject): unknown {
  if (err instanceof AccessDeniedError && !err.code?.startsWith("TOKEN_SCOPE_")) {
    const said = err.platform?.text;
    return new CliError([said ?? err.message.split("\n")[0], `You need editor rights in ${target.name} to fork into it`].filter(Boolean).join("\n"), EXIT.denied);
  }
  return folderRefusal(noAnswer(err, target.name));
}

/** No answer to an import or a fork (#8032): the items may exist, so a blind retry could make copies. */
function noAnswer(err: unknown, project: string): unknown {
  if (!(err instanceof NoAnswerError)) return err;
  return new CliError(`${err.message}. Some items may have been created: look in ${project} before you run the command again`, EXIT.timeout);
}

/** No answer to a toolkit fork (#8032): the target's list says what is there, by the parent a fork records. */
async function toolkitForkNoAnswer(err: NoAnswerError, client: EliteaClient, target: EliteaProject, sent: Doc[]): Promise<CliError> {
  const lines = [err.message];
  const parentOf = (t: Doc) => {
    const meta = (t.meta ?? {}) as Doc;
    return `${String(meta.parent_project_id ?? t.owner_id)}/${String(meta.parent_entity_id ?? t.id)}`;
  };
  try {
    const parents = new Set(sent.map(parentOf));
    const there = (await allToolkits(client, target.id)).filter((t) => t.meta?.parent_entity_id !== undefined && parents.has(parentOf(t)));
    if (there.length === 0) lines.push(`Nothing was created in ${target.name}: the fork got stuck on the server, not in your command`);
    for (const t of there) lines.push(`In ${target.name} now: toolkit '${toolkitName(t)}' (${t.id})`);
  } catch {
    lines.push(`Could not check ${target.name}: look at \`elitea-cli toolkits list -p ${target.id}\` before you run the command again`);
  }
  return new CliError(lines.join("\n"), EXIT.timeout);
}

/** The main item's "Forked agent '<n>' to <project> as <id>" line, from the outcomes (AC-15). */
function forkedLead(report: ImportReport, main: { name: string; kind: string }, target: EliteaProject): string[] {
  const hit = report.outcomes.find((o) => o.status === "imported" && o.name === main.name && (o.kind === main.kind || main.kind === "agent"));
  return hit ? [`Forked ${hit.kind} '${hit.name}' to ${target.name} as ${hit.id}`] : [];
}

/** `agents|pipelines fork <name> --to-project <p> [--agent-version v]` (AC-15…AC-19b). */
export async function forkApplicationCommand(kind: ItemKind, query: string | undefined, opts: TransferOptions): Promise<void> {
  const output = parseFormat(opts);
  const version = kind === "pipeline" ? (opts.pipelineVersion ?? opts.agentVersion) : opts.agentVersion;
  // The source may be the public project: forking a published agent into your own project (open question 3).
  const { client, projectId } = await projectSession(opts.project, { allowPublic: true });
  const target = await forkTarget(client, projectId, opts.toProject, `use ${kind}s version create for a copy here`);
  const [app] = await pickApplications(client, projectId, query === undefined ? [] : [query], kind, "fork");
  const versionIds = version === undefined ? undefined : [await versionIdOf(client, projectId, app!, version)];
  const exported = await withSpinner(`Reading ${app!.name}`, client.exportApplications(projectId, [app!.id], { fork: true, versionIds }));
  const bundle = JSON.parse(exported.data.toString("utf8")) as Doc;
  for (const w of exportWarnings(bundle)) console.error(w);

  ctx.projectId = target.id;
  const catalog = await modelsOf(client, target.id);
  const prep = prepareImport(bundle, catalog);
  const { body, sent } = forkPayload(prep.items, "agents");
  let answer: { status: number; answer: ImportAnswerBody };
  try {
    answer = await withSpinner(`Forking ${app!.name} to ${target.name}`, client.fork(target.id, body));
  } catch (err) {
    throw forkRefusal(err, target);
  }
  const report = classifyAnswer(answer.answer, sent);
  const lead = forkedLead(report, { name: app!.name, kind }, target);
  // The main item is in the lead line; the rest are listed as AC-8 says.
  const rest: ImportReport = { ...report, outcomes: report.outcomes.filter((o) => !(lead.length && o.status === "imported" && o.name === app!.name && o.kind === kind)) };
  printOutcome(rest, answer, output, { lead, verb: "Forked", project: target.name, models: prep.models });
}

/** `skills fork <skill> --to-project <p> [--skill-version v]` (AC-16). */
export async function forkSkillCommand(query: string | undefined, opts: TransferOptions): Promise<void> {
  const output = parseFormat(opts);
  const { client, projectId } = await projectSession(opts.project, { allowPublic: true });
  const target = await forkTarget(client, projectId, opts.toProject, "use skills version create for a copy here");
  const skill = await resolveSkill(client, projectId, query, "elitea-cli skills fork <skill> --to-project <project>");
  const details = await client.getSkill(projectId, skill.id);
  const version = opts.skillVersion === undefined ? undefined : resolveSkillVersion(details, opts.skillVersion);
  const exported = await withSpinner(`Reading ${details.name}`, client.skillExportFork(projectId, details.id, version?.id));
  ctx.projectId = target.id;
  const prep = prepareImport({ skills: exported.skills } as Doc, undefined);
  const { body, sent } = forkPayload(prep.items, "skills");
  let answer: { status: number; answer: ImportAnswerBody };
  try {
    answer = await withSpinner(`Forking ${details.name} to ${target.name}`, client.fork(target.id, body));
  } catch (err) {
    throw forkRefusal(err, target);
  }
  const report = classifyAnswer(answer.answer, sent);
  const lead = forkedLead(report, { name: details.name, kind: "skill" }, target);
  const rest: ImportReport = { ...report, outcomes: report.outcomes.filter((o) => !(lead.length && o.kind === "skill" && o.name === details.name)) };
  printOutcome(rest, answer, output, { lead, verb: "Forked", project: target.name });
}

/** `toolkits fork <toolkit>… --to-project <p>` (AC-17): `export_toolkit?fork`, then `fork_toolkit`. */
export async function forkToolkitsCommand(queries: string[], opts: TransferOptions): Promise<void> {
  const output = parseFormat(opts);
  const { client, projectId } = await projectSession(opts.project, { allowPublic: true });
  const target = await forkTarget(client, projectId, opts.toProject, "use toolkits create");
  const toolkits = await resolveToolkits(client, projectId, queries);
  const ids = [...new Set(toolkits.map((t) => t.id))];
  const exported = await withSpinner(`Reading ${toolkits.map(toolkitName).join(", ")}`, client.exportToolkits(projectId, ids, { fork: true }));
  const bundle = JSON.parse(exported.data.toString("utf8")) as Doc;
  for (const w of exportWarnings(bundle)) console.error(w);
  // The UI sends each toolkit with entity and the source project as owner_id (api/toolkits.js toolkitFork).
  const sent = ((bundle.toolkits as Doc[] | undefined) ?? []).map((t) => ({ ...t, entity: "toolkits", owner_id: projectId }));
  ctx.projectId = target.id;
  let answer: { status: number; answer: ImportAnswerBody };
  try {
    answer = await withSpinner(`Forking to ${target.name}`, client.forkToolkits(target.id, sent));
  } catch (err) {
    if (err instanceof NoAnswerError) throw await toolkitForkNoAnswer(err, client, target, sent);
    throw forkRefusal(err, target);
  }
  const report = classifyAnswer(answer.answer, sent);
  printForkedToolkits(report, answer, output, target);
}

/** AC-17: "Forked toolkit …", "Already in <p>: toolkit …", then the ones to configure; 200 (all there) is exit 0. */
function printForkedToolkits(report: ImportReport, answer: { status: number; answer: ImportAnswerBody }, output: "text" | "json" | "yaml", target: EliteaProject): void {
  if (output !== "text") printData(output, answer.answer);
  else if (ctx.quiet) {
    for (const o of report.outcomes) if (o.id !== undefined && o.status === "imported") console.log(String(o.id));
  } else {
    for (const o of report.outcomes) {
      if (o.status === "imported") console.log(`Forked toolkit '${o.name}' to ${target.name} as ${o.id}`);
      else if (o.status === "exists") console.log(`Already in ${target.name}: toolkit '${o.name}' (${o.id})`);
      else console.log(`Reused: toolkit '${o.name}' (${o.id}) already in the project`);
    }
    for (const o of report.outcomes.filter((x) => x.needsConfiguration)) console.log(`Needs configuration: toolkit '${o.name}' (${o.id}) — missing credentials`);
  }
  if (report.failures.length === 0 && answer.status !== 400) return;
  const lines = failureLines(report, "Forked");
  if (lines.length === 0) lines.push("Nothing was forked");
  throw new CliError(lines.join("\n"), EXIT.conflict);
}
