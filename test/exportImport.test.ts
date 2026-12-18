import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CHUNK_SIZE, exportCommand as chatExport, importCommand as chatImport, previewLines, uploadChat } from "../src/commands/chatTransfer.js";
import {
  CREDENTIALS_NOTE,
  PREVIEW_NOTE,
  PUBLIC_TARGET,
  exportApplicationsCommand,
  exportToolkitsCommand,
  forkApplicationCommand,
  forkSkillCommand,
  forkToolkitsCommand,
  importCommand,
} from "../src/commands/exportImport.js";
import { formatAgentDetails } from "../src/commands/inspect.js";
import { ctx, operationFor, resetContext } from "../src/context.js";
import { EliteaClient } from "../src/elitea.js";
import { EXIT, exitCodeOf } from "../src/errors.js";
import { ASK_COMMANDS, READ_COMMANDS } from "../src/integrations/eliteaContext.js";
import { writeZip } from "../src/zip.js";

const BASE = "/api/v2/elitea_core";
const P = 4;
const TARGET = 12;
const ME = 7;

let dir: string;
let logs: string[];
let errors: string[];
let out: string;
let calls: Array<{ method: string; path: string; query: URLSearchParams; body?: unknown; form?: FormData }>;

const MODELS = { items: [{ name: "m-default" }, { name: "m-kept" }], default_model_name: "m-default" };
const BUNDLE = {
  applications: [
    { id: 10, name: "Bot", owner_id: P, import_uuid: "a1", original_exported: true, versions: [{ id: 100, name: "base", agent_type: "openai", llm_settings: { model_name: "m-gone" }, tools: [{ import_uuid: "t1" }] }] },
  ],
  toolkits: [{ id: 41, import_uuid: "t1", type: "jira", name: "Jira EL", settings: { jira_configuration: { elitea_title: "jira", private: true } } }],
  skills: [],
  _metadata: { version: 2, warnings: ["Skill 'x' could not be exported"] },
};

interface World {
  agents: Array<{ id: number; name: string; agent_type: string; versions: Array<{ id: number; name: string }> }>;
  toolkits: Array<{ id: number; type: string; name: string; settings: Record<string, unknown> }>;
  importAnswer: { status: number; body: unknown };
  forkAnswer: { status: number; body: unknown };
  forkToolkitAnswer: { status: number; body: unknown };
  /** Paths that never answer; the request ends only when its signal aborts (#8032). */
  stuck?: string;
  targetToolkits?: Array<Record<string, unknown>>;
  chatParts: number;
  failPart?: { index: number; times: number };
  exportType: string;
}
let w: World;

function world(): World {
  return {
    agents: [
      { id: 10, name: "Bot", agent_type: "openai", versions: [{ id: 100, name: "base" }, { id: 101, name: "v2" }] },
      { id: 11, name: "Flow", agent_type: "pipeline", versions: [{ id: 110, name: "base" }] },
      { id: 12, name: "Bot", agent_type: "openai", versions: [{ id: 120, name: "base" }] },
    ],
    toolkits: [{ id: 41, type: "jira", name: "Jira EL", settings: {} }],
    importAnswer: { status: 201, body: { result: { agents: [{ index: 0, id: 88, name: "Bot" }], toolkits: [], skills: [] }, errors: { agents: [], toolkits: [], skills: [] } } },
    forkAnswer: { status: 201, body: { result: { agents: [{ index: 0, id: 77, name: "Bot" }], toolkits: [], skills: [] }, errors: { agents: [], toolkits: [], skills: [] } } },
    forkToolkitAnswer: { status: 201, body: { result: { toolkits: [{ index: 0, id: 55, name: "Jira EL" }] }, already_exists: { toolkits: [] }, errors: { toolkits: [] } } },
    chatParts: 0,
    exportType: "application/octet-stream",
  };
}

function serve() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const path = decodeURI(url.pathname);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const form = init?.body instanceof FormData ? init.body : undefined;
      calls.push({ method, path, query: url.searchParams, body, form });
      const json = (data: unknown, status = 200) => Response.json(data, { status });
      let m: RegExpMatchArray | null;
      if (w.stuck !== undefined && path.startsWith(`${BASE}/${w.stuck}/`)) {
        return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
      }
      if (w.targetToolkits && path === `${BASE}/tools/prompt_lib/${TARGET}`) {
        const rows = url.searchParams.get("mcp") ? [] : w.targetToolkits;
        return json({ total: rows.length, rows });
      }

      if (path === "/api/v2/auth/user/") return json({ id: ME, name: "Ada", email: "a@a.test", personal_project_id: P });
      if (path.startsWith("/api/v2/projects/project/default/")) return json([{ id: 1, name: "promptlib_public" }, { id: P, name: "Mine" }, { id: TARGET, name: "Team QA" }]);
      if (path.startsWith("/api/v2/configurations/models/")) return json(MODELS);
      if (path.startsWith("/api/v2/configurations/configurations/")) return json({ total: 1, items: [{ elitea_title: "jira" }], shared: { total: 0, items: [] } });
      if (path === `${BASE}/applications/prompt_lib/${P}`) return json({ total: w.agents.length, rows: w.agents.map(({ versions, ...a }) => a) });
      if ((m = path.match(new RegExp(`^${BASE}/application/prompt_lib/${P}/(\\d+)$`)))) {
        const a = w.agents.find((x) => String(x.id) === m![1])!;
        return json({ ...a, version_details: { id: a.versions[0]!.id, name: a.versions[0]!.name } });
      }
      if (path.startsWith(`${BASE}/tools/prompt_lib/`)) return json({ total: w.toolkits.length, rows: url.searchParams.get("mcp") ? [] : w.toolkits });
      if ((m = path.match(new RegExp(`^${BASE}/export_import/prompt_lib/${P}/([\\d,]+)$`)))) {
        if (url.searchParams.get("format") === "md") {
          const zip = writeZip([{ path: "bot.agent.md", data: Buffer.from("---\nname: Bot\ntoolkits:\n- toolkit: Jira EL\n  type: jira\n  settings:\n    jira_configuration:\n      elitea_title: jira\n---\nHi") }]);
          return new Response(new Uint8Array(zip), { headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="bot.agent.zip"' } });
        }
        return new Response(JSON.stringify(BUNDLE), { headers: { "content-type": "application/json", "content-disposition": 'inline; filename="elitea_agents_2026-12-15.json"' } });
      }
      if (path.startsWith(`${BASE}/export_toolkit/prompt_lib/${P}/`)) return json({ toolkits: BUNDLE.toolkits, _metadata: { version: 2 } });
      if (path === `${BASE}/import_wizard/prompt_lib/${P}`) return json(w.importAnswer.body, w.importAnswer.status);
      if (path === `${BASE}/fork/prompt_lib/${TARGET}`) return json(w.forkAnswer.body, w.forkAnswer.status);
      if (path === `${BASE}/fork_toolkit/prompt_lib/${TARGET}`) return json(w.forkToolkitAnswer.body, w.forkToolkitAnswer.status);
      if (path === `${BASE}/skills/prompt_lib/${P}`) return json({ total: 1, rows: [{ id: 5, name: "notes" }] });
      if (path === `${BASE}/skill/prompt_lib/${P}/5`) return json({ id: 5, name: "notes", versions: [{ id: 50, name: "base" }, { id: 51, name: "v2" }], version_details: { id: 50, name: "base" } });
      if ((m = path.match(new RegExp(`^${BASE}/skill_export_fork/prompt_lib/${P}/5(?:/(\\d+))?$`)))) return json({ skills: [{ id: 5, name: "notes", owner_id: P, entity: "skills", versions: [{ id: Number(m[1] ?? 50), name: "base" }] }] });
      if (path === `${BASE}/conversation/prompt_lib/${P}/9`) return json({ id: 9, name: "Review chat", participants: [] });
      if (path === `${BASE}/conversation_export/prompt_lib/${P}/9`) {
        if (url.searchParams.get("summary")) return json({ messages_count: 3, attachments_count: 2, available_count: 2, missing_count: 0, total_size: 2048 });
        return new Response("ENCRYPTED", { headers: { "content-type": w.exportType, "content-disposition": 'attachment; filename="Review chat.json.enc"', "x-export-missing-files": "0" } });
      }
      if (path === `${BASE}/conversation_import/prompt_lib/${P}` && method === "POST") {
        const index = Number(form!.get("chunk_index"));
        if (w.failPart && w.failPart.index === index && w.failPart.times > 0) {
          w.failPart.times--;
          return new Response("bad gateway", { status: 502 });
        }
        w.chatParts++;
        if (index + 1 < Number(form!.get("total_chunks"))) return json({ status: "chunk_received" }, 202);
        return json({
          import_id: "imp-1",
          name: "Review chat",
          messages_count: 3,
          attachments: [
            { export_path: "a/1.png", name: "1.png", size: 10, available: true, too_large: false },
            { export_path: "a/2.png", name: "2.png", size: 10, available: false },
          ],
          participants: [{ id: 1, name: "Reviewer", status: "same" }, { id: 2, name: "Old bot", status: "not_found" }],
        });
      }
      if (path === `${BASE}/conversation_import/prompt_lib/${P}/imp-1` && method === "PUT") return json({ conversation: { id: 900, name: "Review chat" }, failed_attachments: [] }, 201);
      if (path === `${BASE}/conversation_import/prompt_lib/${P}/imp-1` && method === "DELETE") return new Response(null, { status: 204 });
      return new Response(`unexpected ${method} ${path}`, { status: 500 });
    }),
  );
}

const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as Error);
const writes = () => calls.filter((c) => c.method !== "GET");

beforeEach(async () => {
  resetContext();
  dir = await mkdtemp(join(tmpdir(), "elitea-cli-transfer-"));
  process.env.ELITEA_CLI_HOME = join(dir, "home");
  process.env.ELITEA_CLI_NO_KEYCHAIN = "1";
  process.env.ELITEA_CLI_URL = "https://elitea.test";
  process.env.ELITEA_CLI_TOKEN = "tok-0123456789abcdef";
  process.env.ELITEA_CLI_PROJECT = String(P);
  for (const v of ["ELITEA_CLI_OUTPUT", "ELITEA_CLI_ENV", "CI", "NO_COLOR"]) delete process.env[v];
  logs = [];
  errors = [];
  out = "";
  calls = [];
  w = world();
  serve();
  vi.spyOn(console, "log").mockImplementation((...a) => void logs.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void errors.push(a.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out += Buffer.from(chunk as Uint8Array).toString();
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe("agents|pipelines|toolkits export (AC-1…AC-6)", () => {
  it("saves the platform's JSON and says what it holds, with the warnings and the credentials note", async () => {
    const path = join(dir, "bot.json");
    await exportApplicationsCommand("agent", ["10"], { out: path });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(BUNDLE);
    expect(logs).toEqual([`Exported 1 agent(s), 1 toolkit(s), 0 skill(s) to ${path}`]);
    expect(errors).toEqual(["Skill 'x' could not be exported", CREDENTIALS_NOTE]);
    expect(calls.find((c) => c.path.includes("export_import"))!.query.get("as_file")).toBe("true");
  });

  it("an existing file is refused without --force (exit 6)", async () => {
    const path = join(dir, "bot.json");
    await writeFile(path, "old");
    const err = await failure(exportApplicationsCommand("agent", ["10"], { out: path }));
    expect(err?.message).toBe(`${path} exists; pass --force to overwrite`);
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(await readFile(path, "utf8")).toBe("old");
  });

  it("-q hides the credentials note and prints the path", async () => {
    ctx.quiet = true;
    const path = join(dir, "q.json");
    await exportApplicationsCommand("agent", ["10"], { out: path });
    expect(logs).toEqual([path]);
    expect(errors).not.toContain(CREDENTIALS_NOTE);
  });

  it("-O - writes the file to stdout and every message to stderr (AC-3b)", async () => {
    await exportApplicationsCommand("agent", ["10"], { out: "-" });
    expect(JSON.parse(out)).toEqual(BUNDLE);
    expect(logs).toEqual([]);
    expect(errors.at(-1)).toBe("Exported 1 agent(s), 1 toolkit(s), 0 skill(s) to stdout");
  });

  it("--format md: a ZIP answer to a path without .zip gets .zip and says so", async () => {
    const path = join(dir, "bot");
    await exportApplicationsCommand("agent", ["10"], { format: "md", out: path });
    expect((await readFile(`${path}.zip`)).subarray(0, 2).toString()).toBe("PK");
    expect(errors).toContain(`EliteA sent a ZIP; saved as ${path}.zip`);
    expect(errors).toContain(CREDENTIALS_NOTE);
    expect(logs).toEqual([`Exported 1 agent(s), 1 toolkit(s), 0 skill(s) to ${path}.zip`]);
  });

  it("--agent-version names one version by name; unknown → exit 5; with two agents → exit 2", async () => {
    await exportApplicationsCommand("agent", ["10"], { agentVersion: "v2", out: join(dir, "v2.json") });
    expect(calls.find((c) => c.path.includes("export_import"))!.query.get("follow_version_ids")).toBe("101");
    const unknown = await failure(exportApplicationsCommand("agent", ["10"], { agentVersion: "v9" }));
    expect([unknown?.message, exitCodeOf(unknown)]).toEqual(["No version 'v9' in Bot", EXIT.notFound]);
    const two = await failure(exportApplicationsCommand("agent", ["10", "11"], { agentVersion: "v2" }));
    expect([two?.message, exitCodeOf(two)]).toEqual(["--agent-version takes one agent", EXIT.usage]);
  });

  it("a pipeline given to agents export (and the reverse) → exit 5, nothing written (AC-3a)", async () => {
    const a = await failure(exportApplicationsCommand("agent", ["Flow"], {}));
    expect([a?.message, exitCodeOf(a)]).toEqual(["'Flow' is a pipeline; use elitea-cli pipelines export", EXIT.notFound]);
    const b = await failure(exportApplicationsCommand("pipeline", ["10"], {}));
    expect(b?.message).toBe("'Bot' is an agent; use elitea-cli agents export");
    expect(calls.some((c) => c.path.includes("export_import"))).toBe(false);
  });

  it("no name outside a terminal → exit 2", async () => {
    const err = await failure(exportApplicationsCommand("agent", [], {}));
    expect(exitCodeOf(err)).toBe(EXIT.usage);
  });

  it("toolkits export: JSON only (AC-5)", async () => {
    const md = await failure(exportToolkitsCommand(["41"], { format: "md" }));
    expect([md?.message, exitCodeOf(md)]).toEqual(["Toolkits export as JSON only", EXIT.usage]);
    const path = join(dir, "tk.json");
    await exportToolkitsCommand(["Jira EL"], { out: path });
    expect(logs).toEqual([`Exported 1 toolkit(s) to ${path}`]);
    expect(errors).toEqual([CREDENTIALS_NOTE]);
  });
});

describe("import (AC-7…AC-12)", () => {
  const file = async (name: string, data: unknown) => {
    const path = join(dir, name);
    await writeFile(path, typeof data === "string" || Buffer.isBuffer(data) ? (data as string) : JSON.stringify(data));
    return path;
  };

  it("posts the flat list, the models checked, and prints what was made", async () => {
    await importCommand(await file("b.json", BUNDLE), {});
    const sent = writes()[0]!;
    expect(sent.path).toBe(`${BASE}/import_wizard/prompt_lib/${P}`);
    const items = sent.body as Array<Record<string, unknown>>;
    expect(items.map((i) => i.entity)).toEqual(["agents", "toolkits"]);
    expect((items[0]!.versions as Array<{ llm_settings: unknown }>)[0]!.llm_settings).toEqual({ model_name: "m-default" });
    expect(logs).toEqual(["Imported: agent 'Bot' (88)", "Changed model: agent 'Bot' version 'base' 'm-gone' → 'm-default'"]);
    expect(errors).toContain("Note: another agent is named 'Bot' (10)");
  });

  it("partial (207) → the lines, Not imported, Imported k of n, exit 6", async () => {
    w.importAnswer = {
      status: 207,
      body: {
        // The flat list: agents (Bot 0, Two 1), then the toolkit (2).
        result: { agents: [{ index: 0, id: 88, name: "Bot" }], toolkits: [{ index: 2, id: 41, name: "Jira EL" }] },
        errors: { toolkits: [{ index: 2, msg: 'Toolkit "Jira EL" already exists in project and was reused (existing toolkit ID: 41) instead of creating a new one' }], agents: [{ index: 1, msg: "Validation error: x" }] },
      },
    };
    const err = await failure(importCommand(await file("b.json", { ...BUNDLE, applications: [...BUNDLE.applications, { name: "Two", versions: [] }] }), {}));
    expect(logs).toEqual(["Imported: agent 'Bot' (88)", "Reused: toolkit 'Jira EL' (41) already in the project", "Changed model: agent 'Bot' version 'base' 'm-gone' → 'm-default'"]);
    expect(err?.message).toBe("Not imported: agent 'Two': Validation error: x\nImported 2 of 3 items");
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
  });

  it("nothing imported (400 with errors) → exit 6 with the reasons", async () => {
    w.importAnswer = { status: 400, body: { result: { agents: [] }, errors: { agents: [{ index: 0, msg: "Not imported: another item in this import failed the conversation starter checks." }] } } };
    const err = await failure(importCommand(await file("b.json", BUNDLE), {}));
    expect(err?.message).toContain("Not imported: agent 'Bot': Not imported: another item in this import failed the conversation starter checks.");
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
  });

  it("-q prints the new agent ids; -o json the platform's answer", async () => {
    ctx.quiet = true;
    await importCommand(await file("b.json", BUNDLE), {});
    expect(logs).toEqual(["88"]);
    logs = [];
    ctx.quiet = false;
    await importCommand(await file("c.json", BUNDLE), { output: "json" });
    expect(JSON.parse(logs.join("\n"))).toEqual(w.importAnswer.body);
  });

  it("--dry-run reads toolkits and credentials only and sends nothing", async () => {
    await importCommand(await file("b.json", BUNDLE), { dryRun: true });
    expect(writes()).toEqual([]);
    expect(logs).toEqual(["Agent: Bot (1 version)", "Toolkit: Jira EL — reuse 41", "Model: 'm-gone' is not in the project; version 'base' of Bot will use 'm-default'"]);
    expect(errors).toContain(PREVIEW_NOTE);
  });

  it("imports a .zip of .md exports the way the UI does", async () => {
    const zip = writeZip([{ path: "bot.agent.md", data: Buffer.from("---\nname: Zipped\nmodel: m-kept\n---\nHello") }]);
    await importCommand(await file("bot.zip", zip), {});
    const items = writes()[0]!.body as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ entity: "agents", name: "Zipped", original_exported: true, versions: [{ name: "base", instructions: "Hello", llm_settings: { model_name: "m-kept" } }] });
  });

  it("refuses another extension, a file that is not an export, and a newer format warns", async () => {
    const ext = await failure(importCommand(await file("x.txt", "{}"), {}));
    expect([ext?.message, exitCodeOf(ext)]).toEqual(["Use a .json, .md or .zip export file", EXIT.usage]);
    const path = await file("bad.json", "{oops");
    const bad = await failure(importCommand(path, {}));
    expect(bad?.message).toMatch(new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not an EliteA export: not valid JSON`));
    expect(exitCodeOf(bad)).toBe(EXIT.usage);
    const md = await failure(importCommand(await file("x.agent.md", "# no front matter"), {}));
    expect(exitCodeOf(md)).toBe(EXIT.usage);
    expect(writes()).toEqual([]);
    await importCommand(await file("new.json", { ...BUNDLE, _metadata: { version: 3 } }), { dryRun: true });
    expect(errors).toContain("This export was made by a newer EliteA (format 3); import may lose data");
  });
});

describe("fork (AC-15…AC-19b)", () => {
  it("exports with fork from the source and posts the UI's payload to the target", async () => {
    await forkApplicationCommand("agent", "10", { toProject: "Team QA" });
    const exp = calls.find((c) => c.path.includes("export_import"))!;
    expect(exp.query.get("fork")).toBe("true");
    const post = writes()[0]!;
    expect(post.path).toBe(`${BASE}/fork/prompt_lib/${TARGET}`);
    const body = post.body as { main_entity: string; applications: Array<{ versions: Array<{ tools: unknown[] }> }> };
    expect(body.main_entity).toBe("agents");
    expect(body.applications[0]!.versions[0]!.tools).toEqual([
      { type: "jira", name: "Jira EL", toolkit_name: "Jira EL", settings: { jira_configuration: { elitea_title: "jira", private: true } }, selected_tools: [], meta: {} },
    ]);
    expect(logs[0]).toBe("Forked agent 'Bot' to Team QA as 77");
  });

  it("refuses the same project, the public project, and no target outside a terminal (AC-18)", async () => {
    const same = await failure(forkApplicationCommand("agent", "10", { toProject: String(P) }));
    expect([same?.message, exitCodeOf(same)]).toEqual(["Fork goes to another project; use agents version create for a copy here", EXIT.usage]);
    const pub = await failure(forkApplicationCommand("agent", "10", { toProject: "promptlib_public" }));
    expect([pub?.message, exitCodeOf(pub)]).toEqual([PUBLIC_TARGET, EXIT.usage]);
    const none = await failure(forkApplicationCommand("agent", "10", {}));
    expect(exitCodeOf(none)).toBe(EXIT.usage);
    const tk = await failure(forkToolkitsCommand(["41"], { toProject: String(P) }));
    expect(tk?.message).toBe("Fork goes to another project; use toolkits create");
    expect(writes()).toEqual([]);
  });

  it("403 in the target → the platform's text and what is needed, exit 4 (AC-19)", async () => {
    w.forkAnswer = { status: 403, body: { error: "Access denied" } };
    const err = await failure(forkApplicationCommand("agent", "10", { toProject: String(TARGET) }));
    expect(err?.message).toBe("Access denied\nYou need editor rights in Team QA to fork into it");
    expect(exitCodeOf(err)).toBe(EXIT.denied);
  });

  it("skills fork sends main_entity skills with the chosen version", async () => {
    await forkSkillCommand("notes", { toProject: "Team QA", skillVersion: "v2" });
    expect(calls.some((c) => c.path === `${BASE}/skill_export_fork/prompt_lib/${P}/5/51`)).toBe(true);
    w.forkAnswer.body = { result: { skills: [{ index: 0, id: 66, name: "notes" }] }, errors: {} };
    logs = [];
    await forkSkillCommand("notes", { toProject: "Team QA" });
    expect((writes().at(-1)!.body as { main_entity: string }).main_entity).toBe("skills");
    expect(logs).toEqual(["Forked skill 'notes' to Team QA as 66"]);
  });

  it("toolkits fork: forked, already in the target, needs configuration (AC-17)", async () => {
    w.forkToolkitAnswer = {
      status: 207,
      body: {
        result: { toolkits: [{ index: 0, id: 55, name: "Jira EL", meta: { import_incomplete: true } }] },
        already_exists: { toolkits: [{ index: 1, id: 12, name: "GH" }] },
        errors: { toolkits: [] },
      },
    };
    await forkToolkitsCommand(["41"], { toProject: "Team QA" });
    const sent = (writes()[0]!.body as { toolkits: Array<Record<string, unknown>> }).toolkits;
    expect(sent[0]).toMatchObject({ entity: "toolkits", owner_id: P, name: "Jira EL" });
    expect(logs).toEqual(["Forked toolkit 'Jira EL' to Team QA as 55", "Already in Team QA: toolkit 'GH' (12)", "Needs configuration: toolkit 'Jira EL' (55) — missing credentials"]);
  });
});

describe("no answer to a fork or an import (#8032)", () => {
  let waited: number[];
  beforeEach(() => {
    waited = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      waited.push(ms);
      return real(5);
    });
  });
  afterEach(() => vi.mocked(AbortSignal.timeout).mockRestore());

  it("toolkits fork stops after a minute and says that nothing was created", async () => {
    w.stuck = "fork_toolkit";
    // The same name, but not a fork of this toolkit.
    w.targetToolkits = [{ id: 12, type: "jira", name: "Jira EL", settings: {}, meta: {} }];
    const err = await failure(forkToolkitsCommand(["41"], { toProject: "Team QA" }));
    expect(err?.message).toBe("EliteA did not answer in 60 seconds\nNothing was created in Team QA: the fork got stuck on the server, not in your command");
    expect([exitCodeOf(err), waited]).toEqual([EXIT.timeout, [60_000]]);
  });

  it("toolkits fork names the copy when the target has it after all", async () => {
    w.stuck = "fork_toolkit";
    w.targetToolkits = [{ id: 55, type: "jira", name: "Jira EL", settings: {}, meta: { parent_project_id: P, parent_entity_id: 41 } }];
    const err = await failure(forkToolkitsCommand(["41"], { toProject: "Team QA" }));
    expect(err?.message).toBe("EliteA did not answer in 60 seconds\nIn Team QA now: toolkit 'Jira EL' (55)");
  });

  it("--debug logs the request that got no answer", async () => {
    w.stuck = "fork_toolkit";
    w.targetToolkits = [];
    ctx.debug = true;
    await failure(forkToolkitsCommand(["41"], { toProject: "Team QA" }));
    expect(errors.some((l) => l.startsWith(`POST ${BASE}/fork_toolkit/prompt_lib/${TARGET} → no answer, stopped waiting (`))).toBe(true);
  });

  it("agents fork waits longer and warns against a blind retry", async () => {
    w.stuck = "fork";
    const err = await failure(forkApplicationCommand("agent", "10", { toProject: "Team QA" }));
    expect(err?.message).toBe("EliteA did not answer in 10 minutes. Some items may have been created: look in Team QA before you run the command again");
    expect([exitCodeOf(err), waited]).toEqual([EXIT.timeout, [600_000]]);
  });
});

describe("agents get: Forked from (AC-20)", () => {
  it("shows the parent's project and id when the version's meta has them", () => {
    const agent = { id: 77, name: "Bot", versions: [{ id: 700, name: "base" }], version_details: { id: 700, name: "base" } };
    const forked = formatAgentDetails(agent, { id: 700, name: "base", meta: { parent_project_id: 4, parent_entity_id: 10 } }, []);
    expect(forked).toContain("Forked from:     project 4, agent 10");
    expect(formatAgentDetails(agent, { id: 700, name: "base", meta: {} }, []).some((l) => l.startsWith("Forked from"))).toBe(false);
  });
});

describe("chats export and import (AC-21…AC-27)", () => {
  it("export saves the file and counts; a plain file warns", async () => {
    const path = join(dir, "chat.json.enc");
    await chatExport("9", { out: path });
    expect(await readFile(path, "utf8")).toBe("ENCRYPTED");
    expect(logs).toEqual([`Exported chat 'Review chat' (3 messages, 0 attachments) to ${path}`]);
    w.exportType = "application/json; charset=utf-8";
    await chatExport("9", { out: join(dir, "plain.json"), attachments: true });
    expect(errors).toContain("This file is not encrypted and cannot be imported into EliteA");
    expect(logs.at(-1)).toContain("(3 messages, 2 attachments)");
  });

  it("export --summary writes nothing", async () => {
    await chatExport("9", { summary: true });
    expect(logs).toEqual(["Chat:         Review chat (9)", "Messages:     3", "Attachments:  2", "Total size:   2 KB"]);
  });

  it("import refuses another extension before any request", async () => {
    const err = await failure(chatImport(join(dir, "x.json"), {}));
    expect([err?.message, exitCodeOf(err)]).toEqual(["Use a .json.enc or .zip.enc chat export", EXIT.usage]);
    expect(calls).toEqual([]);
  });

  it("--yes: preview, commit with the importable attachments and the skipped participant", async () => {
    const path = join(dir, "c.json.enc");
    await writeFile(path, "ENC");
    expect(await chatImport(path, { yes: true, skipParticipant: ["Old bot"] })).toBe(EXIT.ok);
    const put = writes().find((c) => c.method === "PUT")!;
    expect(put.body).toEqual({ selected_attachments: ["a/1.png"], skip_participants: [2] });
    expect(logs).toEqual(["Imported chat 'Review chat' (900)"]);
    expect(errors).toContain("  Old bot: not found");
  });

  it("no terminal without --yes discards the upload, exit 2 (AC-24b)", async () => {
    const path = join(dir, "c.zip.enc");
    await writeFile(path, "ENC");
    const err = await failure(chatImport(path, {}));
    expect(exitCodeOf(err)).toBe(EXIT.usage);
    expect(writes().map((c) => c.method)).toEqual(["POST", "DELETE"]);
  });

  it("--no-attachments sends none; an unknown --skip-participant discards and exits 2", async () => {
    const path = join(dir, "c.json.enc");
    await writeFile(path, "ENC");
    await chatImport(path, { yes: true, attachments: false });
    expect((writes().find((c) => c.method === "PUT")!.body as { selected_attachments: unknown[] }).selected_attachments).toEqual([]);
    calls = [];
    const err = await failure(chatImport(path, { yes: true, skipParticipant: ["Nobody"] }));
    expect(exitCodeOf(err)).toBe(EXIT.usage);
    expect(writes().map((c) => c.method)).toEqual(["POST", "DELETE"]);
  });

  it("uploads in parts, retries a failed part once, and stops after a second failure (AC-24c)", async () => {
    const client = new EliteaClient("https://elitea.test", "tok");
    const data = Buffer.alloc(25);
    w.failPart = { index: 1, times: 1 };
    const preview = await uploadChat(client, P, data, "c.json.enc", 10);
    expect(preview.import_id).toBe("imp-1");
    const parts = calls.filter((c) => c.method === "POST").map((c) => `${c.form!.get("chunk_index")}/${c.form!.get("total_chunks")}`);
    expect(parts).toEqual(["0/3", "1/3", "1/3", "2/3"]);
    w.failPart = { index: 0, times: 2 };
    const err = await failure(uploadChat(client, P, data, "c.json.enc", 10));
    expect(err?.message).toMatch(/^Upload failed at part 1 of 3: /);
    expect(exitCodeOf(err)).toBe(EXIT.general);
    expect(CHUNK_SIZE).toBe(5 * 1024 * 1024);
  });

  it("the preview names participants as same, name only or not found", () => {
    const lines = previewLines({ import_id: "x", name: "C", messages_count: 1, participants: [{ id: 1, name: "A", status: "same" }, { id: 2, name: "B", status: "name_only" }, { id: 3, name: "D", status: "not_found" }] });
    expect(lines.slice(-3)).toEqual(["  A: same", "  B: name only", "  D: not found"]);
  });
});

describe("agents ask, scoped tokens (AC-29)", () => {
  const asks = (cmd: string) => ASK_COMMANDS.some((p) => cmd === p || cmd.startsWith(`${p} `));
  it("export, import and fork ask; no read command is covered", () => {
    for (const cmd of [
      ...["agents", "pipelines", "toolkits"].flatMap((r) => ["export", "import", "fork"].map((v) => `${r} ${v}`)),
      "skills fork",
      "chats export",
      "chats import",
      "agents import --dry-run",
      "chats export --summary",
    ]) {
      expect(asks(cmd)).toBe(true);
    }
    for (const read of READ_COMMANDS) expect(asks(read)).toBe(false);
  });

  it("import and fork are build operations for scoped tokens", () => {
    for (const cmd of ["agents import", "pipelines fork", "toolkits import", "toolkits fork", "skills fork"]) expect(operationFor(cmd)).toBe("build");
    expect(operationFor("agents export")).toBeUndefined();
  });
});
