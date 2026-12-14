import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getCommand } from "../src/commands/inspect.js";
import { updateCommand } from "../src/commands/authoring.js";
import { subagentAddCommand, subagentListCommand, subagentRemoveCommand } from "../src/commands/subagents.js";
import { readOnlyCommand as codexReadOnly } from "../src/codexGate.js";
import { ctx, operationFor, resetContext } from "../src/context.js";
import { EXIT, exitCodeOf } from "../src/errors.js";
import { ELITEA_PERMISSIONS, READ_COMMANDS, pluginFiles } from "../src/integrations/claudePlugin.js";
import { skillBody } from "../src/integrations/eliteaContext.js";
import { subagentLabel, subagentOf, subagentsOf } from "../src/subagentsCore.js";

const P = 4;
const CORE = "/api/v2/elitea_core";

let dir: string;
let logs: string[];
let errors: string[];
let calls: Array<{ method: string; path: string; body?: Record<string, unknown> }>;

interface Version {
  id: number;
  name: string;
  status: string;
  agent_type: string;
  instructions: string;
  tools: Array<Record<string, unknown>>;
}
interface App {
  id: number;
  name: string;
  agent_type: string;
  default: number;
  versions: Version[];
}

/**
 * Agents as on dev.elitea.ai: Release bot (40) with a toolkit and Researcher (41) as a sub-agent;
 * Researcher, Writer (42) and a pipeline Flow (43) with two versions each where it matters.
 */
function world() {
  const v = (id: number, name: string, extra: Partial<Version> = {}): Version => ({ id, name, status: "draft", agent_type: "openai", instructions: "x", tools: [], ...extra });
  const apps: App[] = [
    {
      id: 40,
      name: "Release bot",
      agent_type: "openai",
      default: 400,
      versions: [
        v(400, "base", {
          tools: [
            { id: 1, name: "Jira EL", type: "jira", toolkit_name: "JiraEL", settings: { selected_tools: ["search"] } },
            { id: 246, name: "Researcher", type: "application", agent_type: "openai", settings: { application_id: 41, application_version_id: 410 } },
          ],
        }),
        v(401, "v1", { status: "published" }),
      ],
    },
    { id: 41, name: "Researcher", agent_type: "openai", default: 410, versions: [v(410, "base"), v(411, "v2")] },
    { id: 42, name: "Writer", agent_type: "openai", default: 420, versions: [v(420, "base")] },
    { id: 43, name: "Flow", agent_type: "pipeline", default: 430, versions: [v(430, "base", { agent_type: "pipeline" })] },
    { id: 44, name: "Leaf", agent_type: "openai", default: 440, versions: [v(440, "base")] },
  ];
  return { apps, nextToolId: 500 };
}

let w: ReturnType<typeof world>;

const app = (id: number) => w.apps.find((a) => a.id === id);
const versionOf = (agentId: number, versionId: number) => app(agentId)?.versions.find((x) => x.id === versionId);
const subsOf = (v: Version) => v.tools.filter((t) => t.type === "application").map((t) => t.settings as { application_id: number; application_version_id: number });

/** Every (agent, version) reachable from this one through its sub-agents (the backend's walk). */
function reachable(agentId: number, versionId: number, seen = new Set<string>()): Set<string> {
  const v = versionOf(agentId, versionId);
  for (const s of v ? subsOf(v) : []) {
    const key = `${s.application_id}:${s.application_version_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    reachable(s.application_id, s.application_version_id, seen);
  }
  return seen;
}

/** Agent tiers of a subtree (pipelines count 0), as publish_utils counts them. */
function tiers(agentId: number, versionId: number): number {
  const a = app(agentId)!;
  const v = versionOf(agentId, versionId)!;
  const own = a.agent_type === "pipeline" ? 0 : 1;
  return own + Math.max(0, ...subsOf(v).map((s) => tiers(s.application_id, s.application_version_id)));
}

function serve() {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const path = url.pathname;
    calls.push({ method, path, body });
    const json = (data: unknown, status = 200) => Response.json(data, { status });
    let m: RegExpMatchArray | null;

    if (path === "/api/v2/auth/user/") return json({ id: 7, name: "Ada", email: "ada@a.test", personal_project_id: 9 });
    if (path === `${CORE}/applications/prompt_lib/${P}`) {
      return json({ total: w.apps.length, rows: w.apps.map(({ id, name, agent_type }) => ({ id, name, agent_type })) });
    }
    if ((m = path.match(new RegExp(`^${CORE}/application/prompt_lib/${P}/(\\d+)$`)))) {
      const a = app(Number(m[1]));
      if (!a) return json({ error: "not found" }, 404);
      const def = a.versions.find((x) => x.id === a.default)!;
      return json({ id: a.id, name: a.name, agent_type: a.agent_type, versions: a.versions.map(({ id, name, status }) => ({ id, name, status })), version_details: { id: def.id, name: def.name } });
    }
    if ((m = path.match(new RegExp(`^${CORE}/version/prompt_lib/${P}/(\\d+)/(\\d+)$`)))) {
      const v = versionOf(Number(m[1]), Number(m[2]));
      if (!v) return json({ error: "not found" }, 400);
      if (method === "GET") return json({ ...v, instructions_sha256: "s" });
      if (method === "PUT") return json({ ...v, ...body, tools: v.tools }, 201);
    }
    if ((m = path.match(new RegExp(`^${CORE}/application_skills/prompt_lib/${P}/(\\d+)$`)))) return json({ skills: [], max_skills: 50 });
    // The toolkit PATCH: links anything, sub-agents included, with no cycle or depth check — the
    // reason update -f must not send sub-agents here.
    if ((m = path.match(new RegExp(`^${CORE}/tool/prompt_lib/${P}/(\\d+)$`)))) {
      if (method === "GET") return json({ id: Number(m[1]), type: "jira", name: "Jira", settings: {} });
      if (method === "PATCH") {
        const v = versionOf(Number(body!.entity_id), Number(body!.entity_version_id))!;
        if (body!.has_relation) v.tools.push({ id: Number(m[1]), name: "Toolkit", type: "jira", settings: {} });
        else v.tools = v.tools.filter((t) => t.id !== Number(m![1]));
        return json({ has_relation: body!.has_relation }, 201);
      }
    }
    // application_relation/<child app>/<child version>, as application_tools.application_toolkit_change_relation.
    if ((m = path.match(new RegExp(`^${CORE}/application_relation/prompt_lib/${P}/(\\d+)/(\\d+)$`))) && method === "PATCH") {
      const childId = Number(m[1]);
      const childVersionId = Number(m[2]);
      const parentId = Number(body!.entity_id);
      const parentVersionId = Number(body!.entity_version_id);
      if (parentId === childId) return json({ error: `Can not bind same agent to itself: application_id=${childId}` }, 400);
      const child = versionOf(childId, childVersionId);
      if (!child && body!.has_relation) return json({ error: `Child application[${childId}] version[${childVersionId}] not found` }, 400);
      const parent = versionOf(parentId, parentVersionId);
      if (!parent) return json({ error: `Application[${parentId}] version[${parentVersionId}] not found` }, 400);
      if (parent.status === "published") return json({ error: `Version id ${parent.id} is published and can not be updated` }, 400);
      const linked = parent.tools.find((t) => t.type === "application" && (t.settings as { application_id: number }).application_id === childId);
      if (!body!.has_relation) {
        if (!linked) return json({ ok: true, already_removed: true }, 201);
        parent.tools = parent.tools.filter((t) => t !== linked);
        return json({ has_relation: false, tool_id: linked.id }, 201);
      }
      // The child at tier 2 may hold one more agent tier below it (MAX_AGENT_NESTING_TIERS = 3).
      if (tiers(childId, childVersionId) > 2) return json({ error: `Agent nesting is limited to 3 tiers: '${app(childId)!.name}' goes deeper` }, 400);
      if (reachable(childId, childVersionId).has(`${parentId}:${parentVersionId}`)) {
        return json({ error: `Adding this agent would create a circular reference: application ${parentId} version ${parentVersionId} is already reachable from application ${childId}.` }, 400);
      }
      if (linked) {
        const s = linked.settings as { application_version_id: number };
        if (s.application_version_id === childVersionId) return json({ error: `Already exists relation with toolkit id ${String(linked.id)}` }, 400);
        s.application_version_id = childVersionId;
        return json({ has_relation: true, tool_id: linked.id, updated_version: true }, 201);
      }
      const tool = { id: w.nextToolId++, name: app(childId)!.name, type: "application", agent_type: app(childId)!.agent_type, settings: { application_id: childId, application_version_id: childVersionId } };
      parent.tools.push(tool);
      return json({ has_relation: true, tool_id: tool.id }, 201);
    }
    return new Response("unexpected", { status: 500 });
  });
  vi.stubGlobal("fetch", fetchMock);
}

const writes = () => calls.filter((c) => c.method !== "GET");
const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as Error);
const base = () => versionOf(40, 400)!;

async function file(name: string, content: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
}

beforeEach(async () => {
  resetContext();
  dir = await mkdtemp(join(tmpdir(), "elitea-cli-sub-"));
  process.env.ELITEA_CLI_HOME = dir;
  process.env.ELITEA_CLI_NO_KEYCHAIN = "1";
  process.env.ELITEA_CLI_URL = "https://elitea.test";
  process.env.ELITEA_CLI_TOKEN = "tok-0123456789abcdef";
  process.env.ELITEA_CLI_PROJECT = String(P);
  for (const v of ["ELITEA_CLI_OUTPUT", "ELITEA_CLI_ENV", "CI", "NO_COLOR"]) delete process.env[v];
  logs = [];
  errors = [];
  calls = [];
  w = world();
  serve();
  vi.spyOn(console, "log").mockImplementation((...a) => void logs.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void errors.push(a.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (logs.push(String(chunk)), true));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
  for (const v of ["ELITEA_CLI_URL", "ELITEA_CLI_TOKEN", "ELITEA_CLI_PROJECT"]) delete process.env[v];
  resetContext();
});

// ---------------------------------------------------------------------------------------------

describe("sub-agent tool entries", () => {
  it("reads the child from settings, not the tool row id", () => {
    const t = { id: 246, type: "application", name: "Agent2", agent_type: "openai", settings: { application_id: 260, application_version_id: 364 } };
    expect(subagentOf(t)).toEqual({ toolId: 246, agentId: 260, versionId: 364, name: "Agent2", agentType: "openai" });
    expect(subagentOf({ id: 1, type: "jira", settings: {} })).toBeUndefined();
    expect(subagentOf({ type: "application", settings: {} })).toBeUndefined();
    expect(subagentsOf(null)).toEqual([]);
    expect(subagentLabel({ name: "Flow", agentId: 3, versionId: 4, agentType: "pipeline" })).toBe("Flow (pipeline 3, version 4)");
  });
});

describe("agents subagents list", () => {
  it("lists the sub-agents only, not the toolkits", async () => {
    await subagentListCommand("Release bot", { output: "json" });
    expect(JSON.parse(logs.join(""))).toEqual([{ id: 41, name: "Researcher", version_id: 410, type: "agent" }]);
    logs = [];
    await subagentListCommand("Writer", {});
    expect(errors).toEqual(["Writer/base has no sub-agents"]);
  });

  it("agents get shows Sub-agents apart from Toolkits", async () => {
    await getCommand("agent", "Release bot", {});
    expect(logs).toContain("Toolkits:        JiraEL (jira)");
    expect(logs).toContain("Sub-agents:      Researcher (agent 41, version 410)");
  });
});

describe("agents subagents add", () => {
  it("adds an agent with its default version through application_relation", async () => {
    await subagentAddCommand("Release bot", "Writer", {});
    expect(writes()).toEqual([
      { method: "PATCH", path: `${CORE}/application_relation/prompt_lib/${P}/42/420`, body: { entity_id: 40, entity_version_id: 400, has_relation: true } },
    ]);
    expect(logs).toEqual(["Added agent Writer (base) as a sub-agent of Release bot/base"]);
    expect(subsOf(base()).map((s) => s.application_id)).toEqual([41, 42]);
  });

  it("adds a pipeline as a sub-agent; -o json says what was linked", async () => {
    await subagentAddCommand("40", "Flow", { output: "json" });
    expect(JSON.parse(logs.join(""))).toEqual({
      agent: { id: 40, name: "Release bot" },
      version: { id: 400, name: "base" },
      subagent: { id: 43, name: "Flow", type: "pipeline", version: { id: 430, name: "base" } },
      status: "attached",
    });
  });

  it("already a sub-agent with that version → exit 0, nothing sent", async () => {
    await subagentAddCommand("Release bot", "Researcher", {});
    expect(logs).toEqual(["Researcher (base) is already a sub-agent of Release bot/base"]);
    expect(writes()).toEqual([]);
  });

  it("another version of a linked sub-agent moves the link (one link per child, as the platform keeps it)", async () => {
    await subagentAddCommand("Release bot", "Researcher", { subagentVersion: "v2" });
    expect(writes()[0]!.path).toBe(`${CORE}/application_relation/prompt_lib/${P}/41/411`);
    expect(logs).toEqual(["Release bot/base now uses Researcher (v2) from version base"]);
    expect(subsOf(base())).toEqual([{ application_id: 41, application_version_id: 411 }]);
  });

  it("an agent as its own sub-agent → exit 6 before anything is sent", async () => {
    const err = await failure(subagentAddCommand("Release bot", "Release bot", {}));
    expect(err?.message).toBe("An agent can't be its own sub-agent");
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(writes()).toEqual([]);
  });

  it("a cycle → the platform's refusal, exit 6, nothing linked", async () => {
    // Release bot → Researcher already; Researcher → Release bot would close the loop.
    const err = await failure(subagentAddCommand("Researcher", "Release bot", {}));
    expect(err?.message).toBe(
      "Adding this agent would create a circular reference: application 41 version 410 is already reachable from application 40.\nA sub-agent may not lead back to the agent it is added to",
    );
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(subsOf(versionOf(41, 410)!)).toEqual([]);
  });

  it("a longer cycle through a pipeline (Flow → Release bot → Researcher, then Researcher → Flow) is refused too", async () => {
    // A pipeline adds no agent tier, so this is within the depth limit and only the cycle check stops it.
    versionOf(43, 430)!.tools = [{ id: 702, type: "application", name: "Release bot", settings: { application_id: 40, application_version_id: 400 } }];
    const err = await failure(subagentAddCommand("Researcher", "Flow", {}));
    expect(err?.message).toMatch(/^Adding this agent would create a circular reference/);
    expect(subsOf(versionOf(41, 410)!)).toEqual([]);
  });

  it("a cycle that is also too deep gets the depth refusal (the platform checks depth first)", async () => {
    await subagentAddCommand("Researcher", "Writer", {});
    const err = await failure(subagentAddCommand("Writer", "Release bot", {}));
    expect(err?.message).toMatch(/nesting is limited/);
    expect(subsOf(versionOf(42, 420)!)).toEqual([]);
  });

  it("too deep a nesting → the platform's refusal, exit 6", async () => {
    // Researcher → Writer → Leaf is 3 agent tiers; under Release bot it would be 4.
    w.apps.find((a) => a.id === 41)!.versions[0]!.tools = [];
    await subagentAddCommand("Writer", "Leaf", {});
    await subagentAddCommand("Researcher", "Writer", { agentVersion: "v2" });
    const err = await failure(subagentAddCommand("Release bot", "Researcher", { subagentVersion: "v2" }));
    expect(err?.message).toBe("Agent nesting is limited to 3 tiers: 'Researcher' goes deeper");
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
  });

  it("a published parent version → the new-version hint, exit 6", async () => {
    const err = await failure(subagentAddCommand("Release bot", "Writer", { agentVersion: "v1" }));
    expect(err?.message).toBe("Version id 401 is published and can not be updated\nCreate a new version with `elitea-cli agents version create`");
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
  });

  it("a pipeline as the parent → exit 2: pipelines call agents from their YAML", async () => {
    const err = await failure(subagentAddCommand("Flow", "Writer", {}));
    expect(err?.message).toMatch(/^'Flow' is a pipeline: a pipeline calls agents from its YAML nodes/);
    expect(exitCodeOf(err)).toBe(EXIT.usage);
  });

  it("unknown agent, sub-agent or sub-agent version → exit 5, nothing sent", async () => {
    for (const [a, s, opts] of [["Nobody", "Writer", {}], ["Release bot", "Nobody", {}], ["Release bot", "Writer", { subagentVersion: "v9" }]] as const) {
      const err = await failure(subagentAddCommand(a, s, opts));
      expect(exitCodeOf(err), `${a} ${s}`).toBe(EXIT.notFound);
    }
    expect((await failure(subagentAddCommand("Release bot", "Writer", { subagentVersion: "v9" })))?.message).toBe('Writer has no version "v9". Versions: base');
    expect(writes()).toEqual([]);
  });

  it("-q prints only the sub-agent id", async () => {
    ctx.quiet = true;
    await subagentAddCommand("Release bot", "Writer", {});
    expect(logs).toEqual(["42"]);
  });
});

describe("agents subagents remove", () => {
  it("removes by name or id; the toolkits stay", async () => {
    await subagentRemoveCommand("Release bot", "41", {});
    expect(writes()).toEqual([
      { method: "PATCH", path: `${CORE}/application_relation/prompt_lib/${P}/41/410`, body: { entity_id: 40, entity_version_id: 400, has_relation: false } },
    ]);
    expect(logs).toEqual(["Removed sub-agent Researcher from Release bot/base"]);
    expect(base().tools.map((t) => t.id)).toEqual([1]);
  });

  it("not a sub-agent → exit 5; unknown → exit 5", async () => {
    let err = await failure(subagentRemoveCommand("Release bot", "Writer", {}));
    expect(err?.message).toBe("Writer is not a sub-agent of Release bot/base");
    expect(exitCodeOf(err)).toBe(EXIT.notFound);
    err = await failure(subagentRemoveCommand("Release bot", "Nobody", {}));
    expect(exitCodeOf(err)).toBe(EXIT.notFound);
    expect(writes()).toEqual([]);
  });

  it("a toolkit name is not a sub-agent", async () => {
    const err = await failure(subagentRemoveCommand("Release bot", "Jira EL", {}));
    expect(exitCodeOf(err)).toBe(EXIT.notFound);
    expect(writes()).toEqual([]);
  });
});

describe("update -f with sub-agents in tools (the corner case)", () => {
  const getJson = async () => {
    calls = [];
    logs = [];
    await getCommand("agent", "Release bot", { output: "json" });
    const v = JSON.parse(logs.join("")) as { tools: Array<Record<string, unknown>> };
    logs = [];
    calls = [];
    return v;
  };

  it("the version as `get -o json` prints it → No changes, nothing sent", async () => {
    const v = await getJson();
    await updateCommand("agent", "Release bot", { file: await file("same.json", JSON.stringify({ tools: v.tools })) });
    expect(errors).toContain("No changes");
    expect(writes()).toEqual([]);
  });

  it("a sub-agent copied into tools goes through application_relation, never the toolkit PATCH", async () => {
    const v = await getJson();
    // Copied from another agent's `get -o json`: its id is that agent's tool row.
    const copied = { id: 9999, type: "application", name: "Writer", settings: { application_id: 42, application_version_id: 420 } };
    await updateCommand("agent", "Release bot", { file: await file("add.json", JSON.stringify({ tools: [...v.tools, copied] })) });
    expect(writes()).toEqual([
      { method: "PATCH", path: `${CORE}/application_relation/prompt_lib/${P}/42/420`, body: { entity_id: 40, entity_version_id: 400, has_relation: true } },
    ]);
    expect(calls.some((c) => c.path.includes("/tool/prompt_lib/") && c.path.endsWith("/9999"))).toBe(false);
    expect(errors).toContain("This update changes the sub-agents (Researcher (agent 41, version 410) → Researcher (agent 41, version 410), Writer (agent 42, version 420))");
    expect(logs).toEqual(["Updated Release bot/base"]);
  });

  it("a cycle through update -f is refused by the platform, as with subagents add", async () => {
    calls = [];
    const cyclic = { type: "application", name: "Release bot", settings: { application_id: 40, application_version_id: 400 } };
    const err = await failure(updateCommand("agent", "Researcher", { file: await file("cycle.json", JSON.stringify({ tools: [cyclic] })) }));
    expect(err?.message).toMatch(/circular reference/);
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(subsOf(versionOf(41, 410)!)).toEqual([]);
    expect(writes().every((c) => c.path.includes("/application_relation/"))).toBe(true);
  });

  it("the agent itself in its tools → exit 6 before anything is sent", async () => {
    const self = { type: "application", name: "Release bot", settings: { application_id: 40, application_version_id: 400 } };
    const err = await failure(updateCommand("agent", "Release bot", { file: await file("self.json", JSON.stringify({ tools: [self] })) }));
    expect(err?.message).toBe("An agent can't be its own sub-agent");
    expect(writes()).toEqual([]);
  });

  it("leaving a sub-agent out removes it; leaving the toolkits in keeps them", async () => {
    await updateCommand("agent", "Release bot", { file: await file("drop.yaml", "tools:\n  - id: 1\n    settings: {selected_tools: [search]}\n") });
    expect(writes()).toEqual([
      { method: "PATCH", path: `${CORE}/application_relation/prompt_lib/${P}/41/410`, body: { entity_id: 40, entity_version_id: 400, has_relation: false } },
    ]);
    expect(base().tools.map((t) => t.id)).toEqual([1]);
  });

  it("another version of a linked sub-agent moves it; no version adds the default one", async () => {
    const tools = [
      { id: 1, settings: { selected_tools: ["search"] } },
      { type: "application", settings: { application_id: 41, application_version_id: 411 } },
      { type: "application", settings: { application_id: 42 } },
    ];
    await updateCommand("agent", "Release bot", { file: await file("move.json", JSON.stringify({ tools })) });
    // New links first, then the move.
    expect(writes().map((c) => c.path)).toEqual([`${CORE}/application_relation/prompt_lib/${P}/42/420`, `${CORE}/application_relation/prompt_lib/${P}/41/411`]);
    expect(subsOf(base())).toEqual([
      { application_id: 41, application_version_id: 411 },
      { application_id: 42, application_version_id: 420 },
    ]);
  });

  it("--dry-run shows the sub-agent change and sends nothing", async () => {
    const tools = [{ id: 1, settings: { selected_tools: ["search"] } }, { type: "application", settings: { application_id: 42 } }];
    await updateCommand("agent", "Release bot", { file: await file("dry.json", JSON.stringify({ tools })), dryRun: true });
    const diff = logs.join("");
    expect(diff).toContain("-  - subagent: Researcher (agent 41, version 410)");
    expect(diff).toContain("+  - subagent: Writer (agent 42, version 420)");
    expect(writes()).toEqual([]);
  });

  it("an unknown sub-agent or version → exit 5 before anything is sent", async () => {
    for (const settings of [{ application_id: 77 }, { application_id: 42, application_version_id: 999 }]) {
      const err = await failure(updateCommand("agent", "Release bot", { file: await file("bad.json", JSON.stringify({ tools: [{ id: 1 }, { type: "application", settings }] })) }));
      expect(exitCodeOf(err), JSON.stringify(settings)).toBe(EXIT.notFound);
    }
    expect(writes()).toEqual([]);
  });

  it("new links go first: a refused one leaves the old sub-agents linked (seen on dev.elitea.ai)", async () => {
    // Flow (a pipeline, no tier) → Release bot: adding Flow under Release bot is a cycle.
    versionOf(43, 430)!.tools = [{ id: 702, type: "application", name: "Release bot", settings: { application_id: 40, application_version_id: 400 } }];
    // The file replaces Researcher by Flow: the add is refused before Researcher is removed.
    const tools = [{ id: 1, settings: { selected_tools: ["search"] } }, { type: "application", settings: { application_id: 43 } }];
    const err = await failure(updateCommand("agent", "Release bot", { file: await file("swap.json", JSON.stringify({ tools })) }));
    expect(err?.message).toMatch(/circular reference/);
    expect(err?.message).not.toMatch(/only in part/);
    expect(subsOf(base())).toEqual([{ application_id: 41, application_version_id: 410 }]);
    expect(writes().map((c) => c.body?.has_relation)).toEqual([true]);
  });

  it("a refusal part-way says what was already applied (field changes included)", async () => {
    versionOf(43, 430)!.tools = [{ id: 702, type: "application", name: "Release bot", settings: { application_id: 40, application_version_id: 400 } }];
    // Writer is added, then Flow is refused.
    const tools = [...base().tools, { type: "application", settings: { application_id: 42 } }, { type: "application", settings: { application_id: 43 } }];
    const err = await failure(updateCommand("agent", "Release bot", { file: await file("part.json", JSON.stringify({ instructions: "new", tools })) }));
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(err?.message).toMatch(/circular reference/);
    expect(err?.message).toMatch(/Release bot\/base is updated only in part: the version's fields, added sub-agent Writer; run `elitea-cli agents get 40` to see it$/);
  });

  it("a refusal on the first step stops there and says only the refusal", async () => {
    // Flow (a pipeline, no tier) → Release bot: adding Flow under Release bot is a cycle.
    versionOf(43, 430)!.tools = [{ id: 702, type: "application", name: "Release bot", settings: { application_id: 40, application_version_id: 400 } }];
    const tools = [...base().tools, { type: "application", settings: { application_id: 43 } }];
    const err = await failure(updateCommand("agent", "Release bot", { file: await file("first.json", JSON.stringify({ tools })) }));
    expect(err?.message).toMatch(/circular reference/);
    expect(err?.message).not.toMatch(/only in part/);
  });

  it("a pipeline file with sub-agents → exit 2", async () => {
    const err = await failure(updateCommand("pipeline", "Flow", { file: await file("p.json", JSON.stringify({ tools: [{ type: "application", settings: { application_id: 42 } }] })) }));
    expect(exitCodeOf(err)).toBe(EXIT.usage);
    expect(writes()).toEqual([]);
  });
});

describe("Claude Code, Codex and scoped tokens", () => {
  it("add/remove need build; list is a read", () => {
    expect(operationFor("agents subagents add")).toBe("build");
    expect(operationFor("agents subagents remove")).toBe("build");
    expect(operationFor("agents subagents list")).toBeUndefined();
  });

  it("Claude: list runs unasked, add/remove always ask; the prefixes don't overlap", () => {
    expect(ELITEA_PERMISSIONS.allow).toContain("Bash(elitea-cli agents subagents list:*)");
    for (const c of ["add", "remove"]) {
      expect(ELITEA_PERMISSIONS.ask).toContain(`Bash(elitea-cli agents subagents ${c}:*)`);
      expect(READ_COMMANDS.filter((r) => r.startsWith(`agents subagents ${c}`))).toEqual([]);
    }
  });

  it("Codex: list runs in the sandbox, add/remove need approval", () => {
    expect(codexReadOnly("agents subagents list")).toBe(true);
    expect(codexReadOnly("agents subagents add")).toBe(false);
    expect(codexReadOnly("agents subagents remove")).toBe(false);
  });

  it("both skills teach sub-agents", () => {
    for (const text of [pluginFiles()["skills/elitea/SKILL.md"]!, skillBody("codex")]) {
      expect(text).toContain("## Sub-agents");
      expect(text).toContain("elitea-cli agents subagents add <agent> <subagent>");
      expect(text).toContain("elitea-cli agents subagents list <agent> --json");
      expect(text).toMatch(/a cycle/);
    }
  });
});
