import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { CliError, EXIT } from "./errors.js";
import { ignoreMatcher } from "./ignore.js";

/**
 * A skill as a local folder (story #7930): `<folder>/SKILL.md` (frontmatter `name`, `description`;
 * the body is the version's instructions) and every other file a skill file at the same relative
 * path. Reading and checking the folder, and comparing it with a version's files. No network.
 */

type Doc = Record<string, unknown>;

export const SKILL_MD = "SKILL.md";
export const IGNORE_FILE = ".eliteaignore";
/** Never sent (AC-7): VCS and OS litter. The ignore file itself is the CLI's, not the skill's. */
const ALWAYS_SKIPPED_DIRS = new Set([".git", "__MACOSX"]);
const ALWAYS_SKIPPED_FILES = new Set([".DS_Store", IGNORE_FILE]);

/** The platform's rules (elitea_core models/pd/skill.py, utils/skill_files.py). */
export const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const RESERVED_NAME_WORDS = ["claude", "anthropic"] as const;
export const MAX_NAME_LENGTH = 64;
export const MAX_PATH_LENGTH = 1024;
export const MAX_PATH_DEPTH = 16;

export const NAME_RULE = "Skill name must be lowercase letters, digits and hyphens, at most 64 characters, without 'claude' or 'anthropic'";
export const FRONTMATTER_RULE = "SKILL.md needs 'name' and 'description' in its frontmatter";

const refused = (message: string) => new CliError(message, EXIT.conflict);

export interface LocalFile {
  /** Relative, `/`-separated: the skill file path. */
  path: string;
  size: number;
  sha256: string;
  data: Buffer;
}

export interface SkillFolder {
  dir: string;
  name: string;
  description: string;
  frontmatter: Doc;
  /** The body of SKILL.md as written (the version's instructions). */
  instructions: string;
  /** SKILL.md as it is on disk. */
  skillMd: string;
  files: LocalFile[];
  /** Relative paths of symbolic links that were not followed (AC-6e). */
  skippedLinks: string[];
}

export const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** AC-6b: the name rule, as the platform checks it. */
export function checkSkillName(name: string): void {
  if (name.length > MAX_NAME_LENGTH || !SKILL_NAME_RE.test(name) || RESERVED_NAME_WORDS.some((w) => name.includes(w))) throw refused(NAME_RULE);
}

/** AC-6c: why the platform would refuse this path, or undefined. Mirrors normalize_skill_file_path. */
export function badPathReason(path: string): string | undefined {
  const parts = path.split("/");
  if (!path || path.includes("\\") || path.includes("\0") || parts[0]!.includes(":") || parts.some((p) => p === "" || p === "." || p === "..")) {
    return "not a relative path under the skill folder";
  }
  if (path.length > MAX_PATH_LENGTH) return `longer than ${MAX_PATH_LENGTH} characters`;
  if (parts.length > MAX_PATH_DEPTH) return `nested deeper than ${MAX_PATH_DEPTH} folders`;
  return undefined;
}

export interface ParsedSkillMd {
  frontmatter: Doc;
  body: string;
}

/**
 * SKILL.md split as the platform splits it (parse_skill_md): a `---` YAML block, then the body.
 * A missing or broken frontmatter, or one without name/description → AC-6a, exit 6.
 */
export function parseSkillMd(text: string): ParsedSkillMd {
  const normalized = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").trim();
  if (!normalized.startsWith("---")) throw refused(FRONTMATTER_RULE);
  const close = normalized.indexOf("\n---", 3);
  if (close < 0) throw refused(`${FRONTMATTER_RULE}: the frontmatter has no closing ---`);
  let frontmatter: unknown;
  try {
    frontmatter = parseYaml(normalized.slice(3, close));
  } catch (err) {
    throw refused(`SKILL.md: the frontmatter is not valid YAML: ${(err as Error).message.split("\n")[0]}`);
  }
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) throw refused(FRONTMATTER_RULE);
  const fm = frontmatter as Doc;
  const filled = (v: unknown) => typeof v === "string" && v.trim() !== "";
  if (!filled(fm.name) || !filled(fm.description)) throw refused(FRONTMATTER_RULE);
  // The rest of the closing line (normally nothing) belongs to the delimiter.
  const afterClose = normalized.indexOf("\n", close + 4);
  // As the platform reads it: the body without surrounding blank space.
  const body = afterClose < 0 ? "" : normalized.slice(afterClose + 1).trim();
  return { frontmatter: fm, body };
}

/**
 * What the platform stores as the instructions: the body without surrounding blank space
 * (import strips it, export writes `---\n\n<instructions>`), so a pulled folder compares equal.
 */
export const comparableInstructions = (text: string | null | undefined) => (text ?? "").replace(/\r\n?/g, "\n").trim();

interface Walked {
  files: Array<{ path: string; abs: string }>;
  links: string[];
}

async function walk(root: string, ignored: (path: string, isDir: boolean) => boolean): Promise<Walked> {
  const out: Walked = { files: [], links: [] };
  async function visit(rel: string): Promise<void> {
    const abs = rel ? join(root, ...rel.split("/")) : root;
    const entries = await readdir(abs, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        out.links.push(path);
        continue;
      }
      if (entry.isDirectory()) {
        if (ALWAYS_SKIPPED_DIRS.has(entry.name) || ignored(path, true)) continue;
        await visit(path);
      } else if (entry.isFile()) {
        if (ALWAYS_SKIPPED_FILES.has(entry.name) || ignored(path, false)) continue;
        out.files.push({ path, abs: join(abs, entry.name) });
      }
    }
  }
  await visit("");
  return out;
}

/**
 * The folder as a skill (AC-4, AC-6…AC-7): SKILL.md checked (exit 6), every other file read with
 * its sha256, symlinks and ignored paths left out. Nothing is sent; a refusal names its reason.
 */
export async function readSkillFolder(dir: string): Promise<SkillFolder> {
  let isDir: boolean;
  try {
    isDir = (await stat(dir)).isDirectory();
  } catch {
    throw new CliError(`${dir} has no ${SKILL_MD}`, EXIT.conflict);
  }
  if (!isDir) throw new CliError(`${dir} is not a folder`, EXIT.usage);

  let skillMd: string;
  try {
    skillMd = await readFile(join(dir, SKILL_MD), "utf8");
  } catch {
    throw refused(`${dir} has no ${SKILL_MD}`);
  }
  const { frontmatter, body } = parseSkillMd(skillMd);
  const name = String(frontmatter.name).trim();
  checkSkillName(name);

  let ignoreText = "";
  try {
    ignoreText = await readFile(join(dir, IGNORE_FILE), "utf8");
  } catch {
    // no ignore file
  }
  const ignored = ignoreMatcher(ignoreText);
  const walked = await walk(dir, ignored);

  // A plugin folder would be imported as a Claude plugin (all its skills), not as this skill.
  if (walked.files.some((f) => f.path === ".claude-plugin/plugin.json")) {
    throw refused(`${dir} is a Claude plugin (.claude-plugin/plugin.json): import its ZIP with elitea-cli skills import <file>`);
  }
  const files: LocalFile[] = [];
  for (const f of walked.files) {
    // SKILL.md is the instructions, never a file.
    if (f.path === SKILL_MD) continue;
    if (f.path.toLowerCase() === SKILL_MD.toLowerCase()) throw refused(`${f.path}: not allowed as a skill file path (SKILL.md is the instructions)`);
    const reason = badPathReason(f.path);
    if (reason) throw refused(`${f.path}: not allowed as a skill file path (${reason})`);
    const data = await readFile(f.abs);
    files.push({ path: f.path, size: data.length, sha256: sha256(data), data });
  }
  const seen = new Map<string, string>();
  for (const f of files) {
    const key = f.path.toLowerCase();
    const other = seen.get(key);
    if (other) throw refused(`${f.path}: not allowed as a skill file path (EliteA compares paths without case: it clashes with ${other})`);
    seen.set(key, f.path);
  }
  return { dir, name, description: String(frontmatter.description), frontmatter, instructions: body, skillMd, files, skippedLinks: walked.links };
}

/** One file of a version, as `skill_files` lists it. */
export interface RemoteFile {
  path: string;
  size: number;
  sha256: string;
  content_type?: string;
  is_text?: boolean;
}

export interface FilePlan {
  added: LocalFile[];
  changed: LocalFile[];
  unchanged: LocalFile[];
  /** On EliteA, not in the folder: kept, or deleted with --delete (AC-11). */
  onlyRemote: RemoteFile[];
}

/** AC-10, AC-11: the folder against the version's files, by path and sha256. */
export function planFiles(local: LocalFile[], remote: RemoteFile[]): FilePlan {
  const byPath = new Map(remote.map((r) => [r.path, r]));
  const plan: FilePlan = { added: [], changed: [], unchanged: [], onlyRemote: [] };
  for (const f of local) {
    const r = byPath.get(f.path);
    if (!r) plan.added.push(f);
    else if (r.sha256 === f.sha256) plan.unchanged.push(f);
    else plan.changed.push(f);
    byPath.delete(f.path);
  }
  plan.onlyRemote = [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  return plan;
}

/** The ZIP members `skill_import` takes for a folder: `<name>/SKILL.md` and the files under `<name>/`. */
export function packageEntries(folder: SkillFolder): Array<{ path: string; data: Uint8Array }> {
  return [
    { path: `${folder.name}/${SKILL_MD}`, data: Buffer.from(folder.skillMd, "utf8") },
    ...folder.files.map((f) => ({ path: `${folder.name}/${f.path}`, data: f.data })),
  ];
}

/**
 * An exported skill's members without the ZIP's top folder (AC-9): `SKILL.md` and the files at
 * their own paths. A member that would leave the folder is refused.
 */
export function unpackExport(entries: Array<{ path: string; data: Uint8Array }>): { skillMd: string; files: Array<{ path: string; data: Uint8Array }> } {
  const md = entries.find((e) => e.path === SKILL_MD || (e.path.split("/").length === 2 && e.path.endsWith(`/${SKILL_MD}`)));
  if (!md) throw new CliError(`The export from EliteA has no ${SKILL_MD}`, EXIT.general);
  const root = md.path.slice(0, -SKILL_MD.length);
  const files: Array<{ path: string; data: Uint8Array }> = [];
  for (const e of entries) {
    if (e === md) continue;
    if (!e.path.startsWith(root)) throw new CliError(`The export from EliteA has '${e.path}' outside its skill folder`, EXIT.general);
    const path = e.path.slice(root.length);
    if (badPathReason(path)) throw new CliError(`The export from EliteA has an unsafe path '${e.path}'`, EXIT.general);
    files.push({ path, data: e.data });
  }
  return { skillMd: Buffer.from(md.data).toString("utf8"), files };
}

/** The version a pulled SKILL.md came from (`metadata.elitea-version`; none for base). */
export function frontmatterVersion(frontmatter: Doc): string | undefined {
  const meta = frontmatter.metadata;
  const v = meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Doc)["elitea-version"] : undefined;
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** The file name a Content-Disposition header gives (`filename*=UTF-8''…` first), without folders. */
export function dispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  let name: string | undefined;
  if (star) {
    try {
      name = decodeURIComponent(star[1]!.trim());
    } catch {
      name = undefined;
    }
  }
  if (!name) name = /filename\s*=\s*"([^"]*)"/.exec(header)?.[1] ?? /filename\s*=\s*([^;]+)/.exec(header)?.[1]?.trim();
  const base = name?.split(/[\\/]/).pop()?.trim();
  return base && base !== "." && base !== ".." ? base : undefined;
}
