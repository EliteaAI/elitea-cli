import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { formatBytes } from "../artifactsCore.js";
import { versionCreateHint } from "../authoring.js";
import { type AttachedSkill, type EliteaClient, EliteaError, type EliteaSkill, type EliteaSkillDetails, type SkillFile } from "../elitea.js";
import { CliError, EXIT, notFoundError, usageError } from "../errors.js";
import { type Column, parseFormat, printData, printQuiet, render } from "../output.js";
import { findAgents, isPipeline, resolveAgent, resolveVersion } from "../resolve.js";
import {
  type FilePlan,
  type LocalFile,
  type SkillFolder,
  SKILL_MD,
  comparableInstructions,
  dispositionFilename,
  frontmatterVersion,
  packageEntries,
  planFiles,
  readSkillFolder,
  sha256,
  unpackExport,
} from "../skillFolder.js";
import { isZip, readZip, writeZip, ZipError } from "../zip.js";
import { projectSession, withSpinner } from "./common.js";
import { type SkillOptions, resolveSkill, resolveSkillVersion, target } from "./skills.js";

/**
 * Skills as local folders (story #7930): `skills files`, `skills create <folder>`, `pull`, `push`,
 * `export`, `import`, and `agents skills add|remove`. The folder is `SKILL.md` (frontmatter name,
 * description; the body is the instructions) and the skill's files at the same relative paths.
 */

export interface SkillFolderOptions extends SkillOptions {
  force?: boolean;
  delete?: boolean;
  out?: string;
  agentVersion?: string;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * A platform refusal as its own text, exit 6 (AC-5, AC-6d, AC-14a): 400, 409, 410, 413, 422. An
 * answer without text (a proxy's HTML 413) gets a readable one. 403/404/429 keep their own exit.
 */
export function folderRefusal(err: unknown, extra?: string): unknown {
  if (!(err instanceof EliteaError) || err.code?.startsWith("TOKEN_SCOPE_")) return err;
  if (![400, 409, 410, 413, 422].includes(err.status)) return err;
  const said = err.platform?.text;
  const text = said && !said.trimStart().startsWith("<") ? said : err.status === 413 ? "The upload exceeds the server's size limit (HTTP 413)" : undefined;
  const lines = [text, ...(err.platform?.fields ?? [])].filter((l): l is string => Boolean(l));
  if (lines.length === 0) lines.push(err.message);
  if (extra) lines.push(extra);
  return new CliError(lines.join("\n"), EXIT.conflict);
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Bytes to `path` via a temporary file next to it, so a cut-off write leaves no half file. */
export async function writeBytes(path: string, data: Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.part`;
  try {
    await writeFile(tmp, data);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** `<folder>/<path>`, refusing anything that would land outside the folder. */
function inside(folder: string, path: string): string {
  const root = resolve(folder);
  const full = resolve(root, ...path.split("/"));
  if (full !== root && !full.startsWith(root + sep)) throw new CliError(`'${path}' would be written outside ${folder}`, EXIT.general);
  return full;
}

function printSkippedLinks(folder: SkillFolder): void {
  for (const link of folder.skippedLinks) console.error(`Skipped symlink ${link}`);
}

// ---------------------------------------------------------------------------------------------
// skills files
// ---------------------------------------------------------------------------------------------

const FILE_COLUMNS: Column<SkillFile>[] = [
  { header: "PATH", value: (f) => f.path },
  { header: "SIZE", value: (f) => f.size },
  { header: "TEXT", value: (f) => (f.is_text ? "yes" : "no") },
  { header: "SHA256", value: (f) => f.sha256.slice(0, 12) },
];

/** `skills files <skill> [--skill-version v]` (AC-3): sizes in bytes, the full sha256 in JSON. */
export async function skillFilesCommand(query: string, opts: SkillFolderOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const { client, projectId, details, version } = await target(query, opts, "files");
  const files = await client.listSkillFiles(projectId, details.id, version.id);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (format === "text" && files.length === 0) {
    console.error(`${details.name}/${version.name} has no files (SKILL.md is its instructions)`);
    return;
  }
  render(files, FILE_COLUMNS, format, "files");
}

// ---------------------------------------------------------------------------------------------
// skills create <folder>
// ---------------------------------------------------------------------------------------------

const fileView = (f: LocalFile) => ({ path: f.path, size: f.size, sha256: f.sha256 });

async function sameName(client: EliteaClient, projectId: number, name: string): Promise<EliteaSkill[]> {
  const rows = await client.listSkills(projectId, { query: name }).catch(() => [] as EliteaSkill[]);
  return rows.filter((s) => s.name === name);
}

/**
 * `skills create <folder> [--dry-run]` (AC-4…AC-8). The folder goes to EliteA as one skill ZIP
 * through `skill_import`, which creates the skill and all its files in one transaction: a refused
 * file (path, size, count, instructions) leaves nothing on the server (AC-5, AC-6d).
 */
export async function createFromFolderCommand(dir: string, opts: SkillFolderOptions): Promise<void> {
  const format = parseFormat(opts);
  const folder = await readSkillFolder(dir);
  printSkippedLinks(folder);

  if (opts.dryRun) {
    if (format !== "text") {
      printData(format, { name: folder.name, description: folder.description, files: folder.files.map(fileView) });
      return;
    }
    console.log(`Would create skill '${folder.name}' with ${plural(folder.files.length, "file")}`);
    console.log(`Description: ${folder.description.replace(/\s+/g, " ").trim()}`);
    for (const f of folder.files) console.log(`  ${f.path}  ${formatBytes(f.size)}`);
    console.error("Dry run: nothing sent");
    return;
  }

  const { client, projectId } = await projectSession(opts.project);
  const existing = await sameName(client, projectId, folder.name);
  const zip = writeZip(packageEntries(folder));
  let created: EliteaSkillDetails;
  try {
    const res = await withSpinner(`Creating ${folder.name}`, client.importSkill(projectId, zip, `${folder.name}.zip`));
    if (isPluginImport(res)) throw new CliError("EliteA read the folder as a Claude plugin; nothing else was expected", EXIT.general);
    created = res as EliteaSkillDetails;
  } catch (err) {
    throw folderRefusal(err);
  }

  // The import is one transaction; this only guards against a server that stored something else.
  const base = created.version_details?.id ?? created.versions?.[0]?.id;
  if (base !== undefined) {
    const stored = await client.listSkillFiles(projectId, created.id, base).catch(() => undefined);
    const want = new Map(folder.files.map((f) => [f.path, f.sha256]));
    const differs = stored && (stored.length !== want.size || stored.some((f) => want.get(f.path) !== f.sha256));
    if (differs) {
      const cleaned = await client.deleteSkill(projectId, created.id).then(() => true, () => false);
      if (!cleaned) throw new CliError(`Created skill '${created.name}' (${created.id}) but could not finish; delete it with: elitea-cli skills delete ${created.id}`, EXIT.conflict);
      throw new CliError("EliteA stored other files than the folder holds; the skill was deleted again. Try again", EXIT.conflict);
    }
  }

  const other = existing.find((s) => s.id !== created.id);
  if (other) console.error(`Note: another skill is named '${other.name}' (${other.id}). To update it instead: elitea-cli skills push ${other.id} ${dir}`);
  if (printQuiet(created.id)) return;
  if (format !== "text") return printData(format, created);
  console.log(`Created skill '${created.name}' (${created.id}) with ${plural(folder.files.length, "file")}`);
}

// ---------------------------------------------------------------------------------------------
// skills pull
// ---------------------------------------------------------------------------------------------

/** AC-9a: a folder with anything but .git in it needs --force. A file is never a folder. */
async function checkPullFolder(dir: string, force: boolean | undefined): Promise<void> {
  let entries: string[];
  try {
    if (!(await stat(dir)).isDirectory()) throw new CliError(`${dir} is not a folder`, EXIT.conflict);
    entries = await readdir(dir);
  } catch (err) {
    if (err instanceof CliError) throw err;
    return; // not there yet: pull creates it
  }
  if (entries.some((e) => e !== ".git") && !force) throw new CliError(`${dir} is not empty; use --force`, EXIT.conflict);
}

interface Exported {
  skillMd: string;
  files: Array<{ path: string; data: Uint8Array }>;
}

/** The version as the platform exports it: SKILL.md and every file, checked against `skill_files` (AC-9). */
async function exportedVersion(client: EliteaClient, projectId: number, details: EliteaSkillDetails, versionId: number): Promise<Exported> {
  const [res, listed] = await Promise.all([
    withSpinner(`Downloading ${details.name}`, client.exportSkill(projectId, details.id, versionId)),
    client.listSkillFiles(projectId, details.id, versionId),
  ]);
  let exported: Exported;
  if (isZip(res.data)) {
    try {
      exported = unpackExport(readZip(res.data));
    } catch (err) {
      if (err instanceof ZipError) throw new CliError(`The export from EliteA could not be read: ${err.message}`, EXIT.general);
      throw err;
    }
  } else {
    exported = { skillMd: res.data.toString("utf8"), files: [] };
  }
  const want = new Map(listed.map((f) => [f.path, f.sha256]));
  const got = new Map(exported.files.map((f) => [f.path, sha256(f.data)]));
  const bad = [...want].find(([path, sha]) => got.get(path) !== sha) ?? [...got].find(([path]) => !want.has(path));
  if (bad) throw new CliError(`The export from EliteA does not match the version's files ('${bad[0]}'); nothing written. Try again`, EXIT.general);
  return exported;
}

/** `skills pull <skill> <folder> [--skill-version v] [--force]` (AC-9, AC-9a, AC-9b). */
export async function pullCommand(query: string, dir: string, opts: SkillFolderOptions): Promise<void> {
  const format = parseFormat(opts);
  await checkPullFolder(dir, opts.force);
  const { client, projectId, details, version } = await target(query, opts, "pull");
  const exported = await exportedVersion(client, projectId, details, version.id);

  // Every path is checked before anything is written.
  const targets = exported.files.map((f) => ({ ...f, full: inside(dir, f.path) }));
  await mkdir(dir, { recursive: true });
  await writeBytes(join(dir, SKILL_MD), Buffer.from(exported.skillMd, "utf8"));
  for (const f of targets) await writeBytes(f.full, f.data);

  if (format !== "text") {
    printData(format, {
      skill: { id: details.id, name: details.name },
      version: { id: version.id, name: version.name },
      folder: resolve(dir),
      files: exported.files.map((f) => ({ path: f.path, size: f.data.length, sha256: sha256(f.data) })),
    });
    return;
  }
  if (printQuiet(details.id)) return;
  console.log(`Pulled ${details.name}/${version.name} to ${dir}: ${SKILL_MD} and ${plural(exported.files.length, "file")}`);
}

// ---------------------------------------------------------------------------------------------
// skills push
// ---------------------------------------------------------------------------------------------

interface PushPlan extends FilePlan {
  description: boolean;
  instructions: boolean;
  /** The files --delete removes (empty without it). */
  deleting: FilePlan["onlyRemote"];
}

function planView(p: PushPlan) {
  return {
    added: p.added.map((f) => f.path),
    changed: p.changed.map((f) => f.path),
    unchanged: p.unchanged.map((f) => f.path),
    only_on_elitea: p.onlyRemote.map((f) => f.path),
    deleting: p.deleting.map((f) => f.path),
    instructions_changed: p.instructions,
    description_changed: p.description,
  };
}

const pushSummary = (p: Pick<PushPlan, "added" | "changed" | "unchanged">) =>
  `${p.added.length} added, ${p.changed.length} changed, ${p.unchanged.length} unchanged`;

function printKept(p: PushPlan, deleting: boolean): void {
  if (deleting) return;
  for (const f of p.onlyRemote) console.error(`Only on ELITEA: ${f.path} (use --delete to remove)`);
}

/** AC-14a: another change to the skill's files got there first (409) or EliteA was busy (503). */
const tryAgain = (err: unknown) => (err instanceof EliteaError && [409, 503].includes(err.status) ? "Try again" : undefined);

/**
 * `skills push <skill> <folder> [--skill-version v] [--delete] [--dry-run]` (AC-10…AC-15). Files
 * are compared by sha256; new and changed ones are uploaded, then (with --delete) the ones only on
 * EliteA removed, then the description and instructions saved. The first refusal stops the push
 * and says what was applied (AC-14); running it again compares again and finishes the rest.
 */
export async function pushCommand(query: string, dir: string, opts: SkillFolderOptions): Promise<void> {
  const format = parseFormat(opts);
  // AC-6…AC-6c: the folder is checked before anything is sent.
  const folder = await readSkillFolder(dir);
  printSkippedLinks(folder);
  const { client, projectId, details, version } = await target(query, opts, "push");

  if (folder.name !== details.name) throw new CliError(`SKILL.md names '${folder.name}' but you are pushing to '${details.name}'`, EXIT.conflict);
  const pulledFrom = frontmatterVersion(folder.frontmatter);
  if (pulledFrom !== undefined && pulledFrom !== version.name) {
    throw new CliError(`SKILL.md is version '${pulledFrom}' but you are pushing to '${version.name}'; pass --skill-version ${pulledFrom}`, EXIT.conflict);
  }
  if (version.status === "published" || version.status === "embedded") {
    throw new CliError(`Version '${version.name}' is ${version.status} and can't change. Create a draft: elitea-cli skills version create ${details.name} <new name>`, EXIT.conflict);
  }

  const remote = await client.listSkillFiles(projectId, details.id, version.id);
  const files = planFiles(folder.files, remote);
  const instructions = comparableInstructions(folder.instructions);
  const plan: PushPlan = {
    ...files,
    description: folder.description !== details.description,
    instructions: instructions !== comparableInstructions(version.instructions),
    deleting: opts.delete ? files.onlyRemote : [],
  };
  const where = `${details.name}/${version.name}`;

  if (opts.dryRun) {
    if (format !== "text") return printData(format, planView(plan));
    for (const f of plan.added) console.log(`add        ${f.path}`);
    for (const f of plan.changed) console.log(`change     ${f.path}`);
    for (const f of plan.unchanged) console.log(`unchanged  ${f.path}`);
    for (const f of plan.onlyRemote) console.log(`${opts.delete ? "delete     " : "only on ELITEA (kept; --delete removes it) "}${f.path}`);
    if (plan.instructions) console.log("instructions: changed");
    if (plan.description) console.log("description: changed");
    console.error(`Dry run: would push ${pushSummary(plan)} to ${where}; nothing sent`);
    return;
  }

  const nothing = !plan.added.length && !plan.changed.length && !plan.deleting.length && !plan.instructions && !plan.description;
  if (nothing) {
    printKept(plan, Boolean(opts.delete));
    if (format !== "text") return printData(format, { ...planView(plan), applied: [] });
    console.error("No changes");
    return;
  }

  const steps: Array<{ label: string; run: () => Promise<unknown> }> = [
    ...[...plan.added, ...plan.changed].map((f) => ({ label: f.path, run: () => client.writeSkillFile(projectId, details.id, version.id, f.path, f.data) })),
    ...plan.deleting.map((f) => ({ label: `delete ${f.path}`, run: () => client.deleteSkillFile(projectId, details.id, version.id, f.path) })),
    ...(plan.description ? [{ label: "description", run: () => client.updateSkill(projectId, details.id, { description: folder.description }) }] : []),
    ...(plan.instructions ? [{ label: "instructions", run: () => client.updateSkillVersion(projectId, details.id, version.id, { instructions }) }] : []),
  ];
  const applied: string[] = [];
  for (const [i, step] of steps.entries()) {
    try {
      await withSpinner(`Pushing ${step.label}`, step.run());
      applied.push(step.label);
    } catch (err) {
      const mapped = folderRefusal(err, tryAgain(err));
      if (applied.length === 0 && i === 0) throw mapped;
      const left = steps.slice(i).map((s) => s.label);
      const why = (mapped as Error).message ?? String(mapped);
      const lines = [`Push stopped at ${step.label}: ${why}`, `Applied: ${applied.join(", ")}`, `Not applied: ${left.join(", ")}`, `Run the push again to finish the rest`];
      throw new CliError(lines.join("\n"), mapped instanceof CliError ? mapped.exitCode : EXIT.conflict);
    }
  }

  printKept(plan, Boolean(opts.delete));
  if (format !== "text") return printData(format, { ...planView(plan), applied });
  if (printQuiet(version.id)) return;
  const extra = [
    plan.deleting.length ? `${plan.deleting.length} deleted` : "",
    plan.instructions ? "instructions updated" : "",
    plan.description ? "description updated" : "",
  ].filter(Boolean);
  console.log(`Pushed: ${pushSummary(plan)}${extra.length ? `; ${extra.join(", ")}` : ""}`);
}

// ---------------------------------------------------------------------------------------------
// skills export / import
// ---------------------------------------------------------------------------------------------

/** `skills export <skill> [--skill-version v] [-O file] [--force]` (AC-17): the platform's file as is. */
export async function exportCommand(query: string, opts: SkillFolderOptions): Promise<void> {
  const format = parseFormat(opts);
  const { client, projectId, details, version } = await target(query, opts, "export");
  const res = await withSpinner(`Exporting ${details.name}`, client.exportSkill(projectId, details.id, version.id));
  const fallback = `${details.name}${isZip(res.data) ? ".zip" : ".md"}`;
  const name = dispositionFilename(res.filename ?? null) ?? fallback;

  let path = resolve(opts.out ?? name);
  if (opts.out !== undefined && (/[\\/]$/.test(opts.out) || (await stat(path).then((s) => s.isDirectory(), () => false)))) path = join(path, name);
  if (!opts.force && (await exists(path))) throw new CliError(`${path} already exists; use --force to replace it`, EXIT.conflict);
  await writeBytes(path, res.data);

  if (format !== "text") return printData(format, { skill: { id: details.id, name: details.name }, version: { id: version.id, name: version.name }, path, bytes: res.data.length });
  if (printQuiet(path)) return;
  console.log(`Exported ${details.name}/${version.name} to ${path} (${formatBytes(res.data.length)})`);
}

export const IMPORT_EXTENSION_TEXT = "Invalid file extension. Skill import only accepts .md, .zip or .skill files.";

/** `skills import <file>` (AC-18): every skill it creates; a Claude plugin ZIP gives several. */
export async function importCommand(file: string, opts: SkillFolderOptions): Promise<void> {
  const format = parseFormat(opts);
  if (![".md", ".zip", ".skill"].includes(extname(file).toLowerCase())) throw usageError(IMPORT_EXTENSION_TEXT);
  let data: Buffer;
  try {
    data = await readFile(file);
  } catch (err) {
    throw usageError(`Cannot read ${file}: ${(err as Error).message}`);
  }
  const { client, projectId } = await projectSession(opts.project);
  const before = await client.listSkills(projectId).catch(() => [] as EliteaSkill[]);
  let res: EliteaSkillDetails | { skills: EliteaSkillDetails[] };
  try {
    res = await withSpinner(`Importing ${basename(file)}`, client.importSkill(projectId, data, basename(file)));
  } catch (err) {
    throw folderRefusal(err);
  }
  const plugin = isPluginImport(res);
  const created: EliteaSkillDetails[] = plugin ? (res as { skills: EliteaSkillDetails[] }).skills : [res as EliteaSkillDetails];

  for (const skill of created) {
    const other = before.find((s) => s.name === skill.name && s.id !== skill.id);
    if (other) console.error(`Note: a skill named '${other.name}' already exists (${other.id}); this created another one`);
  }
  if (quietIds(created)) return;
  if (format !== "text") return printData(format, plugin ? created : created[0]);
  for (const skill of created) console.log(`Imported skill '${skill.name}' (${skill.id})`);
}

/** A Claude plugin ZIP answers `{skills: [...]}`; one skill answers the skill itself. */
const isPluginImport = (res: unknown): res is { skills: EliteaSkillDetails[] } =>
  Boolean(res) && typeof res === "object" && Array.isArray((res as { skills?: unknown }).skills) && !("id" in (res as object));

/** -q: one id per created skill. */
function quietIds(created: EliteaSkillDetails[]): boolean {
  if (created.length === 0 || !printQuiet(created[0]!.id)) return false;
  for (const s of created.slice(1)) console.log(String(s.id));
  return true;
}

// ---------------------------------------------------------------------------------------------
// agents skills add | remove
// ---------------------------------------------------------------------------------------------

export const AGENTS_ONLY = "Skills attach to agents only";

async function agentVersionTarget(agentQuery: string, opts: SkillFolderOptions, verb: string) {
  const { client, projectId } = await projectSession(opts.project);
  const { agent } = await resolveAgent(client, projectId, agentQuery, "agent", `elitea-cli agents skills ${verb} <agent> <skill>`);
  if (isPipeline(agent)) throw usageError(`${AGENTS_ONLY}: '${agent.name}' is a pipeline`);
  const details = await client.getAgent(projectId, agent.id);
  const version = resolveVersion(details, opts.agentVersion);
  return { client, projectId, details, version, where: `${details.name}/${version.name}` };
}

const limitText = (agent: string, n: number) => `${agent} already has ${n} skills (the project limit)`;

/**
 * `agents skills add <agent> <skill> [--skill-version v] [--agent-version v]` (AC-20). Already
 * attached → exit 0; the cap is read first (`application_skills`, else `skills_limits`) → exit 7.
 */
export async function agentSkillAddCommand(agentQuery: string, skillQuery: string, opts: SkillFolderOptions): Promise<void> {
  const format = parseFormat(opts);
  const { client, projectId, details, version, where } = await agentVersionTarget(agentQuery, opts, "add");
  const skill = await resolveSkill(client, projectId, skillQuery, "elitea-cli agents skills add <agent> <skill>");
  const skillDetails = await client.getSkill(projectId, skill.id);
  const skillVersion = resolveSkillVersion(skillDetails, opts.skillVersion);

  const current = await client.getAgentVersionSkills(projectId, version.id);
  const attached = current.skills ?? [];
  const same = attached.find((s) => s.skill_id === skill.id);
  const view = { agent: { id: details.id, name: details.name }, agent_version: { id: version.id, name: version.name }, skill: { id: skill.id, name: skill.name }, skill_version: { id: skillVersion.id, name: skillVersion.name } };
  if (same) {
    if (same.version_id !== undefined && same.version_id !== skillVersion.id) {
      console.error(`${where} uses version '${same.version_name ?? same.version_id}' of ${skill.name}; to change it: agents skills remove, then agents skills add --skill-version ${skillVersion.name}`);
    }
    if (format !== "text") return printData(format, { ...view, status: "already_attached" });
    console.log("Already attached");
    return;
  }
  const max = current.max_skills ?? (await client.getSkillLimits(projectId).catch(() => ({ max_skills_per_agent: undefined }))).max_skills_per_agent;
  if (max !== undefined && attached.length >= max) throw new CliError(limitText(details.name, attached.length), EXIT.limit);

  try {
    await client.setSkillRelation(projectId, skill.id, { agentVersionId: version.id, attach: true, skillVersionId: skillVersion.id });
  } catch (err) {
    const text = err instanceof EliteaError ? (err.platform?.text ?? "") : "";
    if (/is already attached to agent version/i.test(text)) {
      if (format !== "text") return printData(format, { ...view, status: "already_attached" });
      console.log("Already attached");
      return;
    }
    const m = /already has (\d+) skills attached/i.exec(text);
    if (m) throw new CliError(limitText(details.name, Number(m[1])), EXIT.limit);
    throw folderRefusal(err, /can not be updated/i.test(text) ? versionCreateHint("agent") : undefined);
  }
  if (printQuiet(skill.id)) return;
  if (format !== "text") return printData(format, { ...view, status: "attached" });
  console.log(`Attached ${skill.name} (${skillVersion.name}) to ${where}`);
}

/** `agents skills remove <agent> <skill> [--agent-version v]` (AC-21): not attached → exit 5. */
export async function agentSkillRemoveCommand(agentQuery: string, skillQuery: string, opts: SkillFolderOptions): Promise<void> {
  const format = parseFormat(opts);
  const { client, projectId, details, version, where } = await agentVersionTarget(agentQuery, opts, "remove");
  const attached = (await client.getAgentVersionSkills(projectId, version.id)).skills ?? [];
  const asItems = attached.filter((s): s is AttachedSkill & { skill_id: number } => typeof s.skill_id === "number").map((s) => ({ ...s, id: s.skill_id }));
  const hits = findAgents(asItems, skillQuery);
  if (hits.length > 1) throw notFoundError(`Skill "${skillQuery}" matches several attached to ${where}: ${hits.map((s) => `${s.name} (${s.id})`).join(", ")} — use the id`);
  if (hits.length === 0) {
    const skill = await resolveSkill(client, projectId, skillQuery, "elitea-cli agents skills remove <agent> <skill>");
    throw notFoundError(`${skill.name} is not attached to ${where}`);
  }
  const skill = hits[0]!;
  try {
    await client.setSkillRelation(projectId, skill.id, { agentVersionId: version.id, attach: false });
  } catch (err) {
    if (err instanceof EliteaError && err.status === 404 && /is not attached/i.test(err.platform?.text ?? "")) throw notFoundError(`${skill.name} is not attached to ${where}`);
    const text = err instanceof EliteaError ? (err.platform?.text ?? "") : "";
    throw folderRefusal(err, /can not be updated/i.test(text) ? versionCreateHint("agent") : undefined);
  }
  if (printQuiet(skill.id)) return;
  const view = { agent: { id: details.id, name: details.name }, agent_version: { id: version.id, name: version.name }, skill: { id: skill.id, name: skill.name } };
  if (format !== "text") return printData(format, { ...view, status: "detached" });
  console.log(`Detached ${skill.name} from ${where}`);
}
