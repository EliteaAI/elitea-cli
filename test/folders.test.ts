import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prompts = vi.hoisted(() => ({ answers: [] as Array<boolean | string>, asked: [] as string[] }));
vi.mock("@inquirer/prompts", async (orig) => {
  const ask = async ({ message }: { message: string }) => {
    prompts.asked.push(message);
    const next = prompts.answers.shift();
    if (next === undefined) throw new Error(`unexpected prompt: ${message}`);
    return next;
  };
  return { ...(await orig<typeof import("@inquirer/prompts")>()), confirm: ask };
});

import { listCommand as agentsListCommand } from "../src/commands/agents.js";
import { listCommand as credentialsListCommand } from "../src/commands/credentials.js";
import {
  createCommand,
  deleteCommand,
  groupMoveCommand,
  listCommand,
  moveCommand,
  pinCommand,
  removeCommand,
  renameCommand,
  showCommand,
} from "../src/commands/folders.js";
import { listSkillsCommand } from "../src/commands/skills.js";
import { listCommand as toolkitsListCommand } from "../src/commands/toolkits.js";
import { readOnlyCommand } from "../src/codexGate.js";
import { ctx, operationFor, resetContext } from "../src/context.js";
import { EXIT, exitCodeOf } from "../src/errors.js";
import { ELITEA_PERMISSIONS } from "../src/integrations/claudePlugin.js";
import { COPILOT_SKILL_FRONTMATTER } from "../src/integrations/copilot.js";
import { ASK_COMMANDS, READ_COMMANDS, skillBody } from "../src/integrations/eliteaContext.js";

const P = 4;
const SOCIAL = "/api/v2/social";
const CORE = "/api/v2/elitea_core";
const CFG = "/api/v2/configurations";
const READ_ONLY = "You have read-only access to this folder";
const NO_ACCESS = "Folder not found or you don't have permission";

interface F {
  id: number;
  name: string;
  entity_type: string;
  meta: Record<string, unknown>;
}

interface World {
  folders: F[];
  /** entity_type:entity_id → folder id */
  member: Map<string, number>;
  agents: Array<{ id: number; name: string; agent_type: string; description?: string }>;
  skills: Array<{ id: number; name: string; description?: string }>;
  toolkits: Array<{ id: number; name: string; type: string; mcp?: boolean }>;
  credentials: Array<{ id: number; elitea_title: string; label?: string; type: string; project_id: number }>;
  readOnly: Set<number>;
  hidden: Set<number>;
  /** The social plugin fails: folder routes 500, list rows lose their folder fields. */
  socialDown: boolean;
  /** Every social write answers 403 (a viewer). */
  viewer: boolean;
  /** PUT folder: someone else deletes the folder just before. */
  raceDelete: boolean;
  nextId: number;
}

let w: World;
let dir: string;
let logs: string[];
let errors: string[];
let out: string;
let calls: Array<{ method: string; path: string; query: URLSearchParams; body?: Record<string, unknown> }>;

function world(): World {
  return {
    folders: [
      { id: 11, name: "Release tools", entity_type: "skill", meta: {} },
      { id: 12, name: "Archive", entity_type: "skill", meta: { is_pinned: true } },
      { id: 13, name: "Locked", entity_type: "skill", meta: {} },
      { id: 14, name: "Secret", entity_type: "skill", meta: {} },
      { id: 21, name: "Reviewers", entity_type: "agent", meta: {} },
      { id: 22, name: "CI", entity_type: "pipeline", meta: {} },
      { id: 31, name: "VCS", entity_type: "toolkit", meta: {} },
      { id: 32, name: "Servers", entity_type: "mcp", meta: {} },
      { id: 41, name: "Jira creds", entity_type: "configuration", meta: {} },
    ],
    member: new Map([
      ["skill:101", 11],
      ["skill:103", 12],
      ["skill:104", 13],
      ["agent:201", 21],
      ["toolkit:301", 31],
      ["configuration:401", 41],
    ]),
    agents: [
      { id: 201, name: "Code reviewer", agent_type: "openai", description: "Reviews diffs" },
      { id: 202, name: "Planner", agent_type: "openai" },
      { id: 203, name: "Release notes", agent_type: "pipeline" },
    ],
    skills: [
      { id: 101, name: "release-notes", description: "Writes release notes from a diff" },
      { id: 102, name: "changelog" },
      { id: 103, name: "old-style" },
      { id: 104, name: "locked-skill" },
      { id: 105, name: "triage" },
    ],
    toolkits: [
      { id: 301, name: "Repo", type: "github" },
      { id: 302, name: "Jira EL", type: "jira" },
      { id: 303, name: "Remote", type: "mcp", mcp: true },
    ],
    credentials: [
      { id: 401, elitea_title: "jira_el", type: "jira", project_id: P },
      { id: 402, elitea_title: "github_el", type: "github", project_id: P },
      { id: 999, elitea_title: "shared_gpt", type: "open_ai", project_id: 1 },
    ],
    readOnly: new Set([13]),
    hidden: new Set([14]),
    socialDown: false,
    viewer: false,
    raceDelete: false,
    nextId: 50,
  };
}

const visibleFolder = (id: number) => w.folders.find((f) => f.id === id && !w.hidden.has(id));
const countOf = (id: number) => [...w.member.values()].filter((f) => f === id).length;
const access = (id: number) => (w.readOnly.has(id) ? "read_only" : "full");
const serial = (f: F) => ({ ...f, uuid: `u-${f.id}`, owner_id: 7, created_at: "2026-12-01T10:00:00" });

/** The platform's folder fields on a list row: agents and skills always carry them (null), toolkits and credentials only in a folder. */
function withFolder<T extends { id: number }>(entity: string, row: T, always: boolean): T {
  if (w.socialDown) return always ? { ...row, folder_id: null, folder_name: null } : row;
  const fid = w.member.get(`${entity}:${row.id}`);
  const folder = fid === undefined ? undefined : w.folders.find((f) => f.id === fid);
  if (!folder) return always ? { ...row, folder_id: null, folder_name: null } : row;
  return { ...row, folder_id: folder.id, folder_name: folder.name };
}

function idsFilter<T extends { id: number }>(rows: T[], url: URL): T[] {
  const ids = url.searchParams.get("ids");
  if (!ids) return rows;
  const set = new Set(ids.split(",").map(Number));
  expect(set.size).toBeLessThanOrEqual(100);
  return rows.filter((r) => set.has(r.id));
}

function serve() {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const path = decodeURIComponent(url.pathname);
    calls.push({ method, path, query: url.searchParams, body });
    const json = (data: unknown, status = 200) => (status === 204 ? new Response(null, { status }) : Response.json(data, { status }));
    let m: RegExpMatchArray | null;

    if (path === "/api/v2/auth/user/") return json({ id: 7, name: "Ada", email: "ada@a.test", personal_project_id: 99 });

    if (path.startsWith(SOCIAL)) {
      if (w.socialDown) return json({ error: "social is down" }, 500);
      if (w.viewer && method !== "GET") return json({ error: "Access denied" }, 403);
    }
    if (path === `${SOCIAL}/folders/prompt_lib/${P}` && method === "GET") {
      const type = url.searchParams.get("entity_type");
      if (!type) return json({ error: "entity_type is required" }, 400);
      const q = (url.searchParams.get("query") ?? "").toLowerCase();
      const counts = url.searchParams.get("include_counts") === "true";
      const rows = w.folders
        .filter((f) => f.entity_type === type && !w.hidden.has(f.id) && f.name.toLowerCase().includes(q))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((f) => ({ ...serial(f), access_level: access(f.id), ...(counts ? { entities_count: countOf(f.id) } : {}) }));
      return json({ total: rows.length, folders: rows });
    }
    if (path === `${SOCIAL}/folders/prompt_lib/${P}` && method === "POST") {
      const name = String(body!.name);
      const type = String(body!.entity_type);
      if (w.folders.some((f) => f.entity_type === type && f.name.toLowerCase() === name.trim().toLowerCase())) {
        return json({ error: `A '${type}' folder named '${name}' already exists` }, 400);
      }
      const f = { id: w.nextId++, name, entity_type: type, meta: {} };
      w.folders.push(f);
      return json(serial(f), 201);
    }
    if ((m = path.match(new RegExp(`^${SOCIAL}/folder/prompt_lib/${P}/(\\d+)$`)))) {
      const id = Number(m[1]);
      const f = visibleFolder(id);
      if (method === "GET") return f ? json({ ...serial(f), access_level: access(id) }) : json({ error: "Folder not found" }, 404);
      if (!f) return json({ error: NO_ACCESS }, 404);
      if (w.readOnly.has(id)) return json({ error: READ_ONLY }, 404);
      if (method === "PUT") {
        if (w.raceDelete) {
          w.folders = w.folders.filter((x) => x.id !== id);
          return json({ error: "Folder not found" }, 404);
        }
        const name = String(body!.name);
        if (w.folders.some((x) => x.id !== id && x.entity_type === f.entity_type && x.name.toLowerCase() === name.toLowerCase())) {
          return json({ error: `A '${f.entity_type}' folder named '${name}' already exists` }, 404);
        }
        f.name = name;
        if (body!.meta !== undefined) f.meta = body!.meta as Record<string, unknown>;
        return json(serial(f));
      }
      if (method === "PATCH") {
        f.meta = { ...f.meta, is_pinned: body!.is_pinned };
        return json(serial(f));
      }
      if (method === "DELETE") {
        w.folders = w.folders.filter((x) => x.id !== id);
        for (const [k, v] of w.member) if (v === id) w.member.delete(k);
        return json(null, 204);
      }
    }
    if ((m = path.match(new RegExp(`^${SOCIAL}/folder_items/prompt_lib/${P}/(\\d+)$`)))) {
      const id = Number(m[1]);
      if (!visibleFolder(id)) return json({ error: NO_ACCESS }, 404);
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 50), 100);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const all = [...w.member.entries()].filter(([, f]) => f === id).map(([k]) => ({ entity_type: k.split(":")[0]!, entity_id: Number(k.split(":")[1]) }));
      return json({ folder_id: id, total: all.length, limit, offset, items: all.slice(offset, offset + limit) });
    }
    if (path === `${SOCIAL}/move_to_folder/prompt_lib/${P}` && method === "PUT") {
      const type = String(body!.entity_type);
      const id = Number(body!.entity_id);
      const target = body!.folder_id as number | null;
      const current = w.member.get(`${type}:${id}`);
      if (current !== undefined && w.readOnly.has(current)) return json({ error: READ_ONLY }, 400);
      if (target === null) {
        w.member.delete(`${type}:${id}`);
        return json({ message: "removed" });
      }
      const f = visibleFolder(target);
      if (!f) return json({ error: NO_ACCESS }, 404);
      if (w.readOnly.has(target)) return json({ error: READ_ONLY }, 400);
      if (f.entity_type !== type) return json({ error: `Folder type mismatch. Folder is for '${f.entity_type}' but entity is '${type}'` }, 400);
      w.member.set(`${type}:${id}`, target);
      return json({ message: "moved" });
    }

    if (path === `${CORE}/applications/prompt_lib/${P}`) {
      const type = url.searchParams.get("agents_type");
      let rows = w.agents.filter((a) => !type || (type === "pipeline" ? a.agent_type === "pipeline" : a.agent_type !== "pipeline"));
      const q = url.searchParams.get("query");
      if (q) rows = rows.filter((a) => a.name.toLowerCase().includes(q.toLowerCase()));
      rows = idsFilter(rows, url);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 10);
      return json({ total: rows.length, rows: rows.slice(offset, offset + limit).map((a) => withFolder(a.agent_type === "pipeline" ? "pipeline" : "agent", { ...a, status: "draft" }, true)) });
    }
    if (path === `${CORE}/skills/prompt_lib/${P}`) {
      let rows = w.skills;
      const q = url.searchParams.get("query");
      if (q) rows = rows.filter((s) => s.name.includes(q));
      rows = idsFilter(rows, url);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 10);
      return json({ total: rows.length, rows: rows.slice(offset, offset + limit).map((s) => withFolder("skill", { ...s, tags: [], has_published_version: false }, true)) });
    }
    if (path === `${CORE}/tools/prompt_lib/${P}`) {
      const mcp = url.searchParams.get("mcp") === "true";
      const rows = idsFilter(
        w.toolkits.filter((t) => Boolean(t.mcp) === mcp),
        url,
      ).map((t) => withFolder(mcp ? "mcp" : "toolkit", { ...t, settings: {}, meta: t.mcp ? { mcp: true } : {} }, false));
      return json({ total: rows.length, rows });
    }
    if (path === `${CFG}/available/${P}`) return json([]);
    if (path === `${CFG}/configurations/${P}`) {
      const own = idsFilter(
        w.credentials.filter((c) => c.project_id === P),
        url,
      ).map((c) => withFolder("configuration", { ...c, section: "credentials", data: {} }, false));
      const res: Record<string, unknown> = { total: own.length, items: own };
      if (url.searchParams.get("include_shared") === "true") {
        res.items = Number(url.searchParams.get("limit")) === 1 ? [] : own;
        const shared = w.credentials.filter((c) => c.project_id !== P).map((c) => ({ ...c, section: "credentials", data: {} }));
        res.shared = { total: shared.length, items: Number(url.searchParams.get("shared_offset")) > 0 ? [] : shared };
      }
      return json(res);
    }
    return json({ error: `test: unexpected ${method} ${path}` }, 500);
  });
  vi.stubGlobal("fetch", fetchMock);
}

function tty(on: boolean) {
  Object.defineProperty(process.stdin, "isTTY", { value: on, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: on, configurable: true });
}

async function fail(p: Promise<unknown>): Promise<{ code: number; message: string }> {
  try {
    await p;
  } catch (err) {
    return { code: exitCodeOf(err), message: (err as Error).message };
  }
  throw new Error("expected the command to fail");
}

const writes = () => calls.filter((c) => c.method !== "GET");
const moves = () => calls.filter((c) => c.path.endsWith(`/move_to_folder/prompt_lib/${P}`));

beforeEach(async () => {
  resetContext();
  dir = await mkdtemp(join(tmpdir(), "elitea-cli-folders-"));
  process.env.ELITEA_CLI_HOME = dir;
  process.env.ELITEA_CLI_NO_KEYCHAIN = "1";
  process.env.ELITEA_CLI_URL = "https://elitea.test";
  process.env.ELITEA_CLI_TOKEN = "tok-0123456789abcdef";
  process.env.ELITEA_CLI_PROJECT = String(P);
  for (const v of ["ELITEA_CLI_OUTPUT", "ELITEA_CLI_ENV", "CI", "NO_COLOR"]) delete process.env[v];
  logs = [];
  errors = [];
  out = "";
  calls = [];
  prompts.answers = [];
  prompts.asked = [];
  w = world();
  serve();
  tty(false);
  vi.spyOn(console, "log").mockImplementation((...a) => void logs.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void errors.push(a.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  tty(false);
  await rm(dir, { recursive: true, force: true });
});

describe("naming a folder (AC-0)", () => {
  it("--type takes the six types; anything else → exit 2 with the list", async () => {
    expect(await fail(listCommand({ type: "prompt" }))).toEqual({ code: EXIT.usage, message: "Unknown type 'prompt'. Use one of: agent, pipeline, skill, toolkit, mcp, credential" });
    expect(calls).toEqual([]);
  });

  it("an id needs no --type; a name does", async () => {
    await showCommand("11", {});
    expect(logs[0]).toBe("Folder:  Release tools (11)");
    expect(await fail(showCommand("Release tools", {}))).toMatchObject({ code: EXIT.usage });
  });

  it("a name is exact in any case; no match → the folders of the type, exit 5", async () => {
    await showCommand("release TOOLS", { type: "skill" });
    expect(logs[0]).toBe("Folder:  Release tools (11)");
    expect(await fail(showCommand("Release", { type: "skill" }))).toEqual({ code: EXIT.notFound, message: "No folder named 'Release'. Folders: Archive, Locked, Release tools" });
  });

  it("an unknown or hidden id → exit 5; an id of another type with --type → exit 6", async () => {
    expect(await fail(showCommand("999", {}))).toEqual({ code: EXIT.notFound, message: "No folder with id 999" });
    expect(await fail(showCommand("14", {}))).toEqual({ code: EXIT.notFound, message: "No folder with id 14" });
    expect(await fail(showCommand("21", { type: "skill" }))).toEqual({ code: EXIT.conflict, message: "Folder 21 is an agent folder, not a skill folder" });
  });

  it("credential is sent as configuration", async () => {
    await listCommand({ type: "credential" });
    expect(calls.find((c) => c.path.endsWith(`/folders/prompt_lib/${P}`))!.query.get("entity_type")).toBe("configuration");
    expect(logs[1]).toMatch(/^41\s+Jira creds\s+1/);
  });
});

describe("list and show (AC-2…AC-4)", () => {
  it("list --type: ID NAME ITEMS PINNED ACCESS, pinned first; hidden folders left out (AC-2, AC-20)", async () => {
    expect(await listCommand({ type: "skill" })).toBe(EXIT.ok);
    expect(logs[0]).toMatch(/^ID\s+NAME\s+ITEMS\s+PINNED\s+ACCESS$/);
    expect(logs.slice(1).map((l) => l.split(/\s{2,}/))).toEqual([
      ["12", "Archive", "1", "yes", "full"],
      ["13", "Locked", "1", "read-only"],
      ["11", "Release tools", "1", "full"],
    ]);
    expect(calls.find((c) => c.path.endsWith(`/folders/prompt_lib/${P}`))!.query.get("include_counts")).toBe("true");
  });

  it("list -s filters on the server; -o json is the platform's objects plus type; none → 'No folders', []", async () => {
    await listCommand({ type: "skill", search: "rel", output: "json" });
    expect(calls.at(-1)!.query.get("query")).toBe("rel");
    expect(JSON.parse(logs.join(""))).toEqual([expect.objectContaining({ id: 11, name: "Release tools", entities_count: 1, access_level: "full", type: "skill", uuid: "u-11" })]);
    logs = [];
    w.folders = [];
    expect(await listCommand({ type: "agent" })).toBe(EXIT.ok);
    expect(errors).toEqual(["No folders"]);
    await listCommand({ type: "agent", output: "json" });
    expect(JSON.parse(logs.join(""))).toEqual([]);
  });

  it("list without --type: all six types with TYPE first (AC-3)", async () => {
    expect(await listCommand({})).toBe(EXIT.ok);
    expect(logs[0]).toMatch(/^TYPE\s+ID\s+NAME/);
    expect(logs.slice(1).map((l) => l.split(/\s+/)[0])).toEqual(["agent", "pipeline", "skill", "skill", "skill", "toolkit", "MCP", "credential"]);
  });

  it("list without --type: a type whose read fails is named on stderr, the rest listed, exit 1 (AC-3)", async () => {
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
      new URL(String(input)).searchParams.get("entity_type") === "mcp" ? Response.json({ error: "boom" }, { status: 400 }) : real(input, init),
    );
    expect(await listCommand({})).toBe(EXIT.general);
    expect(errors).toEqual(["MCP folders: not read (boom)"]);
    expect(logs.length).toBe(8);
  });

  it("show: the folder and its items, names from the type's list (AC-4)", async () => {
    await showCommand("Release tools", { type: "skill" });
    expect(logs).toEqual(["Folder:  Release tools (11)", "Type:    skill", "Pinned:  no", "Access:  full", "Items:   1", "", "ID   NAME", "101  release-notes"]);
    expect(calls.find((c) => c.path.endsWith("/skills/prompt_lib/4"))!.query.get("ids")).toBe("101");
  });

  it("show: 120 items, every page; ids in chunks of 100; an item the list lacks is (not available) (AC-4)", async () => {
    w.folders.push({ id: 60, name: "Big", entity_type: "skill", meta: {} });
    for (let i = 1; i <= 120; i++) {
      w.skills.push({ id: 1000 + i, name: `s${i}` });
      w.member.set(`skill:${1000 + i}`, 60);
    }
    w.skills = w.skills.filter((s) => s.id !== 1120);
    await showCommand("60", { output: "json" });
    const doc = JSON.parse(logs.join(""));
    expect(doc.folder).toMatchObject({ id: 60, name: "Big", type: "skill", entities_count: 120 });
    expect(doc.items).toHaveLength(120);
    expect(doc.items.find((i: { id: number }) => i.id === 1120)).toEqual({ id: 1120, name: null });
    const pages = calls.filter((c) => c.path.includes("/folder_items/"));
    expect(pages.map((c) => c.query.get("offset"))).toEqual(["0", "100"]);
    const reads = calls.filter((c) => c.path.endsWith("/skills/prompt_lib/4"));
    expect(reads.map((c) => c.query.get("ids")!.split(",").length)).toEqual([100, 20]);
    logs = [];
    await showCommand("60", {});
    expect(logs.filter((l) => /^\d+\s/.test(l))).toHaveLength(120);
    expect(logs).toContain("1120  (not available)");
  });

  it("show: an empty folder says so, exit 0", async () => {
    await createCommand("Empty", { type: "pipeline" });
    logs = [];
    await showCommand("Empty", { type: "pipeline" });
    expect(logs.at(-1)).toBe("Items:   0");
    expect(errors).toEqual(["No items in 'Empty'"]);
  });
});

describe("FOLDER column and --in-folder (AC-5…AC-7)", () => {
  it("agents, skills, toolkits, MCPs and credentials list end with FOLDER; empty for items in no folder (AC-5, AC-24)", async () => {
    await agentsListCommand("agent", {});
    expect(logs[0]).toMatch(/^\s*ID\s+NAME\s+TYPE\s+STATUS\s+DESCRIPTION\s+FOLDER$/);
    expect(logs.find((l) => l.includes("Code reviewer"))).toMatch(/Reviews diffs\s+Reviewers$/);
    expect(logs.find((l) => l.includes("Planner"))).toMatch(/draft$/);
    logs = [];
    await listSkillsCommand({});
    expect(logs[0]).toMatch(/DESCRIPTION\s+FOLDER$/);
    expect(logs.find((l) => l.includes("release-notes"))).toMatch(/Writes release notes from a diff\s+Release tools$/);
    logs = [];
    await toolkitsListCommand({});
    expect(logs[0]).toMatch(/^ID\s+NAME\s+TYPE\s+CREDENTIAL\s+FOLDER$/);
    expect(logs.find((l) => l.startsWith("301"))).toMatch(/VCS$/);
    logs = [];
    await credentialsListCommand({});
    expect(logs[0]).toMatch(/^ID\s+TITLE\s+TYPE\s+SCOPE\s+STATUS\s+NAME\s+FOLDER$/);
    expect(logs.find((l) => l.startsWith("401"))).toMatch(/Jira creds$/);
    expect(errors).toEqual([]);
  });

  it("a narrow terminal cuts DESCRIPTION, not FOLDER", async () => {
    w.skills[0]!.description = "x".repeat(200);
    Object.defineProperty(process.stdout, "columns", { value: 80, configurable: true });
    try {
      await listSkillsCommand({});
    } finally {
      Object.defineProperty(process.stdout, "columns", { value: undefined, configurable: true });
    }
    const line = logs.find((l) => l.includes("release-notes"))!;
    expect(line.length).toBeLessThanOrEqual(80);
    expect(line).toMatch(/…\s+Release tools$/);
  });

  it("-o json keeps folder_id and folder_name as the platform sends them (AC-5)", async () => {
    await listSkillsCommand({ output: "json" });
    const rows = JSON.parse(logs.join(""));
    expect(rows.find((r: { id: number }) => r.id === 101)).toMatchObject({ folder_id: 11, folder_name: "Release tools" });
    expect(rows.find((r: { id: number }) => r.id === 102)).toMatchObject({ folder_id: null, folder_name: null });
    expect(calls.some((c) => c.path.includes("/social/"))).toBe(false);
  });

  it("--in-folder <name|id> lists that folder's items; other filters still apply (AC-6)", async () => {
    await listSkillsCommand({ inFolder: "Release tools", output: "json" });
    expect(JSON.parse(logs.join("")).map((r: { id: number }) => r.id)).toEqual([101]);
    logs = [];
    await agentsListCommand("agent", { inFolder: "21", search: "Code", output: "json" });
    expect(JSON.parse(logs.join("")).map((r: { id: number }) => r.id)).toEqual([201]);
    const read = calls.filter((c) => c.path.endsWith("/applications/prompt_lib/4")).at(-1)!;
    expect(read.query.get("ids")).toBe("201");
    expect(read.query.get("query")).toBe("Code");
  });

  it("--in-folder none: items in no folder (AC-6)", async () => {
    await listSkillsCommand({ inFolder: "none", output: "json" });
    expect(JSON.parse(logs.join("")).map((r: { id: number }) => r.id)).toEqual([102, 105]);
    logs = [];
    await toolkitsListCommand({ inFolder: "none", output: "json" });
    expect(JSON.parse(logs.join("")).map((r: { id: number }) => r.id)).toEqual([302]);
  });

  it("--in-folder resolves against the command's own type; agents list without --type takes pipeline folders too", async () => {
    expect(await fail(listSkillsCommand({ inFolder: "Reviewers" }))).toMatchObject({ code: EXIT.notFound, message: "No folder named 'Reviewers'. Folders: Archive, Locked, Release tools" });
    expect(await fail(agentsListCommand("agent", { type: "agent", inFolder: "CI" }))).toMatchObject({ code: EXIT.notFound, message: "No folder named 'CI'. Folders: Reviewers" });
    await agentsListCommand("agent", { inFolder: "CI", output: "json" });
    expect(JSON.parse(logs.join(""))).toEqual([]);
    w.member.set("pipeline:203", 22);
    logs = [];
    await agentsListCommand("agent", { inFolder: "CI", output: "json" });
    expect(JSON.parse(logs.join("")).map((r: { id: number }) => r.id)).toEqual([203]);
    expect(await fail(agentsListCommand("pipeline", { inFolder: "Reviewers" }))).toMatchObject({ code: EXIT.notFound });
    logs = [];
    await toolkitsListCommand({ mcp: true, inFolder: "Servers", output: "json" });
    expect(JSON.parse(logs.join(""))).toEqual([]);
  });

  it("a folder with 120 items lists all 120, ids in chunks of 100 (AC-6)", async () => {
    for (let i = 1; i <= 120; i++) {
      w.agents.push({ id: 5000 + i, name: `a${i}`, agent_type: "openai" });
      w.member.set(`agent:${5000 + i}`, 21);
    }
    await agentsListCommand("agent", { inFolder: "Reviewers", output: "json" });
    expect(JSON.parse(logs.join(""))).toHaveLength(121);
    const reads = calls.filter((c) => c.path.endsWith("/applications/prompt_lib/4"));
    expect(reads.map((c) => c.query.get("ids")!.split(",").length)).toEqual([100, 21]);
  });

  it("folder service down: FOLDER shows ?, stderr says so, exit 0; --in-folder → the same text, exit 1 (AC-7)", async () => {
    w.socialDown = true;
    await listSkillsCommand({});
    expect(logs.find((l) => l.includes("release-notes"))).toMatch(/\?$/);
    expect(errors).toEqual(["Folder names are not available right now"]);
    errors = [];
    logs = [];
    await credentialsListCommand({});
    expect(logs.find((l) => l.startsWith("401"))).toMatch(/\?$/);
    expect(await fail(listSkillsCommand({ inFolder: "Release tools" }))).toEqual({ code: EXIT.general, message: "Folder names are not available right now" });
    expect(await fail(toolkitsListCommand({ inFolder: "none" }))).toEqual({ code: EXIT.general, message: "Folder names are not available right now" });
  });
});

describe("create, rename, pin (AC-8…AC-11)", () => {
  it("create: trimmed, then created; -q the id; -o json the folder (AC-8)", async () => {
    await createCommand("  Release v2  ", { type: "skill" });
    expect(logs).toEqual(["Created skill folder 'Release v2' (50)"]);
    expect(writes()[0]!.body).toEqual({ name: "Release v2", entity_type: "skill" });
    logs = [];
    ctx.quiet = true;
    await createCommand("Quiet", { type: "agent" });
    expect(logs).toEqual(["51"]);
    ctx.quiet = false;
    logs = [];
    await createCommand("Creds", { type: "credential", output: "json" });
    expect(JSON.parse(logs.join(""))).toMatchObject({ id: 52, name: "Creds", entity_type: "configuration", type: "credential" });
  });

  it("create: empty or over 128 characters → exit 2, nothing sent; 128 (Unicode) is fine (AC-9)", async () => {
    expect(await fail(createCommand("   ", { type: "skill" }))).toEqual({ code: EXIT.usage, message: "Folder name is required" });
    expect(await fail(createCommand("x".repeat(129), { type: "skill" }))).toEqual({ code: EXIT.usage, message: "Folder name must be 128 characters or less" });
    expect(await fail(createCommand("x", {}))).toMatchObject({ code: EXIT.usage });
    expect(writes()).toEqual([]);
    await createCommand("🗂".repeat(128), { type: "skill" });
    expect(writes()).toHaveLength(1);
  });

  it("create: a name the type already has (any case) → exit 6, in the CLI's words (AC-9)", async () => {
    expect(await fail(createCommand("release TOOLS", { type: "skill" }))).toEqual({ code: EXIT.conflict, message: "A 'skill' folder named 'release TOOLS' already exists" });
    expect(await fail(createCommand("JIRA creds", { type: "credential" }))).toEqual({ code: EXIT.conflict, message: "A 'credential' folder named 'JIRA creds' already exists" });
    await createCommand("Release tools", { type: "agent" });
    expect(logs).toEqual(["Created agent folder 'Release tools' (50)"]);
  });

  it("rename: only the name is sent; the pin stays (AC-10)", async () => {
    await renameCommand("Archive", "Old", { type: "skill" });
    expect(logs).toEqual(["Renamed folder 'Archive' to 'Old'"]);
    const put = writes()[0]!;
    expect(put).toMatchObject({ method: "PUT", path: `${SOCIAL}/folder/prompt_lib/${P}/12`, body: { name: "Old" } });
    expect(w.folders.find((f) => f.id === 12)!.meta).toEqual({ is_pinned: true });
  });

  it("rename: another folder's name (any case) → exit 6, nothing sent; same name → No changes; case only → renamed (AC-10)", async () => {
    expect(await fail(renameCommand("11", "archive", {}))).toEqual({ code: EXIT.conflict, message: "A 'skill' folder named 'archive' already exists" });
    expect(writes()).toEqual([]);
    await renameCommand("11", "Release tools", {});
    expect(logs).toEqual(["No changes"]);
    expect(writes()).toEqual([]);
    logs = [];
    await renameCommand("11", "release Tools", {});
    expect(logs).toEqual(["Renamed folder 'Release tools' to 'release Tools'"]);
    expect(await fail(renameCommand("11", " ", {}))).toEqual({ code: EXIT.usage, message: "Folder name is required" });
  });

  it("rename refused after the check: the name now taken → exit 6; the folder gone → exit 5 (AC-10a)", async () => {
    // Another user's hidden folder holds the name: the check can't see it, the server answers 404.
    w.folders.push({ id: 15, name: "Hidden name", entity_type: "skill", meta: {} });
    w.hidden.add(15);
    expect(await fail(renameCommand("11", "hidden NAME", {}))).toEqual({ code: EXIT.conflict, message: "A 'skill' folder named 'hidden NAME' already exists" });
    w.raceDelete = true;
    expect(await fail(renameCommand("11", "Gone", {}))).toEqual({ code: EXIT.notFound, message: "No folder with id 11" });
  });

  it("pin / unpin; already in that state → said, nothing sent (AC-11)", async () => {
    await pinCommand("Release tools", true, { type: "skill" });
    expect(logs).toEqual(["Pinned 'Release tools'"]);
    expect(writes()[0]).toMatchObject({ method: "PATCH", body: { is_pinned: true } });
    logs = [];
    calls = [];
    await pinCommand("Release tools", true, { type: "skill" });
    expect(logs).toEqual(["'Release tools' is already pinned"]);
    await pinCommand("21", false, {});
    expect(logs.at(-1)).toBe("'Reviewers' is already unpinned");
    expect(writes()).toEqual([]);
    await pinCommand("12", false, {});
    expect(logs.at(-1)).toBe("Unpinned 'Archive'");
  });
});

describe("move in and out (AC-12…AC-16b)", () => {
  it("moves each item; one already there is said and not sent; one in another folder moves (AC-12)", async () => {
    expect(await moveCommand(["release-notes", "changelog", "old-style"], { to: "Release tools", type: "skill" })).toBe(EXIT.ok);
    expect(logs).toEqual(["'release-notes' is already in 'Release tools'", "Moved skill 'changelog' to 'Release tools'", "Moved skill 'old-style' to 'Release tools'", "Moved 2 of 2"]);
    expect(moves().map((c) => c.body)).toEqual([
      { entity_type: "skill", entity_id: 102, folder_id: 11 },
      { entity_type: "skill", entity_id: 103, folder_id: 11 },
    ]);
    expect(w.member.get("skill:103")).toBe(11);
  });

  it("--type may be left out when --to is an id; an MCP folder takes MCPs", async () => {
    expect(await moveCommand(["Remote"], { to: "32" })).toBe(EXIT.ok);
    expect(logs).toEqual(["Moved MCP 'Remote' to 'Servers'"]);
    expect(moves()[0]!.body).toEqual({ entity_type: "mcp", entity_id: 303, folder_id: 32 });
  });

  it("remove: out of the folder; an item in no folder is said, nothing sent; items are never deleted (AC-13)", async () => {
    expect(await removeCommand(["release-notes", "changelog"], { type: "skill" })).toBe(EXIT.ok);
    expect(logs).toEqual(["Removed skill 'release-notes' from 'Release tools'", "'changelog' is in no folder", "Removed 1 of 1"]);
    expect(moves().map((c) => c.body)).toEqual([{ entity_type: "skill", entity_id: 101, folder_id: null }]);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("several items: goes on after a failure, 'Moved n of m' and a line per failure; exit by the failures (AC-14)", async () => {
    // not found only → 5
    expect(await moveCommand(["changelog", "nope"], { to: "Release tools", type: "skill" })).toBe(EXIT.notFound);
    expect(logs.at(-1)).toBe("Moved 1 of 2");
    expect(errors).toEqual(["Not moved: 'nope': not found"]);
    // read-only only → 4 (the item sits in a read-only folder)
    errors = [];
    expect(await moveCommand(["locked-skill"], { to: "Archive", type: "skill" })).toBe(EXIT.denied);
    expect(errors).toEqual([`error: ${READ_ONLY}`]);
    errors = [];
    logs = [];
    expect(await moveCommand(["locked-skill", "triage", "zzz"], { to: "Archive", type: "skill" })).toBe(EXIT.conflict);
    expect(logs.at(-1)).toBe("Moved 1 of 3");
    expect(errors).toEqual([`Not moved: 'locked-skill': ${READ_ONLY}`, "Not moved: 'zzz': not found"]);
  });

  it("several matches for an item → that item fails with the candidates", async () => {
    w.skills.push({ id: 106, name: "release-notes" });
    expect(await moveCommand(["release-notes", "triage"], { to: "Archive", type: "skill" })).toBe(EXIT.notFound);
    expect(errors).toEqual(["Not moved: 'release-notes': matches several: release-notes (101), release-notes (106)"]);
  });

  it("one item that matches nothing → error with the type, exit 5", async () => {
    expect(await moveCommand(["nope"], { to: "Archive", type: "skill" })).toBe(EXIT.notFound);
    expect(errors).toEqual(["error: Skill 'nope' not found"]);
  });

  it("-o json: one row per item with its status", async () => {
    await moveCommand(["release-notes", "changelog", "nope"], { to: "11", type: "skill", output: "json" });
    expect(JSON.parse(logs.join(""))).toEqual([
      { item: "release-notes", id: 101, name: "release-notes", status: "already" },
      { item: "changelog", id: 102, name: "changelog", status: "moved" },
      { item: "nope", status: "failed", error: "not found" },
    ]);
  });

  it("a folder of another type → exit 6 with both types, nothing sent; a deleted folder → exit 5 (AC-15)", async () => {
    expect(await fail(moveCommand(["Planner"], { to: "11", type: "agent" }))).toEqual({ code: EXIT.conflict, message: "'Release tools' is a skill folder; 'Planner' is an agent" });
    expect(await fail(moveCommand(["changelog"], { to: "999", type: "skill" }))).toEqual({ code: EXIT.notFound, message: "No folder with id 999" });
    expect(moves()).toEqual([]);
  });

  it("a folder deleted between the read and the move → the platform's text, exit 5", async () => {
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (String(input).includes("/move_to_folder/")) w.folders = w.folders.filter((f) => f.id !== 11);
      return real(input, init);
    });
    expect(await moveCommand(["changelog"], { to: "11", type: "skill" })).toBe(EXIT.notFound);
    expect(errors).toEqual([`error: ${NO_ACCESS}`]);
  });

  it("an item of the list's other type → exit 2, nothing sent", async () => {
    expect(await fail(moveCommand(["Release notes"], { to: "Reviewers", type: "agent" }))).toEqual({ code: EXIT.usage, message: "'Release notes' is a pipeline; use --type pipeline" });
    expect(await fail(moveCommand(["Remote"], { to: "VCS", type: "toolkit" }))).toEqual({ code: EXIT.usage, message: "'Remote' is an MCP; use --type mcp" });
    expect(moves()).toEqual([]);
  });

  it("<group> move --to-folder / --no-folder (AC-16, AC-16a)", async () => {
    expect(await groupMoveCommand("agent", ["Planner"], { toFolder: "Reviewers" })).toBe(EXIT.ok);
    expect(logs).toEqual(["Moved agent 'Planner' to 'Reviewers'"]);
    logs = [];
    expect(await groupMoveCommand("credential", ["jira_el"], { folder: false })).toBe(EXIT.ok);
    expect(logs).toEqual(["Removed credential 'jira_el' from 'Jira creds'"]);
    expect(moves().at(-1)!.body).toEqual({ entity_type: "configuration", entity_id: 401, folder_id: null });
    expect(await fail(groupMoveCommand("skill", ["triage"], {}))).toEqual({ code: EXIT.usage, message: "Give --to-folder or --no-folder" });
    expect(await fail(groupMoveCommand("skill", ["triage"], { toFolder: "Archive", folder: false }))).toEqual({ code: EXIT.usage, message: "Give --to-folder or --no-folder" });
    expect(await fail(groupMoveCommand("pipeline", ["Planner"], { toFolder: "CI" }))).toEqual({ code: EXIT.usage, message: "'Planner' is an agent; use agents move" });
    expect(await fail(groupMoveCommand("agent", ["Planner"], { toFolder: "11" }))).toEqual({ code: EXIT.conflict, message: "'Release tools' is a skill folder; 'Planner' is an agent" });
  });

  it("toolkits move: --mcp for MCPs; an MCP without --mcp → exit 2 (AC-16b)", async () => {
    expect(await fail(groupMoveCommand("toolkit", ["Remote"], { toFolder: "VCS" }))).toEqual({ code: EXIT.usage, message: "'Remote' is an MCP; add --mcp" });
    // The MCP folder's name without --mcp: the item is checked first (seen on dev).
    expect(await fail(groupMoveCommand("toolkit", ["Remote"], { toFolder: "Servers" }))).toEqual({ code: EXIT.usage, message: "'Remote' is an MCP; add --mcp" });
    expect(await groupMoveCommand("toolkit", ["Remote"], { toFolder: "Servers", mcp: true })).toBe(EXIT.ok);
    expect(logs).toEqual(["Moved MCP 'Remote' to 'Servers'"]);
    expect(await fail(groupMoveCommand("toolkit", ["Repo"], { toFolder: "Servers", mcp: true }))).toEqual({ code: EXIT.usage, message: "'Repo' is a toolkit; leave out --mcp" });
  });

  it("a shared credential is not this project's: not found", async () => {
    expect(await groupMoveCommand("credential", ["shared_gpt"], { toFolder: "Jira creds" })).toBe(EXIT.notFound);
    expect(moves()).toEqual([]);
  });

  it("remove with the folder service down → exit 1, nothing sent (the rows can't tell)", async () => {
    w.socialDown = true;
    expect(await fail(removeCommand(["release-notes"], { type: "skill" }))).toEqual({ code: EXIT.general, message: "Folder names are not available right now" });
    expect(moves()).toEqual([]);
  });
});

describe("delete (AC-17, AC-18)", () => {
  it("asks with the item count and the list; no → nothing sent", async () => {
    tty(true);
    prompts.answers = [false];
    await deleteCommand("Release tools", { type: "skill" });
    expect(prompts.asked).toEqual(["Delete folder 'Release tools'? Its 1 item(s) are not deleted; they go back to the Skills list."]);
    expect(writes()).toEqual([]);
    prompts.answers = [true];
    await deleteCommand("41", {});
    expect(prompts.asked.at(-1)).toBe("Delete folder 'Jira creds'? Its 1 item(s) are not deleted; they go back to the Credentials list.");
    expect(logs).toEqual(["Deleted folder 'Jira creds'; its items stay in the Credentials list"]);
  });

  it("no terminal without --yes → exit 2; -q does not skip the question; --yes deletes", async () => {
    ctx.quiet = true;
    expect(await fail(deleteCommand("Release tools", { type: "skill" }))).toMatchObject({ code: EXIT.usage });
    expect(writes()).toEqual([]);
    await deleteCommand("Release tools", { type: "skill", yes: true });
    expect(logs).toEqual(["11"]);
  });

  it("afterwards the id is gone (exit 5) and its items are in no folder (AC-18)", async () => {
    await deleteCommand("11", { yes: true });
    expect(await fail(showCommand("11", {}))).toEqual({ code: EXIT.notFound, message: "No folder with id 11" });
    logs = [];
    await listSkillsCommand({ inFolder: "none", output: "json" });
    expect(JSON.parse(logs.join("")).map((r: { id: number }) => r.id)).toContain(101);
  });
});

describe("roles and folder rules (AC-19, AC-20)", () => {
  it("a viewer lists and shows; every write is refused with the platform's 403, exit 4", async () => {
    w.viewer = true;
    expect(await listCommand({ type: "skill" })).toBe(EXIT.ok);
    await showCommand("11", {});
    expect((await fail(createCommand("New", { type: "skill" }))).code).toBe(EXIT.denied);
    expect((await fail(renameCommand("11", "New", {}))).code).toBe(EXIT.denied);
    expect((await fail(pinCommand("11", true, {}))).code).toBe(EXIT.denied);
    expect((await fail(deleteCommand("11", { yes: true }))).code).toBe(EXIT.denied);
    errors = [];
    expect(await moveCommand(["changelog"], { to: "11", type: "skill" })).toBe(EXIT.denied);
    expect(errors[0]).toMatch(/^error: Forbidden: Access denied\nThe token may lack permissions, or your role in project 4 does not allow this$/);
    errors = [];
    expect(await moveCommand(["changelog", "triage"], { to: "11", type: "skill" })).toBe(EXIT.denied);
    expect(errors).toEqual(["Not moved: 'changelog': Access denied", "Not moved: 'triage': Access denied"]);
    expect(await removeCommand(["release-notes"], { type: "skill" })).toBe(EXIT.denied);
  });

  it("a read-only folder: ACCESS read-only; rename, pin, delete, move into it → the text, exit 4, nothing sent", async () => {
    await showCommand("Locked", { type: "skill" });
    expect(logs).toContain("Access:  read-only");
    // Started one at a time: a command that fails before its `await` would be an unhandled rejection.
    const refused = [
      () => renameCommand("13", "New", {}),
      () => pinCommand("13", true, {}),
      () => deleteCommand("13", { yes: true }),
      () => moveCommand(["triage"], { to: "13", type: "skill" }),
    ];
    for (const run of refused) expect(await fail(run())).toEqual({ code: EXIT.denied, message: READ_ONLY });
    expect(writes()).toEqual([]);
  });

  it("moving out of a read-only folder → the platform's text, exit 4", async () => {
    expect(await removeCommand(["locked-skill"], { type: "skill" })).toBe(EXIT.denied);
    expect(errors).toEqual([`error: ${READ_ONLY}`]);
  });

  it("a no-access folder is not listed; naming it → not found (exit 5)", async () => {
    await listCommand({ type: "skill" });
    expect(logs.some((l) => l.includes("Secret"))).toBe(false);
    expect(await fail(showCommand("Secret", { type: "skill" }))).toMatchObject({ code: EXIT.notFound, message: expect.stringMatching(/^No folder named 'Secret'/) });
    expect(await fail(showCommand("14", {}))).toEqual({ code: EXIT.notFound, message: "No folder with id 14" });
  });
});

describe("agents, compatibility (AC-21, AC-22)", () => {
  it("folders list|show run without asking; every write asks; prefixes never cover a read", () => {
    for (const c of ["folders list", "folders show"]) {
      expect(READ_COMMANDS).toContain(c);
      expect(readOnlyCommand(c)).toBe(true);
      expect(ELITEA_PERMISSIONS.allow).toContain(`Bash(elitea-cli ${c}:*)`);
    }
    const writes = ["create", "rename", "pin", "unpin", "move", "remove", "delete"].map((v) => `folders ${v}`);
    for (const c of [...writes, ...["agents", "pipelines", "skills", "toolkits", "credentials"].map((r) => `${r} move`)]) {
      expect(ASK_COMMANDS).toContain(c);
      expect(readOnlyCommand(c)).toBe(false);
      expect(operationFor(c)).toBe("build");
    }
    for (const read of READ_COMMANDS) for (const ask of ASK_COMMANDS) expect(read === ask || read.startsWith(`${ask} `)).toBe(false);
  });

  it("the shared skill text has a Folders section: not disk folders, items never deleted, pins shared", () => {
    for (const agent of ["claude", "codex", "copilot"] as const) {
      const text = skillBody(agent);
      const section = text.slice(text.indexOf("## Folders"), text.indexOf("## Using the answer"));
      expect(section).toContain("**not** folders on disk");
      expect(section).toContain("**never deletes items**");
      expect(section).toContain("pinning puts the folder on top for everyone");
    }
  });

  it("the Copilot skill description names folders and stays within Copilot's 1024 characters", () => {
    const description = COPILOT_SKILL_FRONTMATTER.split("description: >-\n")[1]!.split("\n---")[0]!.split("\n").map((l) => l.trim()).join(" ");
    expect(description).toContain("EliteA folders");
    expect(description.length).toBeLessThanOrEqual(1024);
  });
});
