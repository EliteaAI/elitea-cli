import { AccessDeniedError, EliteaError } from "./elitea.js";
import { CliError, EXIT, usageError } from "./errors.js";

/**
 * Story #7997: EliteA folders (the social plugin's entity folders) that group items in the
 * Agents, Pipelines, Skills, Toolkits, MCPs and Credentials menus. No I/O here.
 */

/** The CLI's folder types; `credential` is the platform's `configuration`. */
export const FOLDER_TYPES = ["agent", "pipeline", "skill", "toolkit", "mcp", "credential"] as const;
export type FolderType = (typeof FOLDER_TYPES)[number];

/** What the platform calls a folder type (`entity_type`). */
export type ApiFolderType = "agent" | "pipeline" | "skill" | "toolkit" | "mcp" | "configuration";

export const apiType = (t: FolderType): ApiFolderType => (t === "credential" ? "configuration" : t);
export const cliType = (t: string): FolderType | string => (t === "configuration" ? "credential" : t);

/** The UI menu a type's items are listed in (AC-17's <List>). */
export const LIST_NAME: Record<FolderType, string> = {
  agent: "Agents",
  pipeline: "Pipelines",
  skill: "Skills",
  toolkit: "Toolkits",
  mcp: "MCPs",
  credential: "Credentials",
};

/** A folder as `GET folders` / `GET folder` answer it. */
export interface Folder {
  id: number;
  uuid?: string;
  name: string;
  entity_type: string;
  meta?: { is_pinned?: boolean; [key: string]: unknown } | null;
  owner_id?: number;
  created_at?: string;
  updated_at?: string | null;
  /** `full` or `read_only` (a folder rule in a team project); no_access folders are not listed. */
  access_level?: string;
  /** Only with include_counts. */
  entities_count?: number;
  [key: string]: unknown;
}

export interface FolderItem {
  entity_id: number;
  entity_type: string;
  sort_name?: string;
}

export const READ_ONLY_TEXT = "You have read-only access to this folder";
export const FOLDERS_DOWN = "Folder names are not available right now";
export const MAX_NAME = 128;

/** `--type` (AC-0): one of the six; anything else → exit 2. */
export function parseFolderType(value: string): FolderType {
  const v = value.trim().toLowerCase();
  if ((FOLDER_TYPES as readonly string[]).includes(v)) return v as FolderType;
  throw usageError(`Unknown type '${value}'. Use one of: ${FOLDER_TYPES.join(", ")}`);
}

/** A folder's CLI type; undefined for a type the CLI does not know. */
export function typeOfFolder(f: Pick<Folder, "entity_type">): FolderType | undefined {
  const t = cliType(f.entity_type);
  return (FOLDER_TYPES as readonly string[]).includes(t) ? (t as FolderType) : undefined;
}

/** "a skill", "an agent", "an MCP". */
export function withArticle(t: string): string {
  const word = t === "mcp" ? "MCP" : t;
  return `${/^[aeiouAEIOU]|^MCP/.test(word) ? "an" : "a"} ${word}`;
}

/** The type as a word in sentences ("MCP" for mcp). */
export const typeWord = (t: string) => (t === "mcp" ? "MCP" : t);

/** AC-9: trimmed first; empty or over 128 Unicode characters → exit 2, nothing sent. */
export function checkFolderName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw usageError("Folder name is required");
  if ([...trimmed].length > MAX_NAME) throw usageError(`Folder name must be ${MAX_NAME} characters or less`);
  return trimmed;
}

export const isPinned = (f: Pick<Folder, "meta">) => f.meta?.is_pinned === true;
export const accessOf = (f: Pick<Folder, "access_level">) => (f.access_level === "read_only" ? "read-only" : "full");
export const isReadOnly = (f: Pick<Folder, "access_level">) => f.access_level === "read_only";

/** AC-2: pinned folders first, then by name (any case). */
export function sortFolders<T extends Pick<Folder, "meta" | "name">>(folders: T[]): T[] {
  return [...folders].sort((a, b) => Number(isPinned(b)) - Number(isPinned(a)) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

export const duplicateText = (type: FolderType | string, name: string) => `A '${typeWord(cliType(type))}' folder named '${name}' already exists`;

/** The folder another folder of the same type already uses this name (any case); never `self`. */
export function nameTaken<T extends Pick<Folder, "id" | "name">>(folders: T[], name: string, self?: number): T | undefined {
  const lower = name.trim().toLowerCase();
  return folders.find((f) => f.id !== self && f.name.trim().toLowerCase() === lower);
}

/** Folders whose name is `query` in any case (AC-0: exact, not a part). */
export function foldersNamed<T extends Pick<Folder, "name">>(folders: T[], query: string): T[] {
  const exact = folders.filter((f) => f.name === query);
  if (exact.length) return exact;
  const lower = query.trim().toLowerCase();
  return folders.filter((f) => f.name.trim().toLowerCase() === lower);
}

/** "No folder named 'x'. Folders: a, b" (AC-0, exit 5). */
export const noFolderNamed = (query: string, folders: Array<Pick<Folder, "name">>) =>
  `No folder named '${query}'. Folders: ${folders.length ? folders.map((f) => f.name).join(", ") : "(none)"}`;

export const noFolderWithId = (id: number | string) => `No folder with id ${id}`;

/** The platform's own words of a refusal, else the CLI's message. */
export const platformWords = (err: unknown): string => (err instanceof EliteaError && err.platform?.text) || (err as Error).message;

/**
 * Folder refusals by text, since the routes answer most of them with 400/404 rather than 403
 * (§2): the read-only text → exit 4; a duplicate name → exit 6 (in the CLI's type words);
 * anything else keeps its status' exit code with the platform's text.
 */
export function folderError(err: unknown): unknown {
  if (!(err instanceof EliteaError)) return err;
  if (err instanceof AccessDeniedError) return err;
  const text = err.platform?.text;
  if (!text) return err;
  if (text.includes(READ_ONLY_TEXT)) return new CliError(READ_ONLY_TEXT, EXIT.denied);
  const dup = text.match(/^A '([^']+)' folder named '(.*)' already exists$/s);
  if (dup) return new CliError(duplicateText(dup[1]!, dup[2]!), EXIT.conflict);
  if (err.status === 404) return new CliError(text, EXIT.notFound);
  if ([400, 409, 422].includes(err.status)) return new CliError(text, EXIT.conflict);
  return err;
}

/** How one item of a multi-item move failed (AC-14). */
export type FailureKind = "denied" | "notFound" | "other";

export function failureKind(err: unknown): FailureKind {
  if (err instanceof AccessDeniedError) return "denied";
  if (err instanceof CliError) return err.exitCode === EXIT.denied ? "denied" : err.exitCode === EXIT.notFound ? "notFound" : "other";
  if (err instanceof EliteaError) {
    if (err.platform?.text?.includes(READ_ONLY_TEXT)) return "denied";
    if (err.status === 404 || /not found/i.test(err.platform?.text ?? "")) return "notFound";
  }
  return "other";
}

/** AC-14: 0 none failed; 4 every failure read-only; 5 every failure not found; else 6. */
export function moveExit(failures: FailureKind[]): number {
  if (failures.length === 0) return EXIT.ok;
  if (failures.every((f) => f === "denied")) return EXIT.denied;
  if (failures.every((f) => f === "notFound")) return EXIT.notFound;
  return EXIT.conflict;
}

/** Ids in chunks of `size` (the list routes take at most 100 ids). */
export function chunks<T>(items: T[], size = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
