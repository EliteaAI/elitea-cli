import { versionCreateHint, writeRefusal } from "../authoring.js";
import { type AgentVersion, type AgentVersionSummary, type EliteaAgentDetails, type EliteaClient, EliteaError } from "../elitea.js";
import { CliError, EXIT, notFoundError, usageError } from "../errors.js";
import { formatTable, parseFormat, printData, printQuiet } from "../output.js";
import { findAgents, isPipeline, resolveAgent, resolveIn, resolveVersion } from "../resolve.js";
import { type Subagent, subagentLabel, subagentRefusalText, subagentsOf } from "../subagentsCore.js";
import { projectSession } from "./common.js";

export interface SubagentOptions {
  agentVersion?: string;
  subagentVersion?: string;
  project?: string;
  output?: string;
  json?: boolean;
}

interface Parent {
  client: EliteaClient;
  projectId: number;
  details: EliteaAgentDetails;
  version: AgentVersion;
  where: string;
}

/** The agent version that gets (or loses) the sub-agent. Pipelines link agents in their YAML. */
async function parentTarget(agentQuery: string, opts: SubagentOptions, verb: string): Promise<Parent & { all: Awaited<ReturnType<typeof resolveAgent>>["agents"] }> {
  const { client, projectId } = await projectSession(opts.project);
  const { agent, agents } = await resolveAgent(client, projectId, agentQuery, "agent", `elitea-cli agents subagents ${verb} <agent> <subagent>`);
  if (isPipeline(agent)) {
    throw usageError(`'${agent.name}' is a pipeline: a pipeline calls agents from its YAML nodes (\`pipelines update --yaml\`), not as sub-agents`);
  }
  const details = await client.getAgent(projectId, agent.id);
  const summary = resolveVersion(details, opts.agentVersion);
  const version = await client.getVersion(projectId, details.id, summary.id);
  return { client, projectId, details, version, where: `${details.name}/${version.name}`, all: agents };
}

/**
 * A refused link said for the terminal (exit 6): a cycle and a self-link in plain words; a published
 * parent with the new-version hint; "Already exists/removed relation" = changed by someone else.
 */
export function subagentRefusal(err: unknown, where: string): unknown {
  const text = err instanceof EliteaError ? (err.platform?.text ?? "") : "";
  if (/Already (exists|removed) relation/i.test(text)) return new CliError(`${where} was changed on the server since you opened it; run the command again`, EXIT.conflict);
  const plain = subagentRefusalText(text);
  if (plain && err instanceof EliteaError && [400, 409, 422].includes(err.status)) return new CliError(plain, EXIT.conflict);
  return writeRefusal(err, { notUpdatable: versionCreateHint("agent") });
}

const view = (p: Parent) => ({ agent: { id: p.details.id, name: p.details.name }, version: { id: p.version.id, name: p.version.name } });
const subagentView = (s: Subagent) => ({ id: s.agentId, name: s.name, version_id: s.versionId ?? null, type: s.agentType === "pipeline" ? "pipeline" : "agent" });

/** `agents subagents list <agent> [--agent-version v]`: the agents and pipelines this version calls. */
export async function subagentListCommand(agentQuery: string, opts: SubagentOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const p = await parentTarget(agentQuery, opts, "list");
  const subs = subagentsOf(p.version.tools);
  if (format !== "text") return printData(format, subs.map(subagentView));
  if (subs.length === 0) {
    console.error(`${p.where} has no sub-agents`);
    return;
  }
  const rows = subs.map((s) => [String(s.agentId), s.agentType === "pipeline" ? "pipeline" : "agent", s.versionId === undefined ? "" : String(s.versionId), s.name]);
  for (const line of formatTable(["ID", "TYPE", "VERSION", "NAME"], rows, process.stdout.columns)) console.log(line);
}

/** The child's version by name or id; its default version when `query` is omitted. */
function childVersion(child: EliteaAgentDetails, query: string | undefined): AgentVersionSummary {
  try {
    return resolveVersion(child, query);
  } catch (err) {
    if (err instanceof CliError && query !== undefined) throw notFoundError(`${child.name} has no version "${query}". Versions: ${child.versions.map((v) => v.name).join(", ")}`);
    throw err;
  }
}

/**
 * `agents subagents add <agent> <subagent> [--subagent-version v] [--agent-version v]`. The child
 * may be an agent or a pipeline. The platform refuses a self-link, a cycle and too deep a nesting.
 * Already linked with that version → exit 0; linked with another version → the link moves to it.
 */
export async function subagentAddCommand(agentQuery: string, subagentQuery: string, opts: SubagentOptions): Promise<void> {
  const format = parseFormat(opts);
  const p = await parentTarget(agentQuery, opts, "add");
  const childSummary = resolveIn(p.all, subagentQuery, "agent");
  if (childSummary.id === p.details.id) throw new CliError("An agent can't be its own sub-agent", EXIT.conflict);
  const child = await p.client.getAgent(p.projectId, childSummary.id);
  const cv = childVersion(child, opts.subagentVersion);
  const kind = isPipeline(childSummary) ? "pipeline" : "agent";
  const result = { ...view(p), subagent: { id: child.id, name: child.name, type: kind, version: { id: cv.id, name: cv.name } } };

  const linked = subagentsOf(p.version.tools).find((s) => s.agentId === child.id);
  if (linked && linked.versionId === cv.id) {
    if (format !== "text") return printData(format, { ...result, status: "already_attached" });
    console.log(`${child.name} (${cv.name}) is already a sub-agent of ${p.where}`);
    return;
  }

  let answer;
  try {
    answer = await p.client.setSubagentRelation(p.projectId, { agentId: child.id, versionId: cv.id }, { agentId: p.details.id, versionId: p.version.id }, true);
  } catch (err) {
    throw subagentRefusal(err, p.where);
  }
  const moved = Boolean(linked) || answer?.updated_version === true;
  if (printQuiet(child.id)) return;
  if (format !== "text") return printData(format, { ...result, status: moved ? "version_changed" : "attached" });
  if (moved) {
    const from = linked?.versionId === undefined ? "" : ` from version ${child.versions.find((v) => v.id === linked.versionId)?.name ?? linked.versionId}`;
    console.log(`${p.where} now uses ${child.name} (${cv.name})${from}`);
  } else {
    console.log(`Added ${kind} ${child.name} (${cv.name}) as a sub-agent of ${p.where}`);
  }
}

/** `agents subagents remove <agent> <subagent> [--agent-version v]`: not linked → exit 5. */
export async function subagentRemoveCommand(agentQuery: string, subagentQuery: string, opts: SubagentOptions): Promise<void> {
  const format = parseFormat(opts);
  const p = await parentTarget(agentQuery, opts, "remove");
  const linked = subagentsOf(p.version.tools);
  // The linked sub-agents first (by agent id or the name the link shows), then the project's agents.
  const hits = findAgents(
    linked.map((s) => ({ ...s, id: s.agentId })),
    subagentQuery,
  );
  if (hits.length > 1) throw notFoundError(`"${subagentQuery}" matches several sub-agents of ${p.where}: ${hits.map(subagentLabel).join(", ")} — use the id`);
  let sub = hits[0];
  if (!sub) {
    const agent = resolveIn(p.all, subagentQuery, "agent");
    sub = linked.map((s) => ({ ...s, id: s.agentId })).find((s) => s.agentId === agent.id);
    if (!sub) throw notFoundError(`${agent.name} is not a sub-agent of ${p.where}`);
  }
  if (sub.versionId === undefined) throw new CliError(`The link to ${sub.name} names no version; remove it in the EliteA UI`, EXIT.conflict);
  try {
    await p.client.setSubagentRelation(p.projectId, { agentId: sub.agentId, versionId: sub.versionId }, { agentId: p.details.id, versionId: p.version.id }, false);
  } catch (err) {
    throw subagentRefusal(err, p.where);
  }
  if (printQuiet(sub.agentId)) return;
  if (format !== "text") return printData(format, { ...view(p), subagent: subagentView(sub), status: "detached" });
  console.log(`Removed sub-agent ${sub.name} from ${p.where}`);
}
