import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prompts = vi.hoisted(() => ({ answers: [] as Array<boolean | string>, asked: [] as string[] }));
vi.mock("@inquirer/prompts", async (orig) => {
  const ask = async ({ message }: { message: string }) => {
    prompts.asked.push(message);
    const next = prompts.answers.shift();
    if (next === undefined) throw new Error(`unexpected prompt: ${message}`);
    return next;
  };
  return { ...(await orig<typeof import("@inquirer/prompts")>()), confirm: ask, input: ask };
});

import {
  POLL_MS,
  checkCommand,
  createCommand,
  deleteCommand,
  editCommand,
  getCommand,
  listCommand,
  runCommand,
  searchCommand,
  statusCommand,
  stopCommand,
  updateCommand,
} from "../src/commands/indexes.js";
import { resetContext } from "../src/context.js";
import { EXIT, exitCodeOf } from "../src/errors.js";
import { ASK_COMMANDS, READ_COMMANDS, skillBody } from "../src/integrations/eliteaContext.js";
import { ELITEA_PERMISSIONS } from "../src/integrations/claudePlugin.js";
import { readOnlyCommand } from "../src/codexGate.js";
import type { IndexRow } from "../src/indexesCore.js";

const CORE = "/api/v2/elitea_core";
const P = 4;
const TK = 115;

let dir: string;
let logs: string[];
let errors: string[];
let out: string;
let calls: Array<{ method: string; path: string; query: URLSearchParams; body?: Record<string, unknown> }>;

const INDEX_ARGS = {
  index_data: { properties: { index_name: {}, clean_index: {}, progress_step: {}, chunking_config: {}, space_key: {} }, required: ["index_name"] },
  search_index: { properties: { query: {}, index_name: {}, filter: {}, cut_off: {}, search_top: {}, output_fields: {} } },
  check_for_changes: { properties: { index_name: {} } },
};

const TYPES = {
  confluence: {
    title: "confluence",
    metadata: { label: "Confluence" },
    properties: {
      selected_tools: {
        type: "array",
        items: { enum: ["index_data", "search_index", "stepback_search_index", "stepback_summary_index", "remove_index", "list_indexes", "check_for_changes"], type: "string" },
        args_schemas: INDEX_ARGS,
      },
    },
  },
  github: {
    title: "github",
    properties: { selected_tools: { type: "array", items: { enum: ["index_data", "search_index", "read_file"], type: "string" }, args_schemas: INDEX_ARGS } },
  },
  slack: { title: "slack", properties: { selected_tools: { type: "array", items: { enum: ["send_message"], type: "string" } } } },
};

const PG = { pgvector_configuration: { elitea_title: "pg", private: false }, embedding_model: "text-embedding-3-small" };

interface World {
  toolkits: Array<{ id: number; type: string; name: string; settings: Record<string, unknown> }>;
  rows: IndexRow[];
  /** Rows returned by successive index_meta reads while --wait polls; the last one repeats. */
  polls: IndexRow[][];
  scheduled: string[];
  taskStatus: string | "unknown";
  /** test_toolkit_tool answers by tool name. */
  tool: Record<string, { status?: number; body: unknown }>;
  start: { status?: number; body: unknown };
  saveConfig: { status?: number; body: unknown };
  cancel: { status?: number; body: unknown };
  readFail: Record<number, { status: number; body: unknown }>;
}

let w: World;

const meta = (name: string, m: Record<string, unknown> = {}) => ({ collection: name, type: "index_meta", ...m });

function world(): World {
  return {
    toolkits: [
      { id: TK, type: "confluence", name: "Confluence EL", settings: { ...PG, selected_tools: ["index_data", "search_index", "stepback_search_index", "stepback_summary_index", "check_for_changes"] } },
      { id: 116, type: "github", name: "Repo", settings: { selected_tools: ["index_data"] } },
      { id: 117, type: "slack", name: "Slack", settings: {} },
      { id: 118, type: "github", name: "Broken repo", settings: { ...PG } },
    ],
    rows: [
      {
        id: "row-docs",
        metadata: meta("docs", {
          state: "completed",
          indexed: 412,
          total: 412,
          skipped: 0,
          indexed_chunks: 1830,
          updated_on: 1765400000,
          task_id: "t-old",
          initiator: "user",
          index_configuration: { index_name: "docs", space_key: "EL", progress_step: 10, clean_index: false, chunking_config: null },
          history: [meta("docs", { state: "completed", indexed: 400, total: 400, updated_on: 1765000000 }), meta("docs", { state: "completed", indexed: 412, total: 412, updated_on: 1765400000, initiator: "schedule" })],
        }),
        stale: false,
        reclaimable: false,
        last_successful_run: { updated_on: 1765400000, indexed: 412 },
      },
      { id: "row-live", metadata: meta("live", { state: "in_progress", indexed: 5, task_id: "t-live", index_configuration: { space_key: "EL" } }), stale: false },
      { id: "row-stuck", metadata: meta("stuck", { state: "in_progress", indexed: 1, task_id: null }), stale: true },
      { id: "row-old", metadata: meta("old", { state: "failed", error: "boom" }) },
    ],
    polls: [],
    scheduled: ["docs"],
    taskStatus: "running",
    tool: {},
    start: { body: { task_id: "t-new" } },
    saveConfig: { body: { ok: true } },
    cancel: { body: { ok: true, cancelled: true } },
    readFail: {},
  };
}

function serve() {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const path = decodeURIComponent(url.pathname);
    calls.push({ method, path, query: url.searchParams, body });
    const json = (data: unknown, status = 200) => Response.json(data, { status });
    let m: RegExpMatchArray | null;

    if (path === "/api/v2/auth/user/") return json({ id: 7, name: "Ada", email: "ada@a.test", personal_project_id: 99 });
    if (path === `${CORE}/toolkits/prompt_lib/${P}`) return json(TYPES);
    if (path === `${CORE}/tools/prompt_lib/${P}`) {
      const rows = url.searchParams.get("mcp") === "true" ? [] : w.toolkits.map(({ settings: _s, ...t }) => ({ ...t, settings: {} }));
      return json({ total: rows.length, rows });
    }
    if ((m = path.match(new RegExp(`^${CORE}/tool/prompt_lib/${P}/(\\d+)$`)))) {
      const t = w.toolkits.find((x) => x.id === Number(m![1]));
      return t ? json({ ...t, toolkit_name: t.name.toLowerCase() }) : json({ error: `No such tool with id ${m[1]}` }, 400);
    }
    if ((m = path.match(new RegExp(`^${CORE}/index_meta/prompt_lib/${P}/(\\d+)$`))) && method === "GET") {
      const id = Number(m[1]);
      if (w.readFail[id]) return json(w.readFail[id]!.body, w.readFail[id]!.status);
      if (url.searchParams.get("summary") === "true") {
        return json(w.rows.map((r) => ({ name: r.metadata.collection, state: r.metadata.state, updated_on: r.metadata.updated_on ?? null, scheduled: w.scheduled.includes(String(r.metadata.collection)), schedulable: true })));
      }
      if (id !== TK) return json([]);
      if (w.polls.length) w.rows = w.polls.length > 1 ? w.polls.shift()! : w.polls[0]!;
      return json(w.rows);
    }
    if ((m = path.match(new RegExp(`^${CORE}/index_meta/prompt_lib/${P}/${TK}/(.+)$`))) && method === "DELETE") {
      w.rows = w.rows.filter((r) => r.id !== m![1]);
      return json({ ok: true });
    }
    if (path === `${CORE}/test_toolkit_tool/prompt_lib/${P}` && method === "POST") {
      if (url.searchParams.get("await_response") === "false") return json(w.start.body, w.start.status ?? 200);
      const answer = w.tool[String(body!.tool_name)] ?? { body: { result: { success: true, result: "No documents found matching the query." } } };
      return json(answer.body, answer.status ?? 200);
    }
    if ((m = path.match(new RegExp(`^${CORE}/application_task/prompt_lib/${P}/(.+)$`)))) {
      return w.taskStatus === "unknown" ? json({ ok: false, error: "Unknown task" }, 400) : json({ status: w.taskStatus });
    }
    if ((m = path.match(new RegExp(`^${CORE}/index_config/prompt_lib/${P}/${TK}/(.+)$`))) && method === "PUT") {
      return json(w.saveConfig.body, w.saveConfig.status ?? 200);
    }
    if ((m = path.match(new RegExp(`^${CORE}/index_cancel/prompt_lib/${P}/${TK}/([^/]+)/(.+)$`))) && method === "DELETE") {
      return json(w.cancel.body, w.cancel.status ?? 200);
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

async function file(name: string, text: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, text);
  return path;
}

const writes = () => calls.filter((c) => c.method !== "GET");
const starts = () => calls.filter((c) => c.path.endsWith(`/test_toolkit_tool/prompt_lib/${P}`) && c.query.get("await_response") === "false");
const toolCalls = () => calls.filter((c) => c.path.endsWith(`/test_toolkit_tool/prompt_lib/${P}`));

beforeEach(async () => {
  resetContext();
  dir = await mkdtemp(join(tmpdir(), "elitea-cli-indexes-"));
  process.env.ELITEA_CLI_HOME = dir;
  process.env.ELITEA_CLI_NO_KEYCHAIN = "1";
  process.env.ELITEA_CLI_URL = "https://elitea.test";
  process.env.ELITEA_CLI_TOKEN = "tok-0123456789abcdef";
  process.env.ELITEA_CLI_PROJECT = String(P);
  for (const v of ["ELITEA_CLI_OUTPUT", "ELITEA_CLI_ENV", "ELITEA_CLI_TIMEOUT", "CI", "NO_COLOR"]) delete process.env[v];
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
  vi.useRealTimers();
  tty(false);
  await rm(dir, { recursive: true, force: true });
});

describe("list, status, get (AC-1…AC-4)", () => {
  it("list <toolkit>: NAME STATE INDEXED UPDATED SCHEDULED, stale marked (AC-1)", async () => {
    expect(await listCommand("Confluence EL", {})).toBe(EXIT.ok);
    expect(logs[0]).toMatch(/^NAME\s+STATE\s+INDEXED\s+UPDATED\s+SCHEDULED$/);
    expect(logs.find((l) => l.startsWith("docs"))).toMatch(/^docs\s+completed\s+412\/412\s+\d{4}-\d\d-\d\d \d\d:\d\d\s+yes$/);
    expect(logs.find((l) => l.startsWith("stuck"))).toMatch(/in_progress \(stale\)\s+1\/\?/);
    expect(logs.find((l) => l.startsWith("old"))).toMatch(/no$/);
  });

  it("list: none → the sentence, exit 0; [] in JSON", async () => {
    w.rows = [];
    expect(await listCommand("115", {})).toBe(EXIT.ok);
    expect(errors).toContain("No indexes in Confluence EL");
    await listCommand("115", { output: "json" });
    expect(JSON.parse(logs.at(-1)!)).toEqual([]);
  });

  it("list without a toolkit: every toolkit that indexes, TOOLKIT first; a failed read is named, exit 1 (AC-2)", async () => {
    w.readFail[116] = { status: 400, body: { ok: false, error: "PGVector configuration is missing for toolkit repo" } };
    w.readFail[118] = { status: 400, body: { ok: false, error: "This toolkit's credentials can't be used — check its configuration" } };
    expect(await listCommand(undefined, {})).toBe(EXIT.general);
    expect(logs[0]).toMatch(/^TOOLKIT\s+NAME\s+STATE/);
    expect(logs.filter((l) => l.startsWith("Confluence EL"))).toHaveLength(4);
    expect(errors).toEqual(["Broken repo: indexes not read (This toolkit's credentials can't be used — check its configuration)"]);
    // Slack's type has no index tools: never asked.
    expect(calls.some((c) => c.path.endsWith("/index_meta/prompt_lib/4/117"))).toBe(false);
  });

  it("a toolkit that cannot index → exit 6, nothing read", async () => {
    expect(await fail(listCommand("Repo", {}))).toEqual({ code: EXIT.conflict, message: "Repo has no indexing: set pgvector_configuration and embedding_model first (elitea-cli toolkits update)" });
    expect(await fail(statusCommand("Slack", "x", {}))).toEqual({ code: EXIT.conflict, message: "Slack has no indexing: its type has no index tools" });
    expect(calls.some((c) => c.path.includes("/index_meta/"))).toBe(false);
  });

  it("status: the block; unknown index → exit 5 with the names (AC-3)", async () => {
    expect(await statusCommand("Confluence EL", "docs", {})).toBe(EXIT.ok);
    expect(logs.slice(0, 4)).toEqual(["Index:    docs (Confluence EL)", "State:    completed", "Items:    412 indexed, 0 skipped, 412 total", "Chunks:   1830"]);
    expect(await fail(statusCommand("Confluence EL", "doc", {}))).toEqual({ code: EXIT.notFound, message: "No index 'doc' in Confluence EL. Indexes: docs, live, stuck, old" });
  });

  it("status: every state exits 0; --check exits by state (AC-3, AC-3a, AC-3b)", async () => {
    expect(await statusCommand("Confluence EL", "old", {})).toBe(EXIT.ok);
    expect(await statusCommand("Confluence EL", "docs", { check: true })).toBe(EXIT.ok);
    expect(await statusCommand("Confluence EL", "live", { check: true })).toBe(EXIT.timeout);
    expect(await statusCommand("Confluence EL", "old", { check: true })).toBe(EXIT.general);
    logs = [];
    expect(await statusCommand("Confluence EL", "stuck", { check: true })).toBe(EXIT.general);
    expect(logs[1]).toBe('State:    in_progress (stale: no progress for 5 minutes or more; stop it with elitea-cli indexes stop "Confluence EL" stuck)');
  });

  it("get: settings, last successful run, scheduled, history newest first (AC-4)", async () => {
    await getCommand("Confluence EL", "docs", {});
    const text = logs.join("\n");
    expect(text).toContain("Scheduled: yes");
    expect(text).toMatch(/Last successful run: \d{4}-\d\d-\d\d \d\d:\d\d \(412 items\)/);
    expect(text).toContain("Started by: user");
    expect(text).toContain("  space_key: EL");
    expect(text).toContain("History (2 of 2, newest first):");
    expect(logs.findIndex((l) => l.includes("412/412  by schedule"))).toBeLessThan(logs.findIndex((l) => l.includes("400/400")));
  });

  it("get -o yaml: the platform row plus cli and scheduled; --history cuts the history", async () => {
    await getCommand("Confluence EL", "docs", { output: "yaml", history: "1" });
    const doc = parse(out) as Record<string, any>;
    expect(doc.id).toBe("row-docs");
    expect(doc.cli).toEqual({ toolkit: { id: TK, name: "Confluence EL" }, index: "docs" });
    expect(doc.scheduled).toBe(true);
    expect(doc.metadata.history).toHaveLength(1);
    expect(doc.metadata.index_configuration.space_key).toBe("EL");
    expect(await fail(getCommand("Confluence EL", "docs", { history: "0" }))).toMatchObject({ code: EXIT.usage });
  });
});

describe("create and run (AC-5…AC-11)", () => {
  it("create: settings from a file and --set, sent async; 'Started indexing' (AC-5)", async () => {
    const f = await file("index.yaml", "space_key: EL\nprogress_step: 20\nchunking_config:\n  max_tokens: 512\n");
    expect(await createCommand("Confluence EL", "kb", { file: f, set: ["progress_step=30"] })).toBe(EXIT.ok);
    const [start] = starts();
    expect(start!.body).toMatchObject({ tool_name: "index_data", toolkit_config: { toolkit_id: TK, type: "confluence" }, tool_params: { space_key: "EL", progress_step: 30, chunking_config: { max_tokens: 512 }, index_name: "kb" } });
    expect(start!.body!.tool_params).not.toHaveProperty("clean_index");
    expect(logs).toEqual(["Started indexing 'kb' in Confluence EL"]);
  });

  it("create -q prints the task id; -o json {task_id, toolkit, index}", async () => {
    await createCommand("Confluence EL", "kb", { set: ["space_key=EL"], output: "json" });
    expect(JSON.parse(logs.at(-1)!)).toEqual({ task_id: "t-new", toolkit: { id: TK, name: "Confluence EL" }, index: "kb" });
  });

  it("create refusals, nothing sent (AC-6)", async () => {
    expect(await fail(createCommand("Confluence EL", "docs", {}))).toEqual({ code: EXIT.conflict, message: 'Index \'docs\' already exists; use elitea-cli indexes run "Confluence EL" docs' });
    expect(await fail(createCommand("Confluence EL", "x".repeat(33), {}))).toEqual({ code: EXIT.usage, message: "Index names are 1–32 characters" });
    expect(await fail(createCommand("Confluence EL", "kb", { set: ["space_ky=EL"] }))).toEqual({
      code: EXIT.usage,
      message: "Unknown setting 'space_ky' for Confluence EL. Use one of: progress_step, chunking_config, space_key",
    });
    const f = await file("other.yaml", "index_name: other\nspace_key: EL\n");
    expect(await fail(createCommand("Confluence EL", "kb", { file: f }))).toEqual({ code: EXIT.usage, message: "The settings file is for index 'other'; the command names 'kb'" });
    expect(starts()).toHaveLength(0);
  });

  it("create: index_data not selected on the toolkit → exit 6, nothing sent (open question 3)", async () => {
    w.toolkits[0]!.settings.selected_tools = ["search_index"];
    expect(await fail(createCommand("Confluence EL", "kb", {}))).toMatchObject({ code: EXIT.conflict, message: expect.stringContaining("does not have the index_data tool selected") });
    expect(starts()).toHaveLength(0);
  });

  it("a run already going → the platform's text and how to stop it (AC-10)", async () => {
    w.start = { status: 400, body: { error: "An indexing run is already in progress for index 'live'" } };
    expect(await fail(runCommand("Confluence EL", "live", {}))).toEqual({
      code: EXIT.conflict,
      message: 'An indexing run is already in progress for index \'live\'\nStop it with elitea-cli indexes stop "Confluence EL" live',
    });
  });

  it("a viewer or an editor without folder access gets the platform's 403 (AC-22, AC-23)", async () => {
    w.start = { status: 403, body: { code: "INDEX_READ_ONLY", message: "You have read-only access to this index" } };
    const r = await fail(runCommand("Confluence EL", "docs", {}));
    expect(r.code).toBe(EXIT.denied);
    expect(r.message).toContain("You have read-only access to this index");
  });

  it("run: the saved settings with clean_index false; 'Started re-indexing' (AC-7)", async () => {
    expect(await runCommand("Confluence EL", "docs", {})).toBe(EXIT.ok);
    expect(starts()[0]!.body!.tool_params).toEqual({ space_key: "EL", progress_step: 10, clean_index: false, index_name: "docs" });
    expect(logs).toEqual(["Started re-indexing 'docs'"]);
  });

  it("run --clean asks; no terminal and no --yes → exit 2, nothing sent (AC-7, AC-7c)", async () => {
    expect(await fail(runCommand("Confluence EL", "docs", { clean: true }))).toMatchObject({ code: EXIT.usage });
    expect(starts()).toHaveLength(0);
    tty(true);
    prompts.answers = [false];
    expect(await runCommand("Confluence EL", "docs", { clean: true })).toBe(EXIT.ok);
    expect(prompts.asked).toEqual(["Re-index every item of 'docs' from the source?"]);
    expect(starts()).toHaveLength(0);
    prompts.answers = [true];
    await runCommand("Confluence EL", "docs", { clean: true });
    expect(starts()[0]!.body!.tool_params).toMatchObject({ clean_index: true });
    expect(errors.join("\n")).toContain("EliteA saved clean_index: true with this run");
  });

  it("run without saved settings → exit 6 unless -f/--set gives them (AC-7a)", async () => {
    w.rows[0]!.metadata.index_configuration = null;
    expect(await fail(runCommand("Confluence EL", "docs", {}))).toEqual({
      code: EXIT.conflict,
      message: '\'docs\' has no saved settings; run it with -f or save them with elitea-cli indexes update "Confluence EL" docs -f',
    });
    expect(starts()).toHaveLength(0);
    await runCommand("Confluence EL", "docs", { set: ["space_key=DOC"] });
    expect(starts()[0]!.body!.tool_params).toEqual({ space_key: "DOC", clean_index: false, index_name: "docs" });
    expect(errors).toContain("EliteA keeps these settings as the index's saved settings");
  });

  it("run: a saved key the type no longer has → exit 6; --set key=null drops it (AC-7b)", async () => {
    (w.rows[0]!.metadata.index_configuration as Record<string, unknown>).old_key = 1;
    expect(await fail(runCommand("Confluence EL", "docs", {}))).toEqual({
      code: EXIT.conflict,
      message: 'Saved setting \'old_key\' is not known to Confluence EL; fix it with elitea-cli indexes edit "Confluence EL" docs',
    });
    expect(starts()).toHaveLength(0);
  });

  it("run: unknown index → exit 5; renaming through the file → exit 2", async () => {
    expect((await fail(runCommand("Confluence EL", "nope", {}))).code).toBe(EXIT.notFound);
    const f = await file("i.yaml", "index_name: other\n");
    expect(await fail(runCommand("Confluence EL", "docs", { file: f }))).toEqual({ code: EXIT.usage, message: "An index cannot be renamed" });
  });

  it("--timeout outside 1–240 → exit 2, nothing sent (AC-9)", async () => {
    expect((await fail(runCommand("Confluence EL", "docs", { wait: true, timeout: "0" }))).code).toBe(EXIT.usage);
    expect((await fail(createCommand("Confluence EL", "kb", { wait: true, timeout: "241" }))).code).toBe(EXIT.usage);
    expect(starts()).toHaveLength(0);
  });
});

describe("--wait (AC-8…AC-11)", () => {
  const docs = (m: Record<string, unknown>, extra: Partial<IndexRow> = {}): IndexRow[] => [{ id: "row-docs", metadata: meta("docs", { index_configuration: { space_key: "EL" }, ...m }), ...extra }];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  });

  async function settle<T>(p: Promise<T>, rounds = 30): Promise<T> {
    for (let i = 0; i < rounds; i++) await vi.advanceTimersByTimeAsync(POLL_MS);
    return p;
  }

  it("waits for this run: an earlier run's final state never ends it; progress every 10 s; completed → 0 (AC-8)", async () => {
    w.polls = [
      docs({ state: "completed", task_id: "t-old", indexed: 412, total: 412 }),
      docs({ state: "in_progress", task_id: "t-new", indexed: 10 }),
      docs({ state: "in_progress", task_id: "t-new", indexed: 50, total: 100 }),
      docs({ state: "completed", task_id: "t-new", indexed: 100, total: 100, indexed_chunks: 300 }),
    ];
    const code = await settle(runCommand("Confluence EL", "docs", { wait: true }));
    expect(code).toBe(EXIT.ok);
    expect(errors[0]).toBe("Started re-indexing 'docs'");
    expect(errors).toContain("docs: 10 items");
    expect(errors).toContain("docs: 50/100 items");
    expect(logs).toContain("State:    completed");
    expect(logs).toContain("Items:    100 indexed, 0 skipped, 100 total");
  });

  it("partly indexed → 0 with a note; failed → 1 (AC-8, AC-29)", async () => {
    w.polls = [docs({ state: "partly_indexed", task_id: "t-new", indexed: 9, total: 10 })];
    expect(await settle(runCommand("Confluence EL", "docs", { wait: true }))).toBe(EXIT.ok);
    expect(errors).toContain('Some items were not indexed; see elitea-cli indexes get "Confluence EL" docs');
    w.polls = [docs({ state: "failed", task_id: "t-new", error: "401 Bad credentials" })];
    logs = [];
    expect(await settle(runCommand("Confluence EL", "docs", { wait: true }))).toBe(EXIT.general);
    expect(logs).toContain("Error:    401 Bad credentials");
  });

  it("the task ended but the row still runs, or turns stale → stopped without finishing, exit 1 (AC-8a)", async () => {
    w.polls = [docs({ state: "in_progress", task_id: "t-new" })];
    w.taskStatus = "unknown";
    expect(await settle(runCommand("Confluence EL", "docs", { wait: true }))).toBe(EXIT.general);
    expect(errors).toContain('The indexing run stopped without finishing; see elitea-cli indexes status "Confluence EL" docs');
    errors = [];
    w.taskStatus = "running";
    w.polls = [docs({ state: "in_progress", task_id: "t-new" }, { stale: true })];
    expect(await settle(runCommand("Confluence EL", "docs", { wait: true }))).toBe(EXIT.general);
    expect(errors).toContain('The indexing run stopped without finishing; see elitea-cli indexes status "Confluence EL" docs');
  });

  it("another run took the index over (two starts at once) → exit 1 (AC-6a)", async () => {
    // Both starts passed the dispatch guard; the other one's row won and this task ended.
    w.polls = [docs({ state: "in_progress", task_id: "t-other" })];
    w.taskStatus = "stopped";
    expect(await settle(runCommand("Confluence EL", "docs", { wait: true }))).toBe(EXIT.general);
    expect(errors).toContain('Another run of \'docs\' took over the index; see elitea-cli indexes status "Confluence EL" docs');
  });

  it("over --timeout → exit 8 and the run is not stopped (AC-9)", async () => {
    w.polls = [docs({ state: "in_progress", task_id: "t-new", indexed: 1 })];
    expect(await settle(runCommand("Confluence EL", "docs", { wait: true, timeout: "1" }), 30)).toBe(EXIT.timeout);
    expect(errors).toContain('Indexing goes on in EliteA; see elitea-cli indexes status "Confluence EL" docs');
    expect(calls.some((c) => c.path.includes("/index_cancel/"))).toBe(false);
  });

  it("Ctrl-C stops waiting only: exit 130 (AC-11)", async () => {
    w.polls = [docs({ state: "in_progress", task_id: "t-new" })];
    const p = runCommand("Confluence EL", "docs", { wait: true });
    // Ctrl-C once the wait is polling (its first progress line is out).
    for (let i = 0; i < 100 && !errors.some((e) => e.startsWith("docs:")); i++) await vi.advanceTimersByTimeAsync(10);
    process.emit("SIGINT");
    expect(await settle(p, 2)).toBe(EXIT.interrupted);
    expect(errors.at(-1)).toContain("Stopped waiting; indexing goes on in EliteA");
    expect(calls.some((c) => c.path.includes("/index_cancel/"))).toBe(false);
  });

  it("run --clean --wait sets clean_index back to false when the run ends", async () => {
    w.polls = [
      docs({ state: "completed", task_id: "t-old", index_configuration: { space_key: "EL", clean_index: false, index_name: "docs" } }),
      docs({ state: "completed", task_id: "t-new", index_configuration: { space_key: "EL", clean_index: true, index_name: "docs" } }),
    ];
    expect(await settle(runCommand("Confluence EL", "docs", { wait: true, clean: true, yes: true }))).toBe(EXIT.ok);
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.path).toBe(`${CORE}/index_config/prompt_lib/${P}/${TK}/docs`);
    expect(put.body).toEqual({ configuration: { space_key: "EL", clean_index: false, index_name: "docs" } });
    expect(errors).toContain("Saved settings: clean_index set back to false");
  });
});

describe("update and edit (AC-12…AC-14)", () => {
  it("the get -o yaml file unchanged → No changes, nothing sent (nulls never count)", async () => {
    await getCommand("Confluence EL", "docs", { output: "yaml" });
    const f = await file("docs.yaml", out);
    await updateCommand("Confluence EL", "docs", { file: f });
    expect(logs.at(-1)).toBe("No changes");
    expect(writes()).toHaveLength(0);
  });

  it("a change is merged and saved; null removes a key; key order ignored (AC-12)", async () => {
    const f = await file("s.yaml", "progress_step: 20\nspace_key: EL\nclean_index: null\n");
    await updateCommand("Confluence EL", "docs", { file: f });
    expect(writes()[0]).toMatchObject({ method: "PUT", path: `${CORE}/index_config/prompt_lib/${P}/${TK}/docs`, body: { configuration: { space_key: "EL", progress_step: 20, index_name: "docs" } } });
    expect(logs.at(-1)).toBe("Saved settings of 'docs'; the next run uses them");
  });

  it("--dry-run prints a unified diff and sends nothing", async () => {
    const f = await file("s.yaml", "progress_step: 25\n");
    await updateCommand("Confluence EL", "docs", { file: f, dryRun: true });
    expect(out).toContain("-progress_step: 10");
    expect(out).toContain("+progress_step: 25");
    expect(writes()).toHaveLength(0);
  });

  it("refusals: rename → 2, unknown key → 2, running → the platform's text 6, deleted → 5 (AC-13)", async () => {
    expect(await fail(updateCommand("Confluence EL", "docs", { file: await file("a.yaml", "index_name: x\n") }))).toEqual({ code: EXIT.usage, message: "An index cannot be renamed" });
    expect((await fail(updateCommand("Confluence EL", "docs", { file: await file("b.yaml", "nope: 1\n") }))).code).toBe(EXIT.usage);
    w.saveConfig = { status: 409, body: { ok: false, error: "Cannot save configuration for index 'docs' while indexing is in progress" } };
    const f = await file("c.yaml", "progress_step: 30\n");
    expect(await fail(updateCommand("Confluence EL", "docs", { file: f }))).toEqual({ code: EXIT.conflict, message: "Cannot save configuration for index 'docs' while indexing is in progress" });
    w.saveConfig = { status: 404, body: { ok: false, error: "Index 'docs' not found" } };
    expect(await fail(updateCommand("Confluence EL", "docs", { file: f }))).toEqual({ code: EXIT.notFound, message: "Index 'docs' not found" });
  });

  it("edit needs a terminal; in one, the edited YAML is saved and a deleted key removed (AC-14)", async () => {
    expect(await fail(editCommand("Confluence EL", "docs", {}))).toMatchObject({ code: EXIT.usage, message: expect.stringContaining("edit needs a terminal") });
    tty(true);
    let seen = "";
    await editCommand("Confluence EL", "docs", {}, async (path) => {
      seen = await readFile(path, "utf8");
      await writeFile(path, "space_key: NEW\nclean_index: false\n");
      return 0;
    });
    expect(seen).toContain("progress_step: 10");
    expect(seen).not.toContain("index_name");
    expect(writes()[0]!.body).toEqual({ configuration: { space_key: "NEW", clean_index: false, index_name: "docs" } });
  });
});

describe("stop and delete (AC-15…AC-17)", () => {
  it("stop: not running → nothing sent; running → asks, sends its task id (AC-15)", async () => {
    await stopCommand("Confluence EL", "docs", {});
    expect(logs).toEqual(["'docs' is not running"]);
    expect(writes()).toHaveLength(0);
    expect((await fail(stopCommand("Confluence EL", "live", {}))).code).toBe(EXIT.usage);
    tty(true);
    prompts.answers = [true];
    await stopCommand("Confluence EL", "live", {});
    expect(prompts.asked).toEqual(["Stop indexing 'live'? Items indexed in this run are removed; earlier data stays."]);
    expect(writes()[0]!.path).toBe(`${CORE}/index_cancel/prompt_lib/${P}/${TK}/live/t-live`);
    expect(logs.at(-1)).toBe("Stopped 'live'");
  });

  it("stop: a stale run without a task id sends null; already gone → had already stopped; lock timeout → 6", async () => {
    w.cancel = { body: { ok: true, cancelled: false, reason: "not_found" } };
    await stopCommand("Confluence EL", "stuck", { yes: true });
    expect(writes()[0]!.path).toBe(`${CORE}/index_cancel/prompt_lib/${P}/${TK}/stuck/null`);
    expect(logs.at(-1)).toBe("'stuck' had already stopped");
    w.cancel = { status: 409, body: { ok: false, error: "Index 'live' metadata is locked by another operation, please retry shortly" } };
    expect(await fail(stopCommand("Confluence EL", "live", { yes: true }))).toEqual({ code: EXIT.conflict, message: "Index 'live' metadata is locked by another operation, please retry shortly" });
  });

  it("delete: asks, deletes by the row id (AC-16)", async () => {
    tty(true);
    prompts.answers = [true];
    await deleteCommand("Confluence EL", "docs", {});
    expect(prompts.asked).toEqual(["Delete index 'docs' of Confluence EL with all its data? Its schedule is deleted too."]);
    expect(writes()[0]).toMatchObject({ method: "DELETE", path: `${CORE}/index_meta/prompt_lib/${P}/${TK}/row-docs` });
    expect(logs.at(-1)).toBe("Deleted 'docs'");
  });

  it("delete without a terminal and without --yes → exit 2, nothing sent (AC-7c)", async () => {
    expect((await fail(deleteCommand("Confluence EL", "docs", {}))).code).toBe(EXIT.usage);
    expect(writes()).toHaveLength(0);
  });

  it("delete a running index: stops it first; a failed stop deletes nothing (AC-17)", async () => {
    tty(true);
    prompts.answers = [true];
    await deleteCommand("Confluence EL", "live", {});
    expect(prompts.asked).toEqual(["'live' is running. Stop it and delete?"]);
    expect(writes().map((c) => c.path)).toEqual([`${CORE}/index_cancel/prompt_lib/${P}/${TK}/live/t-live`, `${CORE}/index_meta/prompt_lib/${P}/${TK}/row-live`]);
    calls = [];
    w.cancel = { status: 409, body: { ok: false, error: "Index 'stuck' metadata is locked by another operation, please retry shortly" } };
    expect(await fail(deleteCommand("Confluence EL", "stuck", { yes: true }))).toEqual({
      code: EXIT.conflict,
      message: "Could not stop 'stuck'; nothing was deleted\nIndex 'stuck' metadata is locked by another operation, please retry shortly",
    });
    expect(writes().filter((c) => c.method === "DELETE" && c.path.includes("/index_meta/"))).toHaveLength(0);
  });
});

describe("search and check (AC-18…AC-21)", () => {
  const hits = [
    { page_content: "How we release\nevery week", metadata: { source: "Release process", id: "1" }, score: 0.91 },
    { page_content: "Hotfixes", metadata: { id: "2" }, score: 0.5 },
  ];

  it("search: SCORE SOURCE TEXT; the sync tool call with the user's limits (AC-18)", async () => {
    w.tool.search_index = { body: { result: { success: true, result: `Found 2 documents matching the query\n${JSON.stringify(hits, null, 4)}` } } };
    expect(await searchCommand("Confluence EL", "docs", "release process", { top: "5", cutOff: "0.3", filter: '{"space": "EL"}', fullText: true, fields: "page_content,metadata.source" })).toBe(EXIT.ok);
    const call = toolCalls()[0]!;
    expect(call.query.get("await_response")).toBe("true");
    expect(call.body).toMatchObject({ tool_name: "search_index", tool_params: { query: "release process", index_name: "docs", search_top: 5, cut_off: 0.3, filter: { space: "EL" }, full_text_search: { enabled: true }, output_fields: ["page_content", "metadata.source"] } });
    expect(logs[0]).toMatch(/^SCORE\s+SOURCE\s+TEXT$/);
    expect(logs[1]).toMatch(/^0\.910\s+Release process\s+How we release every week$/);
    expect(logs[2]).toMatch(/^0\.500\s+2\s+Hotfixes$/);
  });

  it("search: no index searches every index; -o json the full list; no hits; unreadable answer", async () => {
    w.tool.search_index = { body: { result: { success: true, result: `Found 2 documents matching the query\n${JSON.stringify(hits)}` } } };
    await searchCommand("Confluence EL", "release", undefined, { output: "json" });
    expect(toolCalls()[0]!.body!.tool_params).toEqual({ query: "release", index_name: "" });
    expect(JSON.parse(logs.at(-1)!)).toEqual(hits);
    w.tool.search_index = { body: { result: { success: true, result: "No documents found matching the query." } } };
    await searchCommand("Confluence EL", "docs", "zzz", {});
    expect(logs.at(-1)).toBe("No documents found");
    w.tool.search_index = { body: { result: { success: true, result: "Something odd" } } };
    expect(await searchCommand("Confluence EL", "docs", "zzz", {})).toBe(EXIT.ok);
    expect(out).toBe("Something odd\n");
    expect(errors).toContain("Could not read the results as a list");
  });

  it("--stepback and --summary pick their tools; --summary prints only the answer (AC-19, AC-19a)", async () => {
    w.tool.stepback_search_index = { body: { result: { success: true, result: `Found 1 documents matching the query\n${JSON.stringify(hits.slice(0, 1))}` } } };
    await searchCommand("Confluence EL", "docs", "q", { stepback: true });
    expect(toolCalls()[0]!.body!.tool_name).toBe("stepback_search_index");
    w.tool.stepback_summary_index = { body: { result: { success: true, result: "We release weekly." } } };
    await searchCommand("Confluence EL", "docs", "q", { summary: true });
    expect(out).toBe("We release weekly.\n");
  });

  it("usage errors send nothing (AC-19b, AC-20)", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ stepback: true, summary: true }, "--stepback and --summary cannot be used together"],
      [{ fields: "a", stepback: true }, "--fields works only with the plain search (not --stepback or --summary)"],
      [{ filter: "not json" }, "--filter must be a JSON object"],
      [{ filter: "[1]" }, "--filter must be a JSON object"],
      [{ cutOff: "1.5" }, '--cut-off must be from 0 to 1, got "1.5"'],
      [{ top: "0" }, '--top must be a whole number of 1 or more, got "0"'],
    ];
    for (const [opts, message] of cases) expect(await fail(searchCommand("Confluence EL", "docs", "q", opts))).toEqual({ code: EXIT.usage, message });
    expect(calls).toHaveLength(0);
  });

  it("search: unknown index → 5; a viewer's 403 → 4 (AC-22); the tool's error → 6", async () => {
    expect((await fail(searchCommand("Confluence EL", "nope", "q", {}))).code).toBe(EXIT.notFound);
    w.tool.search_index = { status: 403, body: { error: "Forbidden" } };
    expect((await fail(searchCommand("Confluence EL", "docs", "q", {}))).code).toBe(EXIT.denied);
    w.tool.search_index = { body: { result: { success: false, error: "PGVector connection refused" } } };
    expect(await fail(searchCommand("Confluence EL", "docs", "q", {}))).toEqual({ code: EXIT.conflict, message: "PGVector connection refused" });
  });

  it("check: the report as lines (AC-21)", async () => {
    w.tool.check_for_changes = { body: { result: { success: true, result: { status: "needs_clean_reindex", counts: { added: 1, changed: 2, removed: 3, unchanged: 4 } } } } };
    expect(await checkCommand("Confluence EL", "docs", {})).toBe(EXIT.ok);
    expect(toolCalls()[0]!.body).toMatchObject({ tool_name: "check_for_changes", tool_params: { index_name: "docs" } });
    expect(logs).toEqual(['Items changed or removed: run elitea-cli indexes run "Confluence EL" docs --clean', "Items: 1 added, 2 changed, 3 removed, 4 unchanged"]);
  });

  it("check: a type without the check, or the platform's refusal → exit 6", async () => {
    w.toolkits[0]!.type = "github";
    expect(await fail(checkCommand("Confluence EL", "docs", {}))).toEqual({ code: EXIT.conflict, message: "This toolkit cannot check an index for changes." });
    w.toolkits[0]!.type = "confluence";
    w.tool.check_for_changes = { body: { result: { success: false, error: "Index 'docs' is being indexed now. Run check_for_changes when the run ends." } } };
    expect((await fail(checkCommand("Confluence EL", "docs", {}))).message).toContain("is being indexed now");
  });
});

describe("agents (AC-24, AC-25)", () => {
  it("reads run without asking; changes ask; the prefixes never overlap", () => {
    for (const c of ["list", "status", "get", "search", "check"]) {
      expect(READ_COMMANDS).toContain(`indexes ${c}`);
      expect(readOnlyCommand(`indexes ${c}`)).toBe(true);
      expect(ELITEA_PERMISSIONS.allow).toContain(`Bash(elitea-cli indexes ${c}:*)`);
    }
    for (const c of ["create", "run", "update", "edit", "stop", "delete"]) {
      expect(ASK_COMMANDS).toContain(`indexes ${c}`);
      expect(readOnlyCommand(`indexes ${c}`)).toBe(false);
      expect(ELITEA_PERMISSIONS.ask).toContain(`Bash(elitea-cli indexes ${c}:*)`);
    }
    for (const a of ASK_COMMANDS.filter((c) => c.startsWith("indexes "))) {
      expect(READ_COMMANDS.filter((r) => r === a || r.startsWith(`${a} `))).toEqual([]);
    }
  });

  it("the skill text: run without --clean unless asked, wait, search before answering", () => {
    for (const agent of ["claude", "codex"] as const) {
      const text = skillBody(agent);
      expect(text).toContain("## Indexes");
      expect(text).toContain("elitea-cli indexes run <toolkit> <index> --wait");
      expect(text).toContain("**Search before you answer from an index**");
      expect(text).toMatch(/Use\s+`--clean`/);
    }
  });
});
