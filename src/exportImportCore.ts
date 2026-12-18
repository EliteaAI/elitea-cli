import { randomUUID } from "node:crypto";
import yaml from "js-yaml";
import type { Credential, ModelCatalog, Toolkit } from "./elitea.js";
import { readZip, type ZipEntry, ZipError } from "./zip.js";

/**
 * Export, import and fork of agents, pipelines, toolkits and skills (story #7980): the pure part.
 *
 * - The `.md`/`.zip` reader is the web UI's import-wizard parser, ported line for line
 *   (EliteaUI import-wizard importWizardParser.helpers.js and useImport.hooks.js), so a file
 *   imports the same way from the CLI as from the UI (AC-13). It uses js-yaml, as the UI does.
 * - `importItems` flattens a bundle into the list `import_wizard` takes, the way the UI's
 *   `prepareImportWizardData` + `setDefaultModelsForImportedAgents` do, with one CLI rule on top:
 *   a model the target project lacks becomes the project's default model (AC-11c).
 * - The result of `import_wizard` / `fork` is turned into the lines the story names (AC-8, AC-9).
 */

export type Doc = Record<string, unknown>;

const isObject = (v: unknown): v is Doc => typeof v === "object" && v !== null && !Array.isArray(v);
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** The export format version this CLI knows (`_metadata.version`). */
export const KNOWN_FORMAT = 2;

/** "<file> is not an EliteA export: <why>" (AC-12): a usage error, nothing sent. */
export class NotAnExport extends Error {
  constructor(readonly why: string) {
    super(why);
    this.name = "NotAnExport";
  }
}

// ---------------------------------------------------------------------------------------------
// The UI's Markdown parser (importWizardParser.helpers.js)
// ---------------------------------------------------------------------------------------------

export function parseMdFrontmatter(content: string): { frontmatter: Doc; body: string } {
  // Remove BOM and trim leading whitespace
  const clean = content.replace(/^﻿/, "").trimStart();
  if (!clean.startsWith("---")) {
    throw new Error("is missing required metadata. Please ensure the file starts with a valid YAML frontmatter block (enclosed in ---)");
  }
  // Split on --- but only at line boundaries to avoid matching --- inside content
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(clean);
  if (!match) throw new Error("Invalid MD format: missing closing ---");
  const loaded = yaml.load(match[1]!);
  // The UI reads fields off whatever js-yaml returns; a scalar front matter has none.
  const frontmatter = isObject(loaded) ? loaded : {};
  return { frontmatter, body: (match[2] || "").trim() };
}

function buildInstructions(agentType: string, fm: Doc, body: string): { instructions: string; pipelineSettings?: unknown } {
  if (agentType !== "pipeline") return { instructions: body };
  const config: Doc = {};
  for (const key of ["state", "entry_point", "nodes", "interrupt_after", "interrupt_before"]) if (fm[key]) config[key] = fm[key];
  const instructions = Object.keys(config).length > 0 ? yaml.dump(config) : "";
  // The UI lays the graph out in the browser when the file has no pipeline_settings; the CLI has no
  // layout engine, so it sends {} as the UI does when the layout is unavailable.
  return { instructions, pipelineSettings: fm.pipeline_settings ? fm.pipeline_settings : {} };
}

// Handle both top-level 'tools' and 'selected_tools' inside settings
function toolsFromToolkits(fm: Doc): Doc[] {
  return asArray(fm.toolkits).map((raw) => {
    const config = isObject(raw) ? raw : {};
    const settings = isObject(config.settings) ? config.settings : {};
    const selected = config.tools || settings.selected_tools || [];
    const { selected_tools: _dropped, ...cleanSettings } = settings;
    const tool: Doc = {
      type: config.type || "",
      name: config.toolkit || "",
      toolkit_name: config.toolkit || "",
      settings: cleanSettings,
      selected_tools: selected,
    };
    // Preserve meta (e.g., mcp flag) if present
    if (isObject(config.meta) && Object.keys(config.meta).length > 0) tool.meta = config.meta;
    // For application-type toolkits (nested agents), preserve the reference
    if (config.type === "application" && config.application_import_uuid) tool.application_import_uuid = config.application_import_uuid;
    return tool;
  });
}

// These reference other agents that will be resolved during ZIP import
function toolsFromNested(list: unknown): Doc[] {
  return asArray(list).map((raw) => {
    const nested = isObject(raw) ? raw : {};
    return {
      type: "application",
      name: nested.name || "",
      toolkit_name: nested.name || "",
      settings: {},
      selected_tools: [],
      ...(nested.version ? { application_version: nested.version } : {}),
    };
  });
}

// Attached skills from the agent's front matter: a top-level skills list plus per-version
// { import_uuid, version_name } refs the backend uses to re-attach them.
function skillsFromFrontmatter(fm: Doc): { skills: Doc[]; skillRefs: Doc[] } {
  const skills = asArray(fm.skills)
    .filter((b): b is Doc => isObject(b) && Boolean(b.name))
    .map((block) => {
      const files = asArray(block.files);
      return {
        import_uuid: randomUUID(),
        name: block.name,
        description: block.description || "",
        versions: [
          {
            name: block.version || "base",
            instructions: block.instructions || "",
            ...(block.frontmatter ? { meta: { frontmatter: block.frontmatter } } : {}),
            ...(files.length ? { files: block.files, files_folder: block.files_folder } : {}),
          } as Doc,
        ],
      } as Doc;
    });
  const skillRefs = skills.map((s) => ({ import_uuid: s.import_uuid, version_name: (s.versions as Doc[])[0]!.name }));
  return { skills, skillRefs };
}

/** One `.md` export as the bundle the UI builds from it (`mdToApplicationJson`). */
export function mdToApplicationJson(fm: Doc, body: string): Doc {
  const agentType = (fm.agent_type as string) || "react";
  const { instructions, pipelineSettings } = buildInstructions(agentType, fm, body);
  const allTools = [...toolsFromToolkits(fm), ...toolsFromNested(fm.nested_agents), ...toolsFromNested(fm.nested_pipelines)];
  const versionName = fm.version || "base";
  const { skills, skillRefs } = skillsFromFrontmatter(fm);
  const application = {
    name: fm.name || "Imported Application",
    description: fm.description || "",
    original_exported: true,
    import_uuid: fm.import_uuid || randomUUID(),
    versions: [
      {
        name: versionName,
        import_version_uuid: randomUUID(),
        instructions,
        agent_type: agentType,
        llm_settings: {
          model_name: fm.model || "gpt-4o",
          temperature: fm.temperature ?? 0.7,
          max_tokens: fm.max_tokens || 4096,
          top_p: fm.top_p,
        },
        meta: {
          step_limit: fm.step_limit ?? 25,
          internal_tools: fm.internal_tools || [],
          ...(fm.ignore_project_context != null ? { ignore_project_context: fm.ignore_project_context } : {}),
        },
        tools: allTools,
        internal_tools: fm.internal_tools || [],
        variables: fm.variables || [],
        tags: asArray(fm.tags).map((tag) => (typeof tag === "string" ? { name: tag } : tag)),
        pipeline_settings: pipelineSettings,
        conversation_starters: fm.conversation_starters || [],
        welcome_message: fm.welcome_message || "",
        notes: fm.notes || "",
        ...(skillRefs.length ? { skills: skillRefs } : {}),
      },
    ],
  };
  return { _metadata: { version: 2, format: "md" }, applications: [application], toolkits: [], ...(skills.length ? { skills } : {}) };
}

const skillVersionsOf = (parsed: Doc | null): Doc[] => asArray(parsed?.skills).flatMap((s) => asArray((s as Doc).versions) as Doc[]);
const folderOf = (member: string) => member.slice(0, member.lastIndexOf("/") + 1);
const isAppleDouble = (member: string) => member.startsWith("__MACOSX/") || member.slice(member.lastIndexOf("/") + 1).startsWith("._");
const isMarkdown = (member: string) => member.toLowerCase().endsWith(".md") && !isAppleDouble(member);

/** A lone `.md` export (`handleMarkdownFile`): the skill files it can't carry are dropped. */
export function parseMdExport(content: string): Doc {
  let bundle: Doc;
  try {
    const { frontmatter, body } = parseMdFrontmatter(content);
    bundle = mdToApplicationJson(frontmatter, body);
  } catch (err) {
    throw new NotAnExport((err as Error).message);
  }
  for (const v of skillVersionsOf(bundle)) {
    delete v.files;
    delete v.files_folder;
  }
  return bundle;
}

/**
 * A `.zip` of `.md` exports (`handleZipFile`). Unlike the UI, which drops an unreadable `.md`
 * with a toast and goes on, a member that fails to parse is reported back so the CLI can say so
 * (`skipped`); the rest imports as in the UI.
 */
export function parseZipExport(data: Uint8Array): { bundle: Doc; skipped: Array<{ member: string; why: string }> } {
  let entries: ZipEntry[];
  try {
    entries = readZip(data);
  } catch (err) {
    if (err instanceof ZipError) throw new NotAnExport(err.message);
    throw err;
  }
  const byPath = new Map(entries.map((e) => [e.path, e.data]));
  const text = (d: Uint8Array) => Buffer.from(d).toString("utf8");
  const markdown = entries.filter((e) => !e.path.endsWith("/") && isMarkdown(e.path)).map((e) => [e.path, text(e.data)] as const);

  const skillFolders = markdown.flatMap(([member, content]) => {
    try {
      const { frontmatter } = parseMdFrontmatter(content);
      return asArray(frontmatter.skills)
        .filter((b): b is Doc => isObject(b) && Boolean(b.files_folder))
        .map((b) => `${folderOf(member)}${b.files_folder as string}/`);
    } catch {
      return [];
    }
  });

  const skipped: Array<{ member: string; why: string }> = [];
  const parsed = markdown
    .filter(([member]) => !skillFolders.some((folder) => member.startsWith(folder)))
    .map(([member, content]) => {
      let one: Doc;
      try {
        const { frontmatter, body } = parseMdFrontmatter(content);
        one = mdToApplicationJson(frontmatter, body);
      } catch (err) {
        skipped.push({ member, why: (err as Error).message });
        return null;
      }
      for (const v of skillVersionsOf(one)) if (v.files_folder) v.files_folder = `${folderOf(member)}${v.files_folder as string}`;
      return one;
    });

  // Embed each skill file (`loadSkillFiles`).
  for (const version of parsed.flatMap(skillVersionsOf).filter((v) => v.files_folder)) {
    version.files = asArray(version.files).map((raw) => {
      const { path, sha256 } = (isObject(raw) ? raw : {}) as { path?: string; sha256?: string };
      const member = `${version.files_folder as string}/${path}`;
      const bytes = byPath.get(member);
      if (!bytes) throw new NotAnExport(`${member} is missing from the archive`);
      return { path, sha256, content_base64: Buffer.from(bytes).toString("base64") };
    });
    delete version.files_folder;
  }

  const toolkits: unknown[] = [];
  const skills: Doc[] = [];
  const appsByName = new Map<unknown, Doc>();
  for (const one of parsed) {
    if (!one) continue;
    toolkits.push(...asArray(one.toolkits));
    skills.push(...(asArray(one.skills) as Doc[]));
    for (const app of asArray(one.applications) as Doc[]) {
      const existing = appsByName.get(app.name);
      if (existing) (existing.versions as unknown[]).push(...asArray(app.versions));
      else appsByName.set(app.name, { ...app });
    }
  }
  const applications = [...appsByName.values()];
  if (applications.length === 0) throw new NotAnExport("No valid .md files found in the ZIP archive.");

  // Resolve application-type toolkit references by agent name
  const uuidByName = new Map<unknown, unknown>();
  for (const app of applications) if (app.name && app.import_uuid) uuidByName.set(app.name, app.import_uuid);
  for (const app of applications) {
    const version = asArray(app.versions)[0] as Doc | undefined;
    for (const tool of asArray(version?.tools) as Doc[]) {
      if (tool.type !== "application" || tool.application_import_uuid) continue;
      const name = tool.toolkit_name || tool.name;
      const uuid = name ? uuidByName.get(name) : undefined;
      if (uuid) tool.application_import_uuid = uuid;
    }
  }

  // Dedupe skill entities by import_uuid (per-version refs point to these uuids).
  const byUuid = new Map<unknown, Doc>();
  for (const s of skills) if (s.import_uuid && !byUuid.has(s.import_uuid)) byUuid.set(s.import_uuid, s);
  const deduped = [...byUuid.values()];
  return { bundle: { _metadata: { version: 2, format: "zip" }, applications, toolkits, ...(deduped.length ? { skills: deduped } : {}) }, skipped };
}

// ---------------------------------------------------------------------------------------------
// A JSON export file
// ---------------------------------------------------------------------------------------------

export interface ReadExport {
  /** The bundle (`{applications, toolkits, skills, _metadata}`), or a list of entities. */
  data: Doc | Doc[];
  /** `_metadata.version` when it is above the known one (AC-11b). */
  newerFormat?: number;
  /** `.md` members of a ZIP that could not be read (the UI drops them with a toast). */
  skipped: Array<{ member: string; why: string }>;
}

/** The kind a file name says it is: `.json`, `.md`, `.zip`; anything else is refused (AC-7). */
export function exportKind(name: string): "json" | "md" | "zip" | undefined {
  const lower = name.toLowerCase();
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".md")) return "md";
  if (lower.endsWith(".zip")) return "zip";
  return undefined;
}

const ENTITY_KEYS = ["applications", "toolkits", "skills"];

/**
 * The parsed export (AC-7, AC-11b, AC-12). JSON: a bundle or a list of entities; no `_metadata`
 * is fine, a version above 2 is a warning, a version that is not a number is not an export.
 */
export function readExport(kind: "json" | "md" | "zip", data: Uint8Array): ReadExport {
  if (kind === "md") return { data: parseMdExport(Buffer.from(data).toString("utf8")), skipped: [] };
  if (kind === "zip") {
    const { bundle, skipped } = parseZipExport(data);
    return { data: bundle, skipped };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(data).toString("utf8").replace(/^﻿/, ""));
  } catch (err) {
    throw new NotAnExport(`not valid JSON (${(err as Error).message})`);
  }
  if (Array.isArray(parsed)) {
    if (!parsed.every(isObject)) throw new NotAnExport("the list holds something other than agents, toolkits or skills");
    return { data: parsed, skipped: [] };
  }
  if (!isObject(parsed)) throw new NotAnExport("expected an object with applications, toolkits or skills");
  if (!ENTITY_KEYS.some((k) => Array.isArray(parsed[k]))) throw new NotAnExport("it has no applications, toolkits or skills");
  const meta = parsed._metadata;
  let newerFormat: number | undefined;
  if (meta !== undefined) {
    const version = isObject(meta) ? meta.version : undefined;
    if (version !== undefined && (typeof version !== "number" || !Number.isFinite(version))) throw new NotAnExport(`_metadata.version is not a number (${JSON.stringify(version)})`);
    if (typeof version === "number" && version > KNOWN_FORMAT) newerFormat = version;
  }
  return { data: parsed, newerFormat, skipped: [] };
}

// ---------------------------------------------------------------------------------------------
// Flatten for import_wizard (prepareImportWizardData + setDefaultModelsForImportedAgents)
// ---------------------------------------------------------------------------------------------

export interface ModelChange {
  agent: string;
  version: string;
  from: string;
  to: string;
}

export interface VersionRename {
  agent: string;
  from: string;
}

export interface Prepared {
  /** What `import_wizard` gets: each item with its `entity`. */
  items: Doc[];
  /** Versions named `latest` or empty that become `base`. */
  renamed: VersionRename[];
  /** Models the target project lacks, replaced by its default model (AC-11c). */
  models: ModelChange[];
  /** The target project has no models at all: models are left as they are. */
  noModels: boolean;
}

/**
 * The model a version gets in the target: its own when the project has it, else the project's
 * default model, else the first one (AC-11c). The UI takes the first model of the list; the
 * project's default is the better pick and what `agents create` uses.
 */
function targetModel(name: string | undefined, catalog: ModelCatalog): string | undefined {
  const items = catalog.items ?? [];
  if (name && items.some((m) => m.name === name)) return name;
  const fallback = catalog.default_model_name && items.some((m) => m.name === catalog.default_model_name) ? catalog.default_model_name : items[0]?.name;
  return fallback ?? undefined;
}

const entityOf = (key: string) => (key === "applications" ? "agents" : key);

/**
 * The flat list the UI posts: every array of the bundle, `applications` as entity `agents`, the
 * rest by key (`_metadata` is not an array and is left out). Each item's versions: agent_type
 * `agent` → `openai`, an empty or `latest` name → `base`, the first of a duplicate name kept, and
 * the model checked against the target project. A list file keeps each item's own `entity`.
 */
export function prepareImport(data: Doc | Doc[], catalog: ModelCatalog | undefined): Prepared {
  const copy = structuredClone(data) as Doc | Doc[];
  const groups: Array<[string | undefined, Doc[]]> = Array.isArray(copy)
    ? [[undefined, copy]]
    : Object.entries(copy).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, (v as unknown[]).filter(isObject)]);
  // No catalog (the models could not be read): models are left as they are, without a warning.
  const out: Prepared = { items: [], renamed: [], models: [], noModels: catalog !== undefined && (catalog.items ?? []).length === 0 };
  const models = catalog && !out.noModels ? catalog : undefined;
  for (const [key, list] of groups) {
    for (const item of list) {
      if (key !== undefined) item.entity = entityOf(key);
      if (Array.isArray(item.versions)) item.versions = prepareVersions(item, out, models);
      out.items.push(item);
    }
  }
  return out;
}

function prepareVersions(item: Doc, out: Prepared, catalog: ModelCatalog | undefined): Doc[] {
  const agentName = str(item.name) ?? "";
  const isAgent = item.entity === "agents";
  const seen = new Set<string>();
  const versions: Doc[] = [];
  for (const raw of item.versions as unknown[]) {
    if (!isObject(raw)) continue;
    const version: Doc = { ...raw };
    if (version.agent_type === "agent") version.agent_type = "openai";
    if (!version.name || version.name === "latest") {
      if (isAgent) out.renamed.push({ agent: agentName, from: str(version.name) ?? "" });
      version.name = "base";
    }
    const name = String(version.name);
    if (seen.has(name)) continue;
    seen.add(name);
    // The UI rewrites llm_settings of every versioned item; skill versions have none to check.
    if (isAgent && catalog) {
      const llm = isObject(version.llm_settings) ? version.llm_settings : {};
      const from = str(llm.model_name);
      const to = targetModel(from, catalog);
      if (to !== undefined && to !== from) {
        if (from) out.models.push({ agent: agentName, version: name, from, to });
        version.llm_settings = { ...llm, model_name: to };
      }
    }
    versions.push(version);
  }
  return versions;
}

/**
 * The links to nested agents, in the two shapes `import_wizard` takes (#8029). `items` as prepared;
 * only for import: a fork sends the full toolkits itself (`forkPayload`).
 *
 * - A toolkit item that points at the agent by uuid. Its settings must have `variables`, which the
 *   platform's own export leaves out: without it the link is refused.
 * - An agent linked at two or more versions: the platform reuses the first link it finds for the
 *   agent, whatever its version, and answers 500. Those links go into the parent's `tools` by name
 *   and version, as in a ZIP export, where the version is honoured. Not when two agents in the file
 *   share the name: the platform would take either.
 */
export function prepareSubagentLinks(items: Doc[]): Doc[] {
  const agents = items.filter((i) => i.entity === "agents");
  const settingsOf = (link: Doc) => (isObject(link.settings) ? link.settings : {});
  const links = items.filter((i) => i.entity === "toolkits" && i.type === "application" && settingsOf(i).import_uuid);
  const byName = new Map<unknown, Doc>();
  for (const link of links) {
    const { import_uuid: agentUuid, import_version_uuid: versionUuid } = settingsOf(link);
    if (!link.import_uuid || !links.some((l) => l !== link && settingsOf(l).import_uuid === agentUuid)) continue;
    const agent = agents.find((a) => a.import_uuid === agentUuid);
    const version = (asArray(agent?.versions) as Doc[]).find((v) => v.import_version_uuid === versionUuid);
    if (!agent || !version || agents.some((a) => a !== agent && a.name === agent.name)) continue;
    byName.set(link.import_uuid, { type: "application", name: agent.name, toolkit_name: agent.name, settings: {}, selected_tools: [], application_version: version.name });
  }
  return items
    .filter((i) => !(i.entity === "toolkits" && byName.has(i.import_uuid)))
    .map((i) => {
      if (links.includes(i)) return { ...i, settings: { variables: [], ...settingsOf(i) } };
      if (i.entity !== "agents" || byName.size === 0) return i;
      return { ...i, versions: (asArray(i.versions) as Doc[]).map((v) => ({ ...v, tools: asArray(v.tools).map((t) => byName.get((t as Doc).import_uuid) ?? t) })) };
    });
}

// ---------------------------------------------------------------------------------------------
// Dry run (AC-11, AC-11a)
// ---------------------------------------------------------------------------------------------

const isPipelineItem = (item: Doc) => asArray(item.versions).some((v) => isObject(v) && v.agent_type === "pipeline");

/** Credential titles a toolkit's settings name (`*_configuration: {elitea_title}`). */
export function credentialTitles(settings: unknown): string[] {
  if (!isObject(settings)) return [];
  return Object.values(settings)
    .filter((v): v is Doc => isObject(v) && ("elitea_title" in v || "configuration_type" in v))
    .map((v) => str(v.elitea_title))
    .filter((t): t is string => Boolean(t));
}

/** The toolkits an item list carries: toolkit entities and (from `.md`) embedded toolkit configs. */
function toolkitsIn(items: Doc[]): Doc[] {
  const listed = items.filter((i) => i.entity === "toolkits");
  const embedded = items
    .filter((i) => i.entity === "agents")
    .flatMap((i) => asArray(i.versions).flatMap((v) => asArray((v as Doc).tools)))
    .filter((t): t is Doc => isObject(t) && !("import_uuid" in t) && !("id" in t) && "type" in t);
  // The server creates an embedded toolkit once per import_uuid; without one, by type and name.
  const seen = new Set<string>();
  return [...listed, ...embedded].filter((t) => {
    const key = `${String(t.type)}\u0000${String(t.name ?? t.toolkit_name ?? t.type)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function dryRunLines(prep: Prepared, target: { toolkits: Toolkit[]; credentials: Credential[] }): string[] {
  const lines: string[] = [];
  for (const item of prep.items.filter((i) => i.entity === "agents")) {
    const n = asArray(item.versions).length;
    lines.push(`${isPipelineItem(item) ? "Pipeline" : "Agent"}: ${String(item.name)} (${n} version${n === 1 ? "" : "s"})`);
  }
  const titles = new Set(target.credentials.map((c) => c.elitea_title));
  for (const tk of toolkitsIn(prep.items)) {
    const type = String(tk.type ?? "");
    const name = String(tk.name ?? tk.toolkit_name ?? type);
    if (type === "application") {
      lines.push(`Toolkit: ${name} — new (linked at import)`);
      continue;
    }
    // The server's rule: same type and name in the target → reused (rpc/import_wizzard.py).
    const reuse = target.toolkits.find((t) => t.type === type && (t.name ?? "") === name);
    if (reuse) {
      lines.push(`Toolkit: ${name} — reuse ${reuse.id}`);
      continue;
    }
    const missing = credentialTitles(tk.settings).filter((t) => !titles.has(t));
    if (missing.length) for (const title of missing) lines.push(`Toolkit: ${name} — needs credential '${title}'`);
    else lines.push(`Toolkit: ${name} — new`);
  }
  for (const item of prep.items.filter((i) => i.entity === "skills")) lines.push(`Skill: ${String(item.name)}`);
  for (const r of prep.renamed) lines.push(`Version '${r.from || "(no name)"}' of ${r.agent} will be named base`);
  for (const m of prep.models) lines.push(modelPreviewLine(m));
  return lines;
}

export const modelPreviewLine = (m: ModelChange, project = "the project") =>
  `Model: '${m.from}' is not in ${project}; version '${m.version}' of ${m.agent} will use '${m.to}'`;
export const modelChangedLine = (m: ModelChange) => `Changed model: agent '${m.agent}' version '${m.version}' '${m.from}' → '${m.to}'`;
export const NO_MODELS_WARNING = "The project has no models: imported agents keep their model and may not run until one is set";

// ---------------------------------------------------------------------------------------------
// The answer of import_wizard / fork (AC-8, AC-9, AC-9a)
// ---------------------------------------------------------------------------------------------

export interface ImportAnswer {
  result?: Record<string, unknown>;
  errors?: Record<string, unknown>;
  already_exists?: Record<string, unknown>;
}

export interface Outcome {
  kind: "agent" | "pipeline" | "toolkit" | "skill";
  name: string;
  id?: number;
  /** Imported (new), reused (an existing toolkit), or already in the target (toolkit fork). */
  status: "imported" | "reused" | "exists";
  /** A toolkit created without its credential (`meta.import_incomplete`). */
  needsConfiguration?: boolean;
  /** What a new agent was created without: "sub-agent 'X'", "toolkit 'Y'" (#8029). */
  without?: string[];
}

export interface Failure {
  kind: string;
  name: string;
  reason: string;
}

export interface ImportReport {
  outcomes: Outcome[];
  failures: Failure[];
  /** Items sent; Imported X of Y counts against it. */
  total: number;
}

/** The agent exists, but one of its toolkits could not be linked (rpc/import_wizzard.py). */
const UNLINKED_RE = /can not be bound with toolkit_import_uuid='([^']+)'|^Can not bind toolkit_id=(\d+) /;
const REUSED_RE = /^(?:Embedded toolkit|Toolkit) "(.*)" already exists in project and was reused \(existing toolkit ID: (\d+)\)/;
const KIND_OF_ENTITY: Record<string, Outcome["kind"]> = { agents: "agent", toolkits: "toolkit", skills: "skill" };

function itemName(item: Doc | undefined): string {
  return str(item?.name) ?? str(item?.toolkit_name) ?? str(item?.type) ?? "(unnamed)";
}

/** A toolkit of type `application` is a link to a nested agent, not a toolkit to the user. */
const isLink = (item: Doc | undefined) => item?.type === "application";
const LINK_KIND = "sub-agent link";

function entryKind(entity: string, row: Doc | undefined, sent: Doc | undefined): Outcome["kind"] {
  if (entity !== "agents") return KIND_OF_ENTITY[entity] ?? "toolkit";
  const agentType = (row?.version_details as Doc | undefined)?.agent_type ?? asArray(row?.versions).map((v) => (v as Doc).agent_type).find(Boolean);
  if (agentType === "pipeline" || (sent && isPipelineItem(sent))) return "pipeline";
  return "agent";
}

/**
 * The platform's `{result, errors[, already_exists]}` as outcomes and failures. A reused toolkit
 * comes in `errors.toolkits` as "… was reused (existing toolkit ID: N) …" (and makes the status
 * 207): it is a "Reused" line, not a failure. `sent` is the list in the order it was posted (the
 * entries carry its index).
 */
export function classifyAnswer(answer: ImportAnswer, sent: Doc[]): ImportReport {
  const outcomes: Outcome[] = [];
  const failures: Failure[] = [];
  const reusedIds = new Set<number>();
  const reusedIndex = new Set<number>();
  const created = (asArray(answer.result?.agents) as Doc[]).filter(isObject);
  /** Index of a created agent → what it lacks. */
  const without = new Map<unknown, Set<string>>();
  const lacks = (index: unknown, what: string) => without.set(index, (without.get(index) ?? new Set()).add(what));

  for (const [entity, list] of Object.entries(answer.errors ?? {})) {
    for (const raw of asArray(list)) {
      // fork_toolkit may answer a validation error as a bare string.
      const err = isObject(raw) ? raw : { msg: String(raw) };
      const msg = str(err.msg) ?? JSON.stringify(err.msg ?? err);
      const index = typeof err.index === "number" ? err.index : undefined;
      const sentItem = index !== undefined ? sent[index] : undefined;
      const reused = REUSED_RE.exec(msg);
      if (reused) {
        const id = Number(reused[2]);
        if (!reusedIds.has(id)) outcomes.push({ kind: "toolkit", name: reused[1]!, id, status: "reused" });
        reusedIds.add(id);
        if (index !== undefined && !msg.startsWith("Embedded")) reusedIndex.add(index);
        continue;
      }
      if (/^Duplicate embedded toolkit /.test(msg)) continue; // the same toolkit twice in one file: made once
      const unlinked = entity === "agents" && created.some((a) => a.index === index) ? UNLINKED_RE.exec(msg) : null;
      if (unlinked) {
        const toolkitIndex = unlinked[1]
          ? sent.findIndex((i) => i.entity === "toolkits" && i.import_uuid === unlinked[1])
          : (asArray(answer.result?.toolkits) as Doc[]).find((t) => String(t.id) === unlinked[2])?.index;
        const toolkit = typeof toolkitIndex === "number" ? sent[toolkitIndex] : undefined;
        if (toolkit) {
          lacks(index, `${isLink(toolkit) ? "sub-agent" : "toolkit"} '${itemName(toolkit)}'`);
          // The toolkit's own error says why; a link that failed by itself has only this one.
          const hasOwnError = (asArray(answer.errors?.toolkits) as Doc[]).some((e) => e.index === toolkitIndex && !REUSED_RE.test(String(e.msg)));
          if (!hasOwnError) failures.push({ kind: isLink(toolkit) ? LINK_KIND : "toolkit link", name: itemName(toolkit), reason: msg });
          continue;
        }
      }
      const kind = entity === "toolkits" && isLink(sentItem) ? LINK_KIND : (KIND_OF_ENTITY[entity] ?? entity.replace(/s$/, ""));
      const name = sentItem ? itemName(sentItem) : "";
      failures.push({ kind: kind === "agent" && sentItem && isPipelineItem(sentItem) ? "pipeline" : kind, name, reason: msg });
    }
  }

  // A link by name (a ZIP export, prepareSubagentLinks) to an agent that was not imported is
  // dropped by the platform without an error.
  const createdNames = new Set(created.map((a) => a.name));
  for (const { index } of created) {
    const item = typeof index === "number" ? sent[index] : undefined;
    for (const tool of asArray(item?.versions).flatMap((v) => asArray((v as Doc).tools)) as Doc[]) {
      if (!isLink(tool) || tool.import_uuid || createdNames.has(tool.name || tool.toolkit_name)) continue;
      const what = `sub-agent '${itemName(tool)}'`;
      if (!without.get(index)?.has(what)) failures.push({ kind: LINK_KIND, name: itemName(tool), reason: "the sub-agent was not imported" });
      lacks(index, what);
    }
  }

  for (const [entity, list] of Object.entries(answer.result ?? {})) {
    for (const raw of asArray(list)) {
      if (!isObject(raw)) continue;
      const index = typeof raw.index === "number" ? raw.index : undefined;
      const id = typeof raw.id === "number" ? raw.id : undefined;
      const sentItem = index !== undefined ? sent[index] : undefined;
      // The reused toolkit is in `result` too (the same id): the Reused line already says it.
      if (entity === "toolkits" && ((index !== undefined && reusedIndex.has(index)) || (id !== undefined && reusedIds.has(id)))) continue;
      const meta = isObject(raw.meta) ? raw.meta : {};
      outcomes.push({
        kind: entryKind(entity, raw, sentItem),
        name: str(raw.name) ?? itemName(sentItem),
        id,
        status: "imported",
        ...(meta.import_incomplete ? { needsConfiguration: true } : {}),
        ...(entity === "agents" && without.has(index) ? { without: [...without.get(index)!] } : {}),
      });
    }
  }

  for (const [entity, list] of Object.entries(answer.already_exists ?? {})) {
    for (const raw of asArray(list)) {
      if (!isObject(raw)) continue;
      const index = typeof raw.index === "number" ? raw.index : undefined;
      outcomes.push({
        kind: entryKind(entity, raw, index !== undefined ? sent[index] : undefined),
        name: str(raw.name) ?? itemName(index !== undefined ? sent[index] : undefined),
        id: typeof raw.id === "number" ? raw.id : undefined,
        status: "exists",
      });
    }
  }
  return { outcomes, failures, total: sent.length };
}

const idText = (id: number | undefined) => (id === undefined ? "" : ` (${id})`);

/** The result lines (AC-8, AC-9): new items, reused toolkits, then the ones to configure. */
export function resultLines(report: ImportReport, opts: { verb?: string; project?: string } = {}): string[] {
  const verb = opts.verb ?? "Imported";
  const lines: string[] = [];
  // New items first (agents before toolkits, as the platform lists them), then what was reused.
  const order = { imported: 0, reused: 1, exists: 2 } as const;
  const kinds = { agent: 0, pipeline: 0, toolkit: 1, skill: 2 } as const;
  const sorted = [...report.outcomes].sort((a, b) => order[a.status] - order[b.status] || kinds[a.kind] - kinds[b.kind]);
  for (const o of sorted) {
    if (o.status === "imported") lines.push(`${verb}${o.without ? ` without ${o.without.join(", ")}` : ""}: ${o.kind} '${o.name}'${idText(o.id)}`);
    else if (o.status === "reused") lines.push(`Reused: toolkit '${o.name}'${idText(o.id)} already in the project`);
    else lines.push(`Already in ${opts.project ?? "the project"}: ${o.kind} '${o.name}'${idText(o.id)}`);
  }
  for (const o of report.outcomes.filter((x) => x.needsConfiguration)) lines.push(`Needs configuration: toolkit '${o.name}'${idText(o.id)} — missing credentials`);
  return lines;
}

export function failureLines(report: ImportReport, verb = "Imported"): string[] {
  if (report.failures.length === 0) return [];
  const not = verb === "Forked" ? "Not forked" : "Not imported";
  const lines = report.failures.map((f) => `${not}: ${f.name ? `${f.kind} '${f.name}'` : f.kind}: ${f.reason}`);
  const done = report.outcomes.filter((o) => o.status !== "exists").length;
  lines.push(`${verb} ${Math.min(done, report.total)} of ${report.total} items`);
  return lines;
}

/** Ids of the new agents and pipelines (`-q`). */
export const newApplicationIds = (report: ImportReport) =>
  report.outcomes.filter((o) => o.status === "imported" && (o.kind === "agent" || o.kind === "pipeline") && o.id !== undefined).map((o) => o.id!);

// ---------------------------------------------------------------------------------------------
// Export bundles
// ---------------------------------------------------------------------------------------------

/** What an exported JSON holds, for "Exported N agent(s), …" (AC-1). */
export function bundleCounts(bundle: Doc): { applications: number; toolkits: number; skills: number; credentials: boolean } {
  const toolkits = asArray(bundle.toolkits) as Doc[];
  return {
    applications: asArray(bundle.applications).length,
    // Agents linked as tools (application toolkits) are not toolkits to the user.
    toolkits: toolkits.filter((t) => t.type !== "application").length,
    skills: asArray(bundle.skills).length,
    credentials: toolkits.some((t) => credentialTitles(t.settings).length > 0),
  };
}

/** `_metadata.warnings` of an export (AC-6). */
export function exportWarnings(bundle: Doc): string[] {
  const meta = isObject(bundle._metadata) ? bundle._metadata : {};
  return asArray(meta.warnings).map((w) => (typeof w === "string" ? w : isObject(w) && typeof w.msg === "string" ? w.msg : JSON.stringify(w)));
}

/** An `.md` export (or a ZIP of them) names credentials: a toolkit with a `*_configuration` title. */
export function mdNamesCredentials(kind: "md" | "zip", data: Uint8Array): boolean {
  const texts = kind === "md" ? [Buffer.from(data).toString("utf8")] : safeZip(data).filter((e) => isMarkdown(e.path)).map((e) => Buffer.from(e.data).toString("utf8"));
  return texts.some((text) => {
    try {
      return asArray(parseMdFrontmatter(text).frontmatter.toolkits).some((t) => isObject(t) && credentialTitles(t.settings).length > 0);
    } catch {
      return false;
    }
  });
}

/** Counts of an `.md`/ZIP export, for "Exported N agent(s), …": what the CLI would import from it. */
export function mdCounts(kind: "md" | "zip", data: Uint8Array): { applications: number; toolkits: number; skills: number } {
  try {
    const bundle = kind === "md" ? parseMdExport(Buffer.from(data).toString("utf8")) : parseZipExport(data).bundle;
    const embedded = new Set(
      (asArray(bundle.applications) as Doc[])
        .flatMap((a) => asArray(a.versions).flatMap((v) => asArray((v as Doc).tools)))
        .filter((t): t is Doc => isObject(t) && t.type !== "application")
        .map((t) => `${String(t.type)}\u0000${String(t.name)}`),
    );
    return { applications: asArray(bundle.applications).length, toolkits: embedded.size, skills: asArray(bundle.skills).length };
  } catch {
    return { applications: 0, toolkits: 0, skills: 0 };
  }
}

function safeZip(data: Uint8Array): ZipEntry[] {
  try {
    return readZip(data);
  } catch {
    return [];
  }
}

/**
 * The fork payload the UI posts (IWModalForkButton): the prepared items (flattened, models checked
 * against the target, as the UI's wizard does), each application's `tools` refs replaced by the
 * full toolkit objects of the export, found by `import_uuid`; skills as their own list. The
 * answer is indexed by position in `sent` (applications, then skills).
 */
export function forkPayload(items: Doc[], mainEntity: "agents" | "skills"): { body: Doc; sent: Doc[] } {
  const toolkits = items.filter((i) => i.entity === "toolkits");
  const skills = items.filter((i) => i.entity === "skills");
  if (mainEntity === "skills") return { body: { main_entity: "skills", skills }, sent: skills };
  const applications = items
    .filter((i) => i.entity === "agents")
    .map((app) => ({
      ...app,
      versions: asArray(app.versions).map((v) => ({
        ...(v as Doc),
        tools: asArray((v as Doc).tools)
          .map((ref) => {
            const t = toolkits.find((tk) => tk.import_uuid === (ref as Doc).import_uuid);
            if (!t) return null;
            return { type: t.type, name: t.name, toolkit_name: t.name, settings: t.settings, selected_tools: t.selected_tools || [], meta: t.meta || {} };
          })
          .filter(Boolean),
      })),
    }));
  return { body: { main_entity: "agents", applications, ...(skills.length ? { skills } : {}) }, sent: [...applications, ...skills] };
}
