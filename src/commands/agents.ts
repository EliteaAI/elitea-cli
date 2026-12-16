import type { ApplicationType, EliteaAgent, EliteaClient, ListAgentsOptions } from "../elitea.js";
import { usageError } from "../errors.js";
import { parseFormat, printData } from "../output.js";
import type { ItemKind } from "../resolve.js";
import { FOLDERS_DOWN, type FolderType } from "../foldersCore.js";
import { projectSession } from "./common.js";
import { folderColumn, idsOf, inFolder, keepRows } from "./folders.js";

/** EliteA PublishStatus values a user can filter by (`embedded` is internal). */
export const STATUSES = ["draft", "published", "on_moderation", "rejected", "user_approval", "unpublished"] as const;

export interface AgentsOptions {
  json?: boolean;
  output?: string;
  search?: string;
  project?: string;
  type?: string;
  tag?: string[];
  status?: string[];
  mine?: boolean;
  limit?: string;
  inFolder?: string;
}

/**
 * One table line per agent; the description is cut to fit the terminal. `folderOf` adds FOLDER
 * last (#7997 AC-5, AC-24): then the description is cut to leave it room.
 */
export function formatAgents(agents: EliteaAgent[], columns = 120, folderOf?: (a: EliteaAgent) => string): string[] {
  const idWidth = Math.max(...agents.map((a) => String(a.id).length), 2);
  const nameWidth = Math.max(...agents.map((a) => a.name.length), 4);
  const typeWidth = Math.max(...agents.map((a) => (a.agent_type ?? "").length), 4);
  const statusWidth = Math.max(...agents.map((a) => (a.status ?? "").length), 6);
  const prefix = (id: string, name: string, type: string, status: string) =>
    `${id.padStart(idWidth)}  ${name.padEnd(nameWidth)}  ${type.padEnd(typeWidth)}  ${status.padEnd(statusWidth)}  `;
  const descriptions = agents.map((a) => (a.description ?? "").replace(/\s+/g, " ").trim());
  const folders = folderOf ? agents.map(folderOf) : undefined;
  const folderWidth = folders ? Math.max(6, ...folders.map((f) => f.length)) : 0;
  const room = Math.max(columns - prefix("", "", "", "").length - (folders ? folderWidth + 2 : 0), 10);
  const fit = (s: string) => (s.length > room ? `${s.slice(0, room - 1)}…` : s);

  if (!folders) {
    return [`${prefix("ID", "NAME", "TYPE", "STATUS")}DESCRIPTION`, ...agents.map((a, i) => prefix(String(a.id), a.name, a.agent_type ?? "", a.status ?? "") + fit(descriptions[i]!))];
  }
  const descWidth = Math.min(Math.max(11, ...descriptions.map((d) => d.length)), Math.max(room, 11));
  const line = (head: string, description: string, folder: string) => {
    const text = `${head}${description.padEnd(descWidth)}  ${folder}`.trimEnd();
    return text.length > columns ? `${text.slice(0, Math.max(columns, 10) - 1)}…` : text;
  };
  return [
    line(prefix("ID", "NAME", "TYPE", "STATUS"), "DESCRIPTION", "FOLDER"),
    ...agents.map((a, i) => line(prefix(String(a.id), a.name, a.agent_type ?? "", a.status ?? ""), fit(descriptions[i]!), folders[i]!)),
  ];
}

export function parseLimit(value: string | undefined, flag = "--limit"): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw usageError(`${flag} must be a positive whole number, got "${value}"`);
  return n;
}

export function parseStatuses(values: string[] | undefined): string[] | undefined {
  if (!values?.length) return undefined;
  const statuses = values.flatMap((v) => v.split(",")).map((v) => v.trim());
  const bad = statuses.find((s) => !(STATUSES as readonly string[]).includes(s));
  if (bad !== undefined) throw usageError(`--status must be one of ${STATUSES.join(", ")}, got "${bad}"`);
  return statuses;
}

function parseType(value: string | undefined): ApplicationType {
  if (value === undefined) return "all";
  if (value === "agent" || value === "pipeline") return value;
  throw usageError(`--type must be agent or pipeline, got "${value}"`);
}

/** Tag names → ids. An unknown tag can match nothing, so the result is undefined (list nothing). */
async function tagIds(client: EliteaClient, projectId: number, names: string[] | undefined): Promise<number[] | null | undefined> {
  if (!names?.length) return undefined;
  const tags = await client.listTags(projectId);
  const ids: number[] = [];
  for (const name of names) {
    const tag = tags.find((t) => t.name === name) ?? tags.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (!tag) {
      console.error(`No tag "${name}" in project ${projectId}`);
      return null;
    }
    ids.push(tag.id);
  }
  return ids;
}

/** `agents [list]` (kind agent: all applications, --type narrows) and `pipelines list`. */
export async function listCommand(kind: ItemKind, opts: AgentsOptions): Promise<void> {
  // `agents [list]` predates settings.output and keeps its text default (AC-6a, AC-22).
  const format = parseFormat(opts, kind === "pipeline");
  const type = kind === "pipeline" ? "pipeline" : parseType(opts.type);
  const statuses = parseStatuses(opts.status);
  const maxTotal = parseLimit(opts.limit);
  const { client, projectId } = await projectSession(opts.project);

  // #7997 AC-6: the folder of the command's own type; `agents list` without --type names either kind.
  const folderTypes: FolderType[] = type === "all" ? ["agent", "pipeline"] : [type];
  const filter = await inFolder(client, projectId, folderTypes, opts.inFolder);
  const tags = await tagIds(client, projectId, opts.tag);
  const query: ListAgentsOptions = { query: opts.search, type, statuses, maxTotal: filter?.none ? undefined : maxTotal, tagIds: tags ?? undefined, ids: idsOf(filter) };
  if (opts.mine) query.authorId = (await client.getUser()).id;
  const [listed, column] = await Promise.all([
    tags === null ? Promise.resolve([]) : client.listAgents(projectId, query),
    format === "text" ? folderColumn(client, projectId, folderTypes[0]!) : Promise.resolve(undefined),
  ]);
  const kept = keepRows(listed, filter);
  const agents = filter?.none && maxTotal !== undefined ? kept.slice(0, maxTotal) : kept;

  if (format !== "text") {
    printData(format, agents);
    return;
  }
  if (agents.length === 0) {
    if (kind === "pipeline") console.error("No pipelines found");
    else if (filter) console.log(`No agents ${filter.none ? "in no folder" : `in '${filter.folder.name}'`} in project ${projectId}`);
    else console.log(opts.search ? `No agents matching "${opts.search}" in project ${projectId}` : `No agents in project ${projectId}`);
    return;
  }
  if (column?.down) console.error(FOLDERS_DOWN);
  for (const line of formatAgents(agents, process.stdout.columns, column?.cell)) console.log(line);
}

/** Kept for callers of the 0.1 API. */
export const agentsCommand = (opts: AgentsOptions) => listCommand("agent", opts);
