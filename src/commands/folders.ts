import { confirm } from "@inquirer/prompts";
import { ctx } from "../context.js";
import { findCredentials, titleOf } from "../credentialsCore.js";
import { AccessDeniedError, AuthError, type Credential, type EliteaAgent, type EliteaClient, EliteaError, type EliteaSkill, type Toolkit } from "../elitea.js";
import { CliError, EXIT, notFoundError, usageError } from "../errors.js";
import {
  FOLDERS_DOWN,
  FOLDER_TYPES,
  type FailureKind,
  type Folder,
  type FolderType,
  LIST_NAME,
  READ_ONLY_TEXT,
  accessOf,
  apiType,
  checkFolderName,
  duplicateText,
  failureKind,
  folderError,
  foldersNamed,
  isPinned,
  isReadOnly,
  moveExit,
  nameTaken,
  noFolderNamed,
  noFolderWithId,
  parseFolderType,
  platformWords,
  sortFolders,
  typeOfFolder,
  typeWord,
  withArticle,
} from "../foldersCore.js";
import { type OutputFormat, formatTable, parseFormat, printData, printQuiet } from "../output.js";
import { findAgents, isPipeline } from "../resolve.js";
import { isInteractive } from "../session.js";
import { findToolkits, toolkitName } from "../toolkitsCore.js";
import { projectSession } from "./common.js";

/**
 * `folders …` (story #7997): EliteA folders that group items in the Agents, Pipelines, Skills,
 * Toolkits, MCPs and Credentials menus, and the FOLDER column / --in-folder of the list commands.
 * Not folders on disk (`skills create|pull|push <folder>` are those).
 */

export interface FolderOptions {
  type?: string;
  search?: string;
  to?: string;
  toFolder?: string;
  /** `--no-folder` sets it false. */
  folder?: boolean;
  mcp?: boolean;
  yes?: boolean;
  project?: string;
  output?: string;
  json?: boolean;
}

interface Session {
  client: EliteaClient;
  projectId: number;
}

// ---------------------------------------------------------------------------------------------
// Items of a type: what a folder holds
// ---------------------------------------------------------------------------------------------

/** One agent, pipeline, skill, toolkit, MCP or credential, with the folder the list row names. */
export interface Item {
  id: number;
  name: string;
  type: FolderType;
  folder_id?: number | null;
  folder_name?: string | null;
  raw: unknown;
}

type FolderFields = { folder_id?: number | null; folder_name?: string | null };
const fields = (row: unknown): FolderFields => {
  const r = row as FolderFields;
  return { folder_id: r.folder_id ?? null, folder_name: r.folder_name ?? null };
};

/**
 * The items of `type`'s list (agents come with pipelines, toolkits with MCPs), or only `ids`. A
 * credential folder holds this project's credentials: shared ones are not read.
 */
export async function itemsOf(s: Session, type: FolderType, ids?: number[]): Promise<Item[]> {
  const { client, projectId } = s;
  if (ids?.length === 0) return [];
  if (type === "agent" || type === "pipeline") {
    const rows = await client.listAgents(projectId, { type: "all", ids });
    return rows.map((a: EliteaAgent) => ({ id: a.id, name: a.name, type: isPipeline(a) ? "pipeline" : "agent", ...fields(a), raw: a }));
  }
  if (type === "skill") {
    const rows = await client.listSkills(projectId, { ids });
    return rows.map((k: EliteaSkill) => ({ id: k.id, name: k.name, type: "skill", ...fields(k), raw: k }));
  }
  if (type === "toolkit" || type === "mcp") {
    const [plain, mcp] = await Promise.all([client.listToolkits(projectId, { ids }), client.listToolkits(projectId, { ids, mcp: true })]);
    const seen = new Set<number>();
    const items: Item[] = [];
    for (const [rows, t] of [[mcp, "mcp"], [plain, "toolkit"]] as const) {
      for (const k of rows as Toolkit[]) {
        if (seen.has(k.id)) continue;
        seen.add(k.id);
        items.push({ id: k.id, name: toolkitName(k), type: t, ...fields(k), raw: k });
      }
    }
    return items;
  }
  const rows = (await client.listCredentials(projectId, { ids })).filter((c) => c.project_id === projectId);
  return rows.map((c: Credential) => ({ id: c.id, name: titleOf(c), type: "credential", ...fields(c), raw: c }));
}

/** Items a name or id names, by the type's own naming rules (id, name, any case, unique part). */
function findItems(items: Item[], query: string, type: FolderType): Item[] {
  const byRaw = (raws: unknown[]) => raws.map((r) => items.find((i) => i.raw === r)!).filter(Boolean);
  if (type === "toolkit" || type === "mcp") return byRaw(findToolkits(items.map((i) => i.raw as Toolkit), query));
  if (type === "credential") return byRaw(findCredentials(items.map((i) => i.raw as Credential), query));
  return findAgents(items, query);
}

// ---------------------------------------------------------------------------------------------
// Naming a folder (AC-0)
// ---------------------------------------------------------------------------------------------

/** A folder of another type than the command's: carries the folder for AC-15's wording. */
export class FolderTypeError extends CliError {
  constructor(
    readonly folder: Folder,
    wanted: FolderType[],
  ) {
    const type = typeOfFolder(folder) ?? folder.entity_type;
    super(`Folder ${folder.id} is ${withArticle(type)} folder, not ${wanted.map(withArticle).join(" or ")} folder`, EXIT.conflict);
  }
}

/** A failed folder read where the folders are only a helper (list --in-folder, the FOLDER column). */
function down(err: unknown): unknown {
  if (err instanceof AuthError || err instanceof AccessDeniedError || err instanceof CliError) return err;
  return new CliError(FOLDERS_DOWN, EXIT.general);
}

/**
 * A folder by id or name (AC-0). A number is tried as an id first, then as a name; a name needs
 * `types` (exact, any case). With `types`, an id of another type → exit 6 (FolderTypeError).
 * `helper`: a failed read is "Folder names are not available right now", exit 1 (AC-7).
 */
export async function resolveFolder(s: Session, query: string, types: FolderType[] | undefined, opts: { counts?: boolean; helper?: boolean } = {}): Promise<Folder> {
  const q = query.trim();
  const fail = (err: unknown) => {
    throw opts.helper ? down(err) : err;
  };
  let mismatch: FolderTypeError | undefined;
  if (/^\d+$/.test(q)) {
    const byId = await s.client.getFolder(s.projectId, Number(q)).catch((err: unknown) => (err instanceof EliteaError && err.status === 404 ? undefined : fail(err)));
    if (byId) {
      const t = typeOfFolder(byId);
      if (!types || (t && types.includes(t))) return byId;
      mismatch = new FolderTypeError(byId, types);
    }
  }
  if (!types) {
    if (/^\d+$/.test(q)) throw notFoundError(noFolderWithId(q));
    throw usageError(`Give --type to name a folder by name (one of: ${FOLDER_TYPES.join(", ")}), or use its id`);
  }
  const lists = await Promise.all(types.map((t) => s.client.listFolders(s.projectId, apiType(t), { includeCounts: opts.counts }).catch(fail)));
  const all = lists.flatMap((l) => l as Folder[]);
  const hits = foldersNamed(all, q);
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1) {
    throw notFoundError(`Folder name '${q}' matches several: ${hits.map((f) => `${typeWord(typeOfFolder(f) ?? f.entity_type)} folder ${f.name} (${f.id})`).join(", ")} — use the id`);
  }
  if (mismatch) throw mismatch;
  if (/^\d+$/.test(q)) throw notFoundError(noFolderWithId(q));
  throw notFoundError(noFolderNamed(q, sortFolders(all)));
}

const optionalType = (opts: FolderOptions): FolderType[] | undefined => (opts.type === undefined ? undefined : [parseFolderType(opts.type)]);

function requireType(opts: FolderOptions, usage: string): FolderType {
  if (opts.type === undefined) throw usageError(`Give --type (one of: ${FOLDER_TYPES.join(", ")}): ${usage}`);
  return parseFolderType(opts.type);
}

/** The folder's CLI type; a type this CLI does not know is refused. */
function typeOf(f: Folder): FolderType {
  const t = typeOfFolder(f);
  if (!t) throw new CliError(`Folder ${f.id} is a '${f.entity_type}' folder, which elitea-cli does not handle`, EXIT.conflict);
  return t;
}

const withType = (f: Folder) => ({ ...f, type: typeOfFolder(f) ?? f.entity_type });

async function folderSession(opts: FolderOptions): Promise<Session> {
  const { client, projectId } = await projectSession(opts.project);
  return { client, projectId };
}

/** A write in a folder the user can only read: refused before anything is sent (AC-20). */
function writable(f: Folder): void {
  if (isReadOnly(f)) throw new CliError(READ_ONLY_TEXT, EXIT.denied);
}

// ---------------------------------------------------------------------------------------------
// list, show
// ---------------------------------------------------------------------------------------------

const yes = (b: boolean) => (b ? "yes" : "");

function folderRows(folders: Array<Folder & { type?: string }>, withTypeColumn: boolean): string[][] {
  return folders.map((f) => [
    ...(withTypeColumn ? [typeWord(String(f.type))] : []),
    String(f.id),
    f.name,
    String(f.entities_count ?? 0),
    yes(isPinned(f)),
    accessOf(f),
  ]);
}

function printFolders(rows: string[][], header: string[]): void {
  for (const line of formatTable(header, rows, process.stdout.columns)) console.log(line);
}

/** `folders list [--type t] [-s text]` (AC-2, AC-3). Returns the exit code. */
export async function listCommand(opts: FolderOptions): Promise<number> {
  const format = parseFormat(opts, true);
  const types = opts.type === undefined ? [...FOLDER_TYPES] : [parseFolderType(opts.type)];
  const s = await folderSession(opts);
  const reads = await Promise.allSettled(types.map((t) => s.client.listFolders(s.projectId, apiType(t), { query: opts.search, includeCounts: true })));
  const rows: Array<Folder & { type: FolderType }> = [];
  let failed = false;
  reads.forEach((r, i) => {
    const t = types[i]!;
    if (r.status === "fulfilled") rows.push(...sortFolders(r.value).map((f) => ({ ...f, type: t })));
    else if (types.length === 1) throw r.reason;
    else {
      failed = true;
      if (r.reason instanceof AuthError) throw r.reason;
      console.error(`${typeWord(t)} folders: not read (${platformWords(r.reason).split("\n")[0]})`);
    }
  });
  if (format !== "text") printData(format, rows);
  else if (rows.length === 0) console.error("No folders");
  else if (opts.type === undefined) printFolders(folderRows(rows, true), ["TYPE", "ID", "NAME", "ITEMS", "PINNED", "ACCESS"]);
  else printFolders(folderRows(rows, false), ["ID", "NAME", "ITEMS", "PINNED", "ACCESS"]);
  // "any other error" (README, Exit codes): some types were not read.
  return failed ? EXIT.general : EXIT.ok;
}

export const NOT_AVAILABLE = "(not available)";

/** `folders show <folder> [--type t]` (AC-4): the folder and every item, names from the type's list. */
export async function showCommand(query: string, opts: FolderOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const s = await folderSession(opts);
  const folder = await resolveFolder(s, query, optionalType(opts));
  const type = typeOf(folder);
  const { total, items } = await s.client.listFolderItems(s.projectId, folder.id);
  const ids = items.map((i) => i.entity_id);
  const names = new Map((await itemsOf(s, type, ids)).map((i) => [i.id, i.name]));
  const rows = items.map((i) => ({ id: i.entity_id, name: names.get(i.entity_id) ?? null }));
  if (format !== "text") {
    printData(format, { folder: { ...withType(folder), entities_count: total }, items: rows });
    return;
  }
  console.log(`Folder:  ${folder.name} (${folder.id})`);
  console.log(`Type:    ${typeWord(type)}`);
  console.log(`Pinned:  ${isPinned(folder) ? "yes" : "no"}`);
  console.log(`Access:  ${accessOf(folder)}`);
  console.log(`Items:   ${total}`);
  if (rows.length === 0) {
    console.error(`No items in '${folder.name}'`);
    return;
  }
  console.log("");
  for (const line of formatTable(["ID", "NAME"], rows.map((r) => [String(r.id), r.name ?? NOT_AVAILABLE]), process.stdout.columns)) console.log(line);
}

// ---------------------------------------------------------------------------------------------
// create, rename, pin, delete
// ---------------------------------------------------------------------------------------------

function written(format: OutputFormat, folder: Folder, text: string): void {
  if (printQuiet(folder.id)) return;
  if (format !== "text") printData(format, withType(folder));
  else console.log(text);
}

/** `folders create <name> --type t` (AC-8, AC-9). */
export async function createCommand(name: string, opts: FolderOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const type = requireType(opts, `elitea-cli folders create "${name}" --type skill`);
  const clean = checkFolderName(name);
  const s = await folderSession(opts);
  let folder: Folder;
  try {
    folder = await s.client.createFolder(s.projectId, apiType(type), clean);
  } catch (err) {
    throw folderError(err);
  }
  written(format, folder, `Created ${typeWord(type)} folder '${folder.name}' (${folder.id})`);
}

/** `folders rename <folder> <new name>` (AC-10, AC-10a): duplicates are checked first (the server answers 404). */
export async function renameCommand(query: string, newName: string, opts: FolderOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const clean = checkFolderName(newName);
  const s = await folderSession(opts);
  const folder = await resolveFolder(s, query, optionalType(opts));
  const type = typeOf(folder);
  if (clean === folder.name) {
    console.log("No changes");
    return;
  }
  writable(folder);
  const taken = () => s.client.listFolders(s.projectId, apiType(type)).then((all) => nameTaken(all, clean, folder.id));
  if (await taken()) throw new CliError(duplicateText(type, clean), EXIT.conflict);
  let renamed: Folder;
  try {
    renamed = await s.client.renameFolder(s.projectId, folder.id, clean);
  } catch (err) {
    const mapped = folderError(err);
    if (mapped instanceof CliError && mapped.exitCode !== EXIT.notFound) throw mapped;
    if (!(err instanceof EliteaError) || err.status !== 404) throw mapped;
    // AC-10a: refused after the check — someone took the name, or the folder is gone.
    const gone = await s.client.getFolder(s.projectId, folder.id).then(
      () => false,
      (e: unknown) => e instanceof EliteaError && e.status === 404,
    );
    if (gone) throw notFoundError(noFolderWithId(folder.id));
    if (await taken().catch(() => undefined)) throw new CliError(duplicateText(type, clean), EXIT.conflict);
    throw mapped;
  }
  written(format, renamed, `Renamed folder '${folder.name}' to '${renamed.name ?? clean}'`);
}

/** `folders pin|unpin <folder>` (AC-11): the pin is the project's, not the user's. */
export async function pinCommand(query: string, pinned: boolean, opts: FolderOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const s = await folderSession(opts);
  const folder = await resolveFolder(s, query, optionalType(opts));
  typeOf(folder);
  if (isPinned(folder) === pinned) {
    if (!ctx.quiet) console.log(`'${folder.name}' is already ${pinned ? "pinned" : "unpinned"}`);
    return;
  }
  writable(folder);
  let changed: Folder;
  try {
    changed = await s.client.pinFolder(s.projectId, folder.id, pinned);
  } catch (err) {
    throw folderError(err);
  }
  written(format, changed, `${pinned ? "Pinned" : "Unpinned"} '${folder.name}'`);
}

/** `folders delete <folder>` (AC-17, AC-18): the folder only; its items go back to the list. */
export async function deleteCommand(query: string, opts: FolderOptions): Promise<void> {
  const s = await folderSession(opts);
  const folder = await resolveFolder(s, query, optionalType(opts), { counts: true });
  const type = typeOf(folder);
  writable(folder);
  const count = folder.entities_count ?? (await s.client.listFolderItems(s.projectId, folder.id, { limit: 1 })).total;
  if (!(opts.yes || ctx.yes)) {
    if (!isInteractive()) throw usageError(`Refusing to delete folder '${folder.name}' without --yes in a non-interactive shell`);
    const ok = await confirm({
      message: `Delete folder '${folder.name}'? Its ${count} item(s) are not deleted; they go back to the ${LIST_NAME[type]} list.`,
      default: false,
    });
    if (!ok) return;
  }
  try {
    await s.client.deleteFolder(s.projectId, folder.id);
  } catch (err) {
    throw folderError(err);
  }
  if (!printQuiet(folder.id)) console.log(`Deleted folder '${folder.name}'; its items stay in the ${LIST_NAME[type]} list`);
}

// ---------------------------------------------------------------------------------------------
// move in and out (AC-12…AC-16b)
// ---------------------------------------------------------------------------------------------

/** What a command says when an item is of the other type of its list: `actual` is the item's. */
export type MismatchHint = (actual: FolderType) => string;

const folderHint: MismatchHint = (actual) => `use --type ${actual}`;

export const GROUP_HINTS: Partial<Record<FolderType, Partial<Record<FolderType, string>>>> = {
  agent: { pipeline: "use pipelines move" },
  pipeline: { agent: "use agents move" },
  toolkit: { mcp: "add --mcp" },
  mcp: { toolkit: "leave out --mcp" },
};

interface Outcome {
  item: string;
  id?: number;
  name?: string;
  status: "moved" | "removed" | "already" | "no_folder" | "failed";
  error?: string;
  kind?: FailureKind;
  /** The CLI's whole message, for a single item (not in JSON). */
  full?: string;
}

const firstLine = (err: unknown) => {
  const mapped = folderError(err);
  return (mapped instanceof AccessDeniedError ? (mapped.platform?.text ?? mapped.message) : platformWords(mapped)).split("\n")[0]!;
};

/**
 * Move every item into `target`, or out of its folder (`target` null). Names are checked first:
 * an item of the list's other type → exit 2 with `hint`, nothing sent. Then one request per item;
 * a failure does not stop the rest (AC-14). Returns the exit code.
 */
type Resolved = Array<{ query: string; item?: Item; outcome?: Outcome }>;

/** The items the names name; an item of the list's other type → exit 2 with `hint`, before anything else. */
async function resolveItems(s: Session, type: FolderType, queries: string[], hint: MismatchHint): Promise<Resolved> {
  const items = await itemsOf(s, type);
  const resolved: Resolved = queries.map((query) => {
    const hits = findItems(items, query, type);
    if (hits.length === 1) return { query, item: hits[0]! };
    const error = hits.length > 1 ? `matches several: ${hits.map((i) => `${i.name} (${i.id})`).join(", ")}` : "not found";
    return { query, outcome: { item: query, status: "failed", error, kind: "notFound" } };
  });
  for (const r of resolved) {
    if (r.item && r.item.type !== type) throw usageError(`'${r.item.name}' is ${withArticle(r.item.type)}; ${hint(r.item.type)}`);
  }
  return resolved;
}

async function moveItems(s: Session, type: FolderType, queries: string[], target: Folder | null, format: OutputFormat, hint: MismatchHint, known?: Resolved): Promise<number> {
  const resolved = known ?? (await resolveItems(s, type, queries, hint));
  const outcomes: Outcome[] = [];
  const say = (line: string) => format === "text" && !ctx.quiet && console.log(line);
  const seen = new Set<number>();
  for (const r of resolved) {
    if (!r.item) {
      outcomes.push(r.outcome!);
      continue;
    }
    const it = r.item;
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    const base = { item: r.query, id: it.id, name: it.name };
    if (target && it.folder_id === target.id) {
      say(`'${it.name}' is already in '${target.name}'`);
      outcomes.push({ ...base, status: "already" });
      continue;
    }
    if (!target && it.folder_id == null) {
      say(`'${it.name}' is in no folder`);
      outcomes.push({ ...base, status: "no_folder" });
      continue;
    }
    try {
      await s.client.moveToFolder(s.projectId, apiType(type), it.id, target?.id ?? null);
      if (target) say(`Moved ${typeWord(type)} '${it.name}' to '${target.name}'`);
      else say(`Removed ${typeWord(type)} '${it.name}' from '${it.folder_name ?? it.folder_id}'`);
      outcomes.push({ ...base, status: target ? "moved" : "removed" });
    } catch (err) {
      if (err instanceof AuthError) throw err;
      const mapped = folderError(err);
      // One item: the whole message, as other commands print a 403 ("… your role … does not allow this").
      const full = mapped instanceof AccessDeniedError ? mapped.message : undefined;
      outcomes.push({ ...base, status: "failed", error: firstLine(err), kind: failureKind(mapped), ...(full ? { full } : {}) });
    }
  }

  const failures = outcomes.filter((o) => o.status === "failed");
  const toMove = outcomes.filter((o) => o.status !== "already" && o.status !== "no_folder").length;
  const done = outcomes.filter((o) => o.status === "moved" || o.status === "removed").length;
  const code = moveExit(failures.map((f) => f.kind!));
  if (format !== "text") {
    printData(format, outcomes.map(({ kind: _k, full: _f, ...o }) => o));
    return code;
  }
  if (queries.length === 1 && failures.length === 1) {
    const f = failures[0]!;
    const word = typeWord(type);
    console.error(`error: ${f.id === undefined ? `${word.charAt(0).toUpperCase()}${word.slice(1)} '${f.item}' ${f.error}` : (f.full ?? f.error)}`);
    return code;
  }
  if (queries.length > 1) {
    const verb = target ? "Moved" : "Removed";
    if (!ctx.quiet || failures.length) console.log(`${verb} ${done} of ${toMove}`);
    for (const f of failures) console.error(`Not ${verb.toLowerCase()}: '${f.name ?? f.item}': ${f.error}`);
  }
  return code;
}

/** `folders move <item>… --to <folder> [--type t]` (AC-12, AC-14, AC-15). */
export async function moveCommand(queries: string[], opts: FolderOptions): Promise<number> {
  const format = parseFormat(opts, true);
  if (!opts.to) throw usageError('Give --to <folder>: elitea-cli folders move <item>… --to "<folder>" --type <type>');
  const wanted = optionalType(opts);
  const s = await folderSession(opts);
  return moveTo(s, queries, opts.to, wanted, format, folderHint);
}

async function moveTo(s: Session, queries: string[], to: string, wanted: FolderType[] | undefined, format: OutputFormat, hint: MismatchHint): Promise<number> {
  // Items first: an MCP given to `toolkits move` says "add --mcp" rather than "no such toolkit folder".
  const known = wanted ? await resolveItems(s, wanted[0]!, queries, hint) : undefined;
  let folder: Folder;
  try {
    folder = await resolveFolder(s, to, wanted);
  } catch (err) {
    // AC-15: a folder of another type, said with the items' type.
    if (err instanceof FolderTypeError && wanted) {
      const ft = typeOfFolder(err.folder) ?? err.folder.entity_type;
      const items = queries.length === 1 ? `'${queries[0]}' is ${withArticle(wanted[0]!)}` : `the items are ${typeWord(wanted[0]!)}s`;
      throw new CliError(`'${err.folder.name}' is ${withArticle(ft)} folder; ${items}`, EXIT.conflict);
    }
    throw err;
  }
  const type = wanted?.[0] ?? typeOf(folder);
  writable(folder);
  return moveItems(s, type, queries, folder, format, hint, known);
}

/** `folders remove <item>… --type t` (AC-13): out of their folders; the items stay. */
export async function removeCommand(queries: string[], opts: FolderOptions): Promise<number> {
  const format = parseFormat(opts, true);
  const type = requireType(opts, "elitea-cli folders remove <item>… --type <type>");
  const s = await folderSession(opts);
  return removeFrom(s, type, queries, format, folderHint);
}

async function removeFrom(s: Session, type: FolderType, queries: string[], format: OutputFormat, hint: MismatchHint): Promise<number> {
  // The rows' folder fields are missing when the folder service is down: "in no folder" would be wrong.
  await s.client.listFolders(s.projectId, apiType(type)).catch((err: unknown) => {
    throw down(err);
  });
  return moveItems(s, type, queries, null, format, hint);
}

/** `agents|pipelines|skills|toolkits|credentials move <item>… --to-folder <f> | --no-folder` (AC-16…AC-16b). */
export async function groupMoveCommand(type: FolderType, queries: string[], opts: FolderOptions): Promise<number> {
  const format = parseFormat(opts, true);
  const out = opts.folder === false;
  if (out === (opts.toFolder !== undefined)) throw usageError("Give --to-folder or --no-folder");
  const t: FolderType = type === "toolkit" && opts.mcp ? "mcp" : type;
  const hints = GROUP_HINTS[t] ?? {};
  const hint: MismatchHint = (actual) => hints[actual] ?? `use ${actual === "mcp" ? "toolkits" : actual + "s"} move`;
  const s = await folderSession(opts);
  return out ? removeFrom(s, t, queries, format, hint) : moveTo(s, queries, opts.toFolder!, [t], format, hint);
}

// ---------------------------------------------------------------------------------------------
// The list commands: FOLDER column (AC-5, AC-7) and --in-folder (AC-6)
// ---------------------------------------------------------------------------------------------

/**
 * The FOLDER cell of a list row. The platform's rows carry folder_id/folder_name only for items in
 * a folder, and the same shape when its folder service failed: one folders read tells them apart.
 * Down → every cell is "?" and `down` is true (the caller says FOLDERS_DOWN when it shows rows).
 */
export async function folderColumn(client: EliteaClient, projectId: number, type: FolderType): Promise<{ cell: (row: unknown) => string; down: boolean }> {
  const up = await client.listFolders(projectId, apiType(type)).then(
    () => true,
    (err: unknown) => {
      if (err instanceof AuthError) throw err;
      return false;
    },
  );
  if (!up) return { cell: () => "?", down: true };
  return {
    cell: (row) => {
      const f = fields(row);
      return f.folder_id == null ? "" : (f.folder_name ?? "?");
    },
    down: false,
  };
}

export type InFolder = { none: true } | { none: false; folder: Folder; ids: number[] };

/**
 * `--in-folder <name|id|none>` of a list command whose items are of `types` (agents list without
 * --type: agent and pipeline folders). A folder → its item ids, every page, newest id first.
 */
export async function inFolder(client: EliteaClient, projectId: number, types: FolderType[], value: string | undefined): Promise<InFolder | undefined> {
  if (value === undefined) return undefined;
  const s = { client, projectId };
  if (value.trim().toLowerCase() === "none") {
    await client.listFolders(projectId, apiType(types[0]!)).catch((err: unknown) => {
      throw down(err);
    });
    return { none: true };
  }
  const folder = await resolveFolder(s, value, types, { helper: true });
  const { items } = await client.listFolderItems(projectId, folder.id).catch((err: unknown) => {
    throw err instanceof EliteaError && err.status === 404 ? notFoundError(noFolderWithId(folder.id)) : down(err);
  });
  const ids = [...new Set(items.map((i) => i.entity_id))].sort((a, b) => b - a);
  return { none: false, folder, ids };
}

/** Rows a --in-folder keeps: those in no folder for `none`; a folder's rows come from its ids. */
export function keepRows<T>(rows: T[], filter: InFolder | undefined): T[] {
  if (!filter) return rows;
  if (filter.none) return rows.filter((r) => fields(r).folder_id == null);
  const ids = new Set(filter.ids);
  return rows.filter((r) => ids.has((r as { id: number }).id));
}

/** The ids a list read is limited to (undefined: no limit). */
export const idsOf = (filter: InFolder | undefined): number[] | undefined => (filter && !filter.none ? filter.ids : undefined);

export const IN_FOLDER_HELP = "only items in this EliteA folder (name or id); none = items in no folder";
