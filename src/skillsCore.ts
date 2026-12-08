import { stringify } from "yaml";
import { stableJson } from "./authoring.js";
import type { EliteaSkillDetails, SkillVersion } from "./elitea.js";
import { usageError } from "./errors.js";

/**
 * Pure helpers of `skills …` (story #7932): the file shapes, the create/update bodies and the
 * editor view. No I/O. The file is what `skills get -o json|yaml` prints: the skill object with
 * `version_details` (one version in full) and `cli`.
 */

type Doc = Record<string, unknown>;

const isObject = (v: unknown): v is Doc => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Version fields a file may change; everything else in `version_details` is the server's. */
export const SKILL_VERSION_FIELDS = ["instructions", "tags", "run_settings"] as const;

/** Version fields the short create form may give at the top level (AC-13). */
const SHORT_FORM_FIELDS = ["instructions", "tags", "run_settings", "meta"] as const;

/** Tags as EliteA takes them on a write: by name (an `id` that no longer matches is refused). */
export function tagNames(tags: unknown): Array<{ name: string }> {
  if (!Array.isArray(tags)) return [];
  return tags
    .map((t) => (typeof t === "string" ? t : isObject(t) && typeof t.name === "string" ? t.name : undefined))
    .filter((n): n is string => n !== undefined && n !== "")
    .map((name) => ({ name }));
}

/** The tags a file gives, checked: a list of names or `{name}` objects. */
function fileTags(tags: unknown, source: string): Array<{ name: string }> | undefined {
  if (tags === undefined) return undefined;
  if (tags === null) return [];
  if (!Array.isArray(tags)) throw usageError(`${source}: tags must be a list of tag names or {name} entries`);
  tags.forEach((t, i) => {
    if (!(typeof t === "string" || (isObject(t) && typeof t.name === "string"))) throw usageError(`${source}: tags[${i}] has no name`);
  });
  return tagNames(tags);
}

/**
 * The create body (AC-13, AC-14a): the platform's own `{name, description, versions:[…]}`, the
 * short form `{name, description, instructions, …}`, or what `skills get -o yaml` prints
 * (`version_details` becomes the base version, server fields are dropped). The one version is
 * always named `base`: the platform refuses any other name for the first version.
 */
export function skillCreateBody(doc: Doc, source: string): Doc {
  const hasVersions = doc.versions !== undefined;
  const hasDetails = isObject(doc.version_details);
  const topLevel = SHORT_FORM_FIELDS.some((k) => k !== "meta" && doc[k] !== undefined);
  if ((hasVersions || hasDetails) && topLevel) throw usageError("Use either versions or instructions, not both");

  let version: Doc;
  if (hasDetails) {
    version = pickVersion(doc.version_details as Doc);
    // A copy is a new skill, not a fork: the lineage keys would make EliteA treat it as one.
    if (isObject(version.meta)) {
      version.meta = Object.fromEntries(Object.entries(version.meta).filter(([k]) => !k.startsWith("parent_")));
    }
  } else if (hasVersions) {
    if (!Array.isArray(doc.versions) || doc.versions.length === 0 || !isObject(doc.versions[0])) {
      throw usageError(`${source}: versions must be a list with one version`);
    }
    // More than one: the platform's own refusal ("Exactly 1 version …") is clearer than ours.
    if (doc.versions.length > 1) return { name: doc.name, description: doc.description, versions: doc.versions, ...(doc.meta === undefined ? {} : { meta: doc.meta }) };
    version = pickVersion(doc.versions[0] as Doc);
    if (typeof (doc.versions[0] as Doc).name === "string") version.name = (doc.versions[0] as Doc).name;
  } else {
    version = pickVersion(doc);
  }
  const tags = fileTags(version.tags, source);
  if (tags !== undefined) version.tags = tags;
  if (version.name === undefined) version.name = "base";
  const body: Doc = { name: doc.name, description: doc.description, versions: [version] };
  // The skill's own meta only from a create body; a `get -o yaml` file's meta is the server's.
  if (!hasDetails && hasVersions && doc.meta !== undefined) body.meta = doc.meta;
  return body;
}

/** The writable fields of a version (and its meta, for a create). */
function pickVersion(v: Doc): Doc {
  const out: Doc = {};
  for (const key of SHORT_FORM_FIELDS) if (v[key] !== undefined) out[key] = structuredClone(v[key]);
  // `get -o yaml` prints run_settings as stored: drop the empty parts the write model refuses.
  if (out.run_settings === null) delete out.run_settings;
  return out;
}

/** What a skill file changes, split by where it is saved (AC-15). */
export interface SkillChanges {
  /** The skill's own fields (PUT skill/<id>). */
  skill: Doc;
  /** The version's fields (PUT skill/<id>/<version>). */
  version: Doc;
}

/** The version as the file and the diff compare it: instructions, tags by name, run_settings. */
export function versionView(v: Pick<SkillVersion, "instructions" | "tags" | "run_settings">): Doc {
  return {
    instructions: v.instructions ?? "",
    tags: tagNames(v.tags).map((t) => t.name).sort(),
    run_settings: normalizeRunSettings(v.run_settings),
  };
}

/** run_settings without the parts that mean "not set", so a round trip compares equal. */
function normalizeRunSettings(rs: unknown): Doc | null {
  if (!isObject(rs)) return null;
  const out: Doc = {};
  if (isObject(rs.llm_settings)) {
    const llm = Object.fromEntries(Object.entries(rs.llm_settings).filter(([, v]) => v !== null && v !== undefined));
    if (Object.keys(llm).length) out.llm_settings = llm;
  }
  if (rs.ignore_project_context === true) out.ignore_project_context = true;
  return Object.keys(out).length ? out : null;
}

/**
 * The file's changes against the skill and its version (AC-15): `description` changes the skill,
 * `version_details.instructions|tags|run_settings` (or the same at the top level) the version.
 * Server fields and anything else are ignored; fields the file leaves out keep their value.
 */
export function skillChanges(details: EliteaSkillDetails, current: SkillVersion, doc: Doc, source: string): SkillChanges {
  const fileVersion: Doc = isObject(doc.version_details) ? doc.version_details : doc;
  const changes: SkillChanges = { skill: {}, version: {} };
  if (doc.description !== undefined && doc.description !== details.description) {
    if (typeof doc.description !== "string") throw usageError(`${source}: description must be text`);
    changes.skill.description = doc.description;
  }
  const now = versionView(current);
  if (fileVersion.instructions !== undefined) {
    if (typeof fileVersion.instructions !== "string") throw usageError(`${source}: instructions must be text`);
    if (fileVersion.instructions !== now.instructions) changes.version.instructions = fileVersion.instructions;
  }
  const tags = fileTags(fileVersion.tags, source);
  if (tags !== undefined && stableJson(tags.map((t) => t.name).sort()) !== stableJson(now.tags)) changes.version.tags = tags;
  if (fileVersion.run_settings !== undefined) {
    if (fileVersion.run_settings !== null && !isObject(fileVersion.run_settings)) throw usageError(`${source}: run_settings must be an object or null`);
    const wanted = normalizeRunSettings(fileVersion.run_settings);
    // null clears them on the server (back to the project's default model).
    if (stableJson(wanted) !== stableJson(now.run_settings)) changes.version.run_settings = wanted;
  }
  return changes;
}

/** The version name a file targets: `version_details.name` (a `get -o yaml` file), else none. */
export function fileVersionName(doc: Doc): string | undefined {
  const v = isObject(doc.version_details) ? doc.version_details : undefined;
  return typeof v?.name === "string" ? v.name : undefined;
}

export const hasChanges = (c: SkillChanges) => Object.keys(c.skill).length > 0 || Object.keys(c.version).length > 0;

const asYaml = (value: unknown) => stringify(value, { lineWidth: 0 });

/** The dry-run views: the skill and its version as they are, and as they would be (AC-16). */
export function diffViews(details: EliteaSkillDetails, current: SkillVersion, changes: SkillChanges): { before: string; after: string } {
  const before = { description: details.description, version: versionView(current) };
  const after = {
    description: (changes.skill.description as string | undefined) ?? details.description,
    version: {
      ...before.version,
      ...("instructions" in changes.version ? { instructions: changes.version.instructions } : {}),
      ...("tags" in changes.version ? { tags: tagNames(changes.version.tags).map((t) => t.name).sort() } : {}),
      ...("run_settings" in changes.version ? { run_settings: changes.version.run_settings } : {}),
    },
  };
  return { before: asYaml(before), after: asYaml(after) };
}

/** What `skills edit` opens (AC-19): description, the instructions as a block, tags, run_settings. */
export function skillEditorText(details: EliteaSkillDetails, current: SkillVersion): string {
  const header = [
    `# skill "${details.name}" (${details.id}), version ${current.name} (${current.id}).`,
    "# Save and close to update it; close without changes to cancel. Fields you delete keep their value.",
    "# run_settings: null uses the project's default model when the skill runs alone.",
  ];
  const view = versionView(current);
  return `${header.join("\n")}\n${asYaml({ description: details.description, ...view })}`;
}

/** The run's answer: `output_text`, else the last assistant message of `chat_history`. */
export function runAnswer(result: { output_text?: string; chat_history?: Array<{ role?: string; type?: string; content?: unknown }> } | undefined): string {
  if (!result) return "";
  if (typeof result.output_text === "string" && result.output_text !== "") return result.output_text;
  const history = Array.isArray(result.chat_history) ? result.chat_history : [];
  const last = [...history].reverse().find((m) => m.role === "assistant" || m.type === "ai");
  const content = last?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c === "string" ? c : isObject(c) && typeof c.text === "string" ? c.text : ""))
      .join("");
  }
  return "";
}
