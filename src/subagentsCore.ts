/**
 * Sub-agents: an agent or pipeline version linked as a tool of an agent version. In the version's
 * `tools` it is an entry of type `application` whose `settings` name the child
 * (`application_id`, `application_version_id`); the entry's own `id` is a platform tool row, not
 * the child agent. No I/O here.
 */

export const SUBAGENT_TOOL_TYPE = "application";

type Doc = Record<string, unknown>;
const isObject = (v: unknown): v is Doc => typeof v === "object" && v !== null && !Array.isArray(v);

/** A sub-agent as a version's `tools` lists it. */
export interface Subagent {
  /** The platform tool row (`tools[].id`); it changes when the link is repointed. */
  toolId?: number;
  agentId: number;
  versionId?: number;
  name: string;
  /** `pipeline` or a classic agent type (`openai`). */
  agentType?: string;
}

export const isSubagentTool = (t: unknown): boolean => isObject(t) && t.type === SUBAGENT_TOOL_TYPE;

/** The sub-agent an `application` tool entry names; undefined when it names no agent. */
export function subagentOf(t: unknown): Subagent | undefined {
  if (!isObject(t) || !isSubagentTool(t)) return undefined;
  const s = isObject(t.settings) ? t.settings : {};
  const agentId = Number(s.application_id);
  if (!Number.isInteger(agentId) || agentId <= 0) return undefined;
  const versionId = Number(s.application_version_id);
  return {
    ...(typeof t.id === "number" ? { toolId: t.id } : {}),
    agentId,
    ...(Number.isInteger(versionId) && versionId > 0 ? { versionId } : {}),
    name: typeof t.name === "string" && t.name ? t.name : `agent ${agentId}`,
    ...(typeof t.agent_type === "string" ? { agentType: t.agent_type } : {}),
  };
}

/** Every sub-agent of a version's `tools`, in order. */
export function subagentsOf(tools: unknown): Subagent[] {
  return (Array.isArray(tools) ? tools : []).map(subagentOf).filter((s): s is Subagent => s !== undefined);
}

/** "Researcher (agent 12, version 40)" / "Flow (pipeline 13, version 41)". */
export function subagentLabel(s: Pick<Subagent, "name" | "agentId" | "versionId" | "agentType">): string {
  const kind = s.agentType === "pipeline" ? "pipeline" : "agent";
  return `${s.name} (${kind} ${s.agentId}${s.versionId === undefined ? "" : `, version ${s.versionId}`})`;
}

/**
 * The platform's refusals of a sub-agent link, said for the terminal. `undefined` for any other text
 * (then the platform's own words are shown).
 */
export function subagentRefusalText(text: string): string | undefined {
  if (/circular reference/i.test(text)) return `${text}\nA sub-agent may not lead back to the agent it is added to`;
  if (/bind (same|an) agent to itself/i.test(text)) return "An agent can't be its own sub-agent";
  return undefined;
}
