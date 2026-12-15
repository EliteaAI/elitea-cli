import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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
  createCommand,
  decideCommand,
  deleteCommand,
  editCommand,
  getCommand,
  historyCommand,
  listCommand,
  pauseCommand,
  resumeCommand,
  rotateSecretCommand,
  runCommand,
  testCommand,
  testRunCommand,
  updateCommand,
} from "../src/commands/schedules.js";
import { ctx, operationFor, resetContext } from "../src/context.js";
import { EXIT, exitCodeOf } from "../src/errors.js";
import { READ_COMMANDS, ASK_COMMANDS, skillBody } from "../src/integrations/eliteaContext.js";
import { ELITEA_PERMISSIONS } from "../src/integrations/claudePlugin.js";
import { readOnlyCommand } from "../src/codexGate.js";
import { classifyCopilotCommand as classifyCommand } from "../src/copilotGate.js";
import { expiresDate, updatePlan, zonedTime, type ScheduleRow } from "../src/schedulesCore.js";

const BASE = "/api/v2/elitea_core";
const SCHED = `${BASE}/schedules/prompt_lib/4`;
const P = 4;
const ME = 7;

let dir: string;
let logs: string[];
let errors: string[];
let out: string;
let calls: Array<{ method: string; path: string; query: URLSearchParams; body?: Record<string, unknown> }>;

type Row = ScheduleRow & { uuid?: string; created_by: number };

const SENSITIVE = [{ code: "sensitive_action", message: "creates pull requests", toolkit: "github", tool: "create_pull_request" }];

function world() {
  const row = (r: Partial<Row> & Pick<Row, "id" | "name">): Row => ({
    description: null,
    entity_type: "agent",
    application_id: 12,
    toolkit_id: null,
    index_name: null,
    entity_name: "Code reviewer",
    version_id: 34,
    version_name: "base",
    run_mode: null,
    prompt: "Review the open PRs",
    variables: [
      { name: "repo", value: "elitea-cli" },
      { name: "limit", value: "20" },
    ],
    cron: "0 2 * * *",
    timezone: "Europe/Berlin",
    expires_at: null,
    enabled: true,
    disabled_reason: null,
    created_by: ME,
    owner: { id: ME, name: "Ada" },
    next_run: "2026-12-16T01:00:00+00:00",
    last_run: null,
    last_run_status: null,
    approval_rule: "pause_and_ask",
    trigger_kind: "cron",
    webhook_type: null,
    gitlab_auth_method: null,
    webhook_url: null,
    allowed_actions: ["run", "edit", "pause", "delete"],
    ...r,
  });
  return {
    rows: [
      row({ id: 42, name: "nightly-report" }),
      row({ id: 43, name: "weekly-index", entity_type: "toolkit_index", application_id: null, toolkit_id: 5, index_name: "docs", entity_name: "confluence", version_id: null, version_name: null, prompt: null, variables: [], cron: "0 3 * * 0" }),
      row({ id: 44, name: "paused-one", enabled: false, next_run: null }),
      row({
        id: 50,
        name: "pr-review",
        trigger_kind: "webhook",
        webhook_type: "github",
        cron: null,
        timezone: null,
        next_run: null,
        uuid: "u-50",
        webhook_url: "/api/v2/elitea_core/hooks/prompt_lib/4/u-50",
        last_delivery_at: "2026-12-15T09:30:00+00:00",
        last_delivery_outcome: "accepted",
        running_runs: 1,
        run_cap: 5,
      }),
      row({
        id: 51,
        name: "gl-hook",
        trigger_kind: "webhook",
        webhook_type: "gitlab",
        gitlab_auth_method: "signing_token",
        cron: null,
        timezone: null,
        next_run: null,
        uuid: "u-51",
        webhook_url: "/api/v2/elitea_core/hooks/prompt_lib/4/u-51",
      }),
    ] as Row[],
    nextId: 100,
    runs: new Map<number, Array<Record<string, unknown>>>([
      [
        42,
        Array.from({ length: 130 }, (_, i) => ({
          id: 1000 - i,
          trigger: i % 2 ? "cron" : "manual",
          status: i === 0 ? "waiting_for_approval" : "success",
          reason: null,
          conversation_id: i === 0 ? 777 : null,
          requested_by: i % 2 ? null : ME,
          started_at: "2026-12-15T01:00:00+00:00",
          finished_at: "2026-12-15T01:02:05+00:00",
          duration_ms: 125000,
          version_id: 34,
          version_label: "base",
          tokens: 1200,
          cost_usd: 0.031,
        })),
      ],
    ]),
    /** The next run status reads: the run detail answers these in turn, then the last one. */
    runStatuses: ["running", "success"] as string[],
    /** The fingerprint the risk review answers; undefined = no sensitive tools. */
    sensitive: undefined as undefined | string,
    rwaAllowed: true,
    connectionsBad: false,
    activeRun: undefined as undefined | number,
    rotationUntil: undefined as undefined | string,
    concurrentEdit: undefined as undefined | ((r: Row) => void),
    deleteOnRead: false,
    noApi: false,
    viewer: false,
    admin: false,
  };
}

let w: ReturnType<typeof world>;

const visible = (r: Row) => w.admin || r.created_by === ME;
const shown = (r: Row) => {
  const { uuid: _u, ...rest } = r;
  return rest;
};

function refuse(code: string, error: string, status = 409, extra: Record<string, unknown> = {}) {
  return Response.json({ code, error, ...extra }, { status });
}

/** The risk review of a save, as utils/schedule_item_handlers.py _review_save runs it. */
function review(body: Record<string, unknown>, name: string, rule: string): Response | undefined {
  if (!w.sensitive) return undefined;
  const ack = body.risk_ack as { fingerprint: string; confirmed_name: string } | undefined;
  const extra = { blocking: [], sensitive: SENSITIVE, notices: [], fingerprint: w.sensitive };
  if (!ack) return refuse("risk_confirmation_required", "Review the sensitive tools, then save again with `risk_ack` and this fingerprint", 409, extra);
  if (ack.fingerprint !== w.sensitive) return refuse("risk_changed", "The sensitive tools changed since you reviewed them; review them again and confirm", 409, extra);
  if (rule === "run_without_asking" && ack.confirmed_name.trim() !== name.trim()) {
    return refuse("risk_name_mismatch", 'Type the schedule name exactly to confirm "Run without asking"', 400, { ...extra, field: "risk_ack" });
  }
  return undefined;
}

function serve() {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const path = url.pathname;
    calls.push({ method, path, query: url.searchParams, body });
    const json = (data: unknown, status = 200) => Response.json(data, { status });
    let m: RegExpMatchArray | null;

    if (path === "/api/v2/auth/user/") return json({ id: ME, name: "Ada", email: "ada@a.test", personal_project_id: 99 });
    if (path === `${BASE}/applications/prompt_lib/${P}`) {
      return json({
        total: 2,
        rows: [
          { id: 12, name: "Code reviewer", agent_type: "openai" },
          { id: 13, name: "Release flow", agent_type: "pipeline" },
        ],
      });
    }
    if ((m = path.match(new RegExp(`^${BASE}/application/prompt_lib/${P}/(\\d+)$`)))) {
      const id = Number(m[1]);
      return json({ id, name: id === 12 ? "Code reviewer" : "Release flow", versions: [{ id: id * 10 - 86, name: "base" }, { id: 35, name: "v2" }], version_details: { id: id * 10 - 86 } });
    }
    if (path === `${BASE}/tools/prompt_lib/${P}`) return json({ total: 1, rows: url.searchParams.get("mcp") ? [] : [{ id: 5, type: "confluence", name: "confluence", settings: {} }] });
    if (!path.startsWith(SCHED)) return json({ error: `test: unexpected ${method} ${path}` }, 500);
    if (w.noApi) return new Response("<html>404 Not Found</html>", { status: 404 });
    if (w.viewer) return refuse("forbidden", "You do not have permission to manage schedules", 403);
    const tail = path.slice(SCHED.length);

    if (tail === "" && method === "GET") {
      const kind = url.searchParams.get("trigger_kind") ?? "cron";
      let rows = w.rows.filter((r) => (r.trigger_kind ?? "cron") === kind && visible(r));
      const enabled = url.searchParams.get("enabled");
      if (enabled !== null) rows = rows.filter((r) => String(r.enabled) === enabled);
      const search = url.searchParams.get("search");
      if (search) rows = rows.filter((r) => r.name.includes(search));
      const type = url.searchParams.get("webhook_type");
      if (type) rows = rows.filter((r) => r.webhook_type === type);
      const entity = url.searchParams.get("entity_id");
      if (entity) rows = rows.filter((r) => String(r.application_id) === entity);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 20);
      const page = rows.slice(offset, offset + limit).map((r) => ({ ...shown(r), allowed_actions: w.admin ? [...(r.allowed_actions ?? []), "change_owner"] : r.allowed_actions }));
      return json({ total: rows.length, rows: page, run_without_asking_allowed: w.rwaAllowed });
    }
    if (tail === "" && method === "POST") {
      if (body!.approval_rule === "run_without_asking" && !w.rwaAllowed) return refuse("approval_rule_not_allowed", 'This project does not allow "Run without asking"', 400, { field: "approval_rule" });
      if (body!.trigger_kind === "cron" && String(body!.cron).split(" ").length !== 5) return refuse("invalid_input", "Enter a cron with 5 parts: minute hour day month weekday", 400, { field: "cron" });
      const refused = review(body!, String(body!.name), String(body!.approval_rule ?? "pause_and_ask"));
      if (refused) return refused;
      if (body!.trigger_kind === "webhook" && w.connectionsBad) {
        return refuse("connections_not_ready", "Every toolkit must run without a person signed in; sign in on the rows that are not OK", 409, {
          rows: [
            { toolkit: "jira", status: "sign_in_required" },
            { toolkit: "github", status: "ok" },
          ],
        });
      }
      const id = w.nextId++;
      const webhook = body!.trigger_kind === "webhook";
      const created: Row = {
        ...w.rows[0]!,
        ...(body as Partial<Row>),
        id,
        created_by: ME,
        uuid: `u-${id}`,
        webhook_url: webhook ? `/api/v2/elitea_core/hooks/prompt_lib/4/u-${id}` : null,
        cron: webhook ? null : (body!.cron as string),
        timezone: webhook ? null : (body!.timezone as string),
        next_run: webhook ? null : "2026-12-16T01:00:00+00:00",
      } as Row;
      delete (created as Record<string, unknown>).risk_ack;
      w.rows.push(created);
      const signing = created.gitlab_auth_method === "signing_token";
      return json({ ...shown(created), ...(webhook && !signing ? { secret: "whsec-test-secret-0123456789" } : {}) }, 201);
    }
    if ((m = tail.match(/^\/(\d+)(\/.*)?$/))) {
      const id = Number(m[1]);
      const rest = m[2] ?? "";
      const row = w.rows.find((r) => r.id === id && visible(r));
      if (!row) return refuse("not_found", "The requested item could not be found", 404);
      if (rest === "" && method === "GET") {
        if (w.deleteOnRead) {
          w.rows = w.rows.filter((r) => r !== row);
          w.deleteOnRead = false;
        }
        const res = json(shown(row));
        if (w.concurrentEdit) {
          const edit = w.concurrentEdit;
          w.concurrentEdit = undefined;
          edit(row);
        }
        return res;
      }
      if (rest === "" && method === "PUT") {
        if ("enabled" in body!) return refuse("invalid_input", "enabled cannot be changed by an edit; use the pause or resume action of the schedule", 400, { field: "enabled" });
        const name = String(body!.name ?? row.name);
        const refused = review(body!, name, String(body!.approval_rule ?? row.approval_rule));
        if (refused) return refused;
        const { risk_ack: _a, ...fields } = body!;
        Object.assign(row, fields);
        return json(shown(row));
      }
      if (rest === "" && method === "DELETE") {
        w.rows = w.rows.filter((r) => r !== row);
        return new Response(null, { status: 204 });
      }
      if (rest === "/pause") {
        row.enabled = false;
        row.next_run = null;
        return json(shown(row));
      }
      if (rest === "/resume") {
        if (row.trigger_kind === "webhook" && w.connectionsBad) {
          return refuse("connections_not_ready", "Every toolkit must run without a person signed in; sign in on the rows that are not OK", 409, { rows: [{ toolkit: "jira", status: "sign_in_required" }] });
        }
        row.enabled = true;
        row.disabled_reason = null;
        row.next_run = row.trigger_kind === "webhook" ? null : "2026-12-16T01:00:00+00:00";
        return json(shown(row));
      }
      if (rest === "/run") {
        if (w.activeRun) return refuse("run_active", row.trigger_kind === "webhook" ? "A sample run of this webhook is active" : "A run of this schedule is active", 409, { active_run_id: w.activeRun });
        w.runStatuses = [...w.runStatuses];
        return json({ run_id: 1913, application_id: row.application_id }, 202);
      }
      if (rest === "/runs") {
        let rows = w.runs.get(id) ?? [];
        if (url.searchParams.get("status")) rows = rows.filter((r) => r.status === url.searchParams.get("status"));
        if (url.searchParams.get("trigger")) rows = rows.filter((r) => r.trigger === url.searchParams.get("trigger"));
        const offset = Number(url.searchParams.get("offset"));
        const limit = Math.min(Number(url.searchParams.get("limit")), 100);
        return json({ total: rows.length, rows: rows.slice(offset, offset + limit) });
      }
      if ((m = rest.match(/^\/runs\/(\d+)$/))) {
        const status = w.runStatuses.length > 1 ? w.runStatuses.shift()! : w.runStatuses[0]!;
        const runId = Number(m[1]);
        const stored = (w.runs.get(id) ?? []).find((r) => r.id === runId);
        return json({
          id: runId,
          trigger: "manual",
          status: stored?.status ?? status,
          reason: status === "failed" ? "The agent failed" : null,
          conversation_id: stored?.conversation_id ?? 555,
          requested_by: ME,
          started_at: "2026-12-15T10:00:00+00:00",
          finished_at: status === "running" ? null : "2026-12-15T10:01:00+00:00",
          duration_ms: 60000,
          version_label: "base",
          principal_label: "Ada",
          approval_rule: "pause_and_ask",
          approval_expires_at: "2026-12-16T10:00:00+00:00",
          summary: { duration_ms: 60000, tokens: 900, cost_usd: 0.02 },
          events: [{ at: "2026-12-15T10:00:00+00:00", kind: "start", text: "Run started", level: "info" }],
        });
      }
      if ((m = rest.match(/^\/runs\/(\d+)\/decision$/))) {
        const runId = Number(m[1]);
        const stored = (w.runs.get(id) ?? []).find((r) => r.id === runId);
        if (stored?.conversation_id) return refuse("run_has_chat", "Decide this run in its chat", 409);
        if (stored && stored.status !== "waiting_for_approval") return refuse("run_not_waiting", "This schedule run is not waiting for approval", 409);
        return json({ run_id: runId, status: body!.action === "approve" ? "running" : "failed" });
      }
      if (rest === "/secret") {
        if (row.trigger_kind !== "webhook") return refuse("not_a_webhook", "Only a webhook has a secret", 400);
        if (body!.mode === "rotate" && w.rotationUntil) {
          return refuse("rotation_in_progress", "The previous secret still works until the time shown; use regenerate to replace it now", 409, { previous_secret_until: w.rotationUntil });
        }
        const signing = row.gitlab_auth_method === "signing_token";
        if (body!.mode === "rotate") row.previous_secret_until = "2026-12-16T11:00:00+00:00";
        else row.previous_secret_until = null;
        return json({ ...shown(row), ...(signing ? {} : { secret: "whsec-new-secret-abcdef012345" }) });
      }
    }
    if (tail === "/test_run" && method === "POST") {
      if (body!.trigger_kind === "webhook") return refuse("invalid_input", "A Test Run is for schedules; a webhook is tried with a sample delivery", 400, { field: "trigger_kind" });
      return json({ run_id: 914, application_id: body!.application_id }, 202);
    }
    if (tail === "/test_run" && method === "GET") return json({ total: 1, rows: [{ id: 914, trigger: "test", status: "success", started_at: "2026-12-15T10:00:00+00:00" }] });
    if ((m = tail.match(/^\/test_run\/(\d+)$/))) {
      const status = w.runStatuses.length > 1 ? w.runStatuses.shift()! : w.runStatuses[0]!;
      return json({ id: Number(m[1]), trigger: "test", status, conversation_id: 556, events: [] });
    }
    if ((m = tail.match(/^\/test_run\/(\d+)\/decision$/))) return json({ run_id: Number(m[1]), status: "running" });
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

beforeEach(async () => {
  resetContext();
  dir = await mkdtemp(join(tmpdir(), "elitea-cli-schedules-"));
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

describe("list and get (AC-1…AC-6b)", () => {
  it("schedules list: cron and index rows, all pages, no webhooks (AC-1)", async () => {
    await listCommand("schedule", {});
    expect(logs[0]).toMatch(/^ID\s+NAME\s+TARGET\s+CRON\s+TIMEZONE\s+NEXT RUN\s+LAST RUN\s+STATE$/);
    expect(logs.find((l) => l.startsWith("42"))).toMatch(/nightly-report\s+agent:Code reviewer\/base\s+0 2 \* \* \*\s+Europe\/Berlin\s+2026-12-16 02:00\s+on/);
    expect(logs.find((l) => l.startsWith("43"))).toContain("index:confluence/docs");
    expect(logs.find((l) => l.startsWith("44"))).toMatch(/paused$/);
    expect(logs.join("\n")).not.toContain("pr-review");
    expect(calls[calls.length - 1]!.query.get("trigger_kind")).toBe("cron");
    expect(calls[calls.length - 1]!.query.get("limit")).toBe("100");
  });

  it("no schedules → stderr, exit 0; [] in JSON (AC-1)", async () => {
    w.rows = [];
    await listCommand("schedule", {});
    expect(errors).toEqual(["No schedules found"]);
    await listCommand("schedule", { output: "json" });
    expect(JSON.parse(logs.join("\n"))).toEqual([]);
  });

  it("filters go to the server; an unknown status exits 2 (AC-2)", async () => {
    await listCommand("schedule", { agent: "code rev", paused: true, search: "pa", lastStatus: "failed" });
    const q = calls[calls.length - 1]!.query;
    expect([q.get("entity_type"), q.get("entity_id"), q.get("enabled"), q.get("search"), q.get("status")]).toEqual(["agent", "12", "false", "pa", "failed"]);
    const err = await fail(listCommand("schedule", { lastStatus: "bogus" }));
    expect(err).toEqual({ code: EXIT.usage, message: "Unknown status 'bogus'. Use one of: running, success, failed, skipped, blocked, waiting_for_approval" });
  });

  it("webhooks list: type, full URL, last delivery, running/cap (AC-3)", async () => {
    await listCommand("webhook", { type: "github" });
    expect(logs[0]).toMatch(/^ID\s+NAME\s+TARGET\s+TYPE\s+LAST DELIVERY\s+RUNNING\s+STATE\s+URL$/);
    expect(logs[1]).toMatch(/pr-review.+github\s+2026-12-15 09:30 accepted\s+1\/5\s+on\s+https:\/\/elitea\.test\/api\/v2\//);
    expect(calls[calls.length - 1]!.query.get("webhook_type")).toBe("github");
    w.rows = [];
    await listCommand("webhook", {});
    expect(errors).toContain("No webhooks found");
  });

  it("an admin sees an OWNER column (AC-6b); an editor does not (AC-6a)", async () => {
    await listCommand("schedule", {});
    expect(logs[0]).not.toContain("OWNER");
    logs = [];
    w.admin = true;
    w.rows.push({ ...w.rows[0]!, id: 60, name: "bobs", created_by: 9, owner: { id: 9, name: "Bob" } });
    await listCommand("schedule", {});
    expect(logs[0]).toMatch(/^ID\s+NAME\s+OWNER\s+TARGET/);
    expect(logs.find((l) => l.startsWith("60"))).toContain("Bob");
  });

  it("another owner's name is not found for an editor (AC-6a)", async () => {
    w.rows.push({ ...w.rows[0]!, id: 60, name: "bobs", created_by: 9, owner: { id: 9, name: "Bob" } });
    expect((await fail(getCommand("schedule", "bobs", {}))).code).toBe(EXIT.notFound);
  });

  it("a viewer: every command → the platform's 403 text, exit 4 (AC-6)", async () => {
    w.viewer = true;
    const err = await fail(listCommand("schedule", {}));
    expect(err).toEqual({ code: EXIT.denied, message: "You do not have permission to manage schedules" });
  });

  it("names: exact, any case, unique part; several → exit 5; the other kind → its group (AC intro)", async () => {
    await getCommand("schedule", "NIGHTLY", {});
    expect(logs[0]).toBe("Schedule: nightly-report (42)");
    const several = await fail(getCommand("schedule", "e", {}));
    expect(several.code).toBe(EXIT.notFound);
    expect(several.message).toContain("matches several");
    const other = await fail(getCommand("schedule", "pr-review", {}));
    expect(other).toEqual({ code: EXIT.notFound, message: "'pr-review' is a webhook; use elitea-cli webhooks …" });
    const back = await fail(getCommand("webhook", "nightly-report", {}));
    expect(back.message).toBe("'nightly-report' is a schedule; use elitea-cli schedules …");
  });

  it("get text shows the schedule, never a secret (AC-4)", async () => {
    await getCommand("schedule", "nightly-report", {});
    expect(logs).toEqual(
      expect.arrayContaining(["Target: agent:Code reviewer/base", "Owner: Ada", "State: on", "Approval: pause and ask", "Cron: 0 2 * * *", "Timezone: Europe/Berlin", "Stop date: none", "Next run: 2026-12-16 02:00 Europe/Berlin", "  limit = 20", "  repo = elitea-cli"]),
    );
    // an agent has no run mode; only a pipeline shows one
    expect(logs.some((l) => l.startsWith("Run mode:"))).toBe(false);
  });

  it("webhooks get: type, full URL, last delivery, the rotation overlap (AC-4)", async () => {
    w.rows[3]!.previous_secret_until = new Date(Date.now() + 3600_000).toISOString();
    await getCommand("webhook", "pr-review", {});
    expect(logs).toContain("URL: https://elitea.test/api/v2/elitea_core/hooks/prompt_lib/4/u-50");
    expect(logs).toContain("Type: github");
    expect(logs).toContain("Last delivery: 2026-12-15 09:30 accepted");
    expect(logs.some((l) => l.startsWith("Previous secret works until "))).toBe(true);
    expect(logs.join("\n")).not.toMatch(/secret:/i);
  });

  it("get -o yaml: the platform object plus cli {kind, url} (AC-5)", async () => {
    await getCommand("schedule", "nightly-report", { output: "yaml" });
    const doc = parse(out);
    expect(doc.cli).toEqual({ kind: "schedule", url: "https://elitea.test/app/4/settings/schedules/42", read_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(doc.cron).toBe("0 2 * * *");
  });

  it("an older server without the Schedules API → exit 5 (AC-35)", async () => {
    w.noApi = true;
    expect(await fail(listCommand("webhook", {}))).toEqual({ code: EXIT.notFound, message: "This EliteA server has no Schedules API" });
  });
});

describe("create (AC-7…AC-10f)", () => {
  const NIGHTLY = "name: nightly-2\nagent: Code reviewer\ncron: 0 2 * * *\ntimezone: Europe/Berlin\nprompt: Review\nexpires_at: 2027-01-31\n";

  it("names in place of ids; default version; prints the next run (AC-7)", async () => {
    const path = await file("n.yaml", NIGHTLY);
    expect(await createCommand("schedule", { file: path })).toBe(0);
    const sent = writes()[0]!.body!;
    expect(sent).toMatchObject({ name: "nightly-2", entity_type: "agent", application_id: 12, version_id: 34, trigger_kind: "cron", expires_at: "2027-01-31" });
    expect(sent).not.toHaveProperty("agent");
    expect(logs).toEqual(["Created schedule 'nightly-2' (100), next run 2026-12-16 02:00 Europe/Berlin"]);
  });

  it("-q prints only the id; a pipeline and version by name (AC-7)", async () => {
    ctx.quiet = true;
    const path = await file("p.yaml", "name: flow\npipeline: release flow\nversion: v2\ncron: 0 4 * * *\ntimezone: UTC\nrun_mode: entry_point\n");
    await createCommand("schedule", { file: path });
    expect(writes()[0]!.body).toMatchObject({ entity_type: "pipeline", application_id: 13, version_id: 35 });
    expect(logs).toEqual(["100"]);
  });

  it("a toolkit index by name (AC-7)", async () => {
    const path = await file("i.yaml", "name: idx\ntoolkit: confluence\nindex_name: docs\ncron: 0 3 * * 0\ntimezone: UTC\n");
    await createCommand("schedule", { file: path });
    expect(writes()[0]!.body).toMatchObject({ entity_type: "toolkit_index", toolkit_id: 5, index_name: "docs" });
  });

  it("not JSON/YAML → exit 2, nothing sent; a webhook file → exit 2; field errors → exit 6 (AC-8)", async () => {
    const bad = await file("bad.yaml", "name: [unclosed\n");
    const e1 = await fail(createCommand("schedule", { file: bad }));
    expect(e1.code).toBe(EXIT.usage);
    expect(e1.message).toMatch(/^.*bad\.yaml: not valid JSON or YAML \(line \d+: /);
    const hook = await file("h.yaml", "name: x\ntype: github\nagent: Code reviewer\n");
    expect(await fail(createCommand("schedule", { file: hook }))).toEqual({ code: EXIT.usage, message: "Use elitea-cli webhooks create for a webhook" });
    expect(writes()).toEqual([]);
    const cron = await file("c.yaml", "name: x\nagent: Code reviewer\ncron: 0 2 * *\ntimezone: UTC\n");
    expect(await fail(createCommand("schedule", { file: cron }))).toEqual({ code: EXIT.conflict, message: "cron: Enter a cron with 5 parts: minute hour day month weekday" });
  });

  it("webhooks create prints the URL and the secret once; the note on stderr (AC-9)", async () => {
    const path = await file("w.yaml", "name: pr-2\ntype: github\nagent: Code reviewer\nprompt: Review {{ payload }}\n");
    expect(await createCommand("webhook", { file: path })).toBe(0);
    expect(writes()[0]!.body).toMatchObject({ trigger_kind: "webhook", webhook_type: "github" });
    expect(writes()[0]!.body).not.toHaveProperty("cron");
    expect(logs).toEqual(["Created webhook 'pr-2' (100)", "https://elitea.test/api/v2/elitea_core/hooks/prompt_lib/4/u-100"]);
    expect(out).toBe("whsec-test-secret-0123456789\n");
    expect(errors).toContain("Save this secret now; EliteA does not show it again");
  });

  it("--secret-file: a new 0600 file, nothing on stdout (AC-9)", async () => {
    const path = await file("w.yaml", "name: pr-2\ntype: github\nagent: Code reviewer\n");
    const secret = join(dir, "pr.secret");
    await createCommand("webhook", { file: path, secretFile: secret });
    expect(await readFile(secret, "utf8")).toBe("whsec-test-secret-0123456789\n");
    expect((await stat(secret)).mode & 0o777).toBe(0o600);
    expect(out).toBe("");
    expect(logs.join("\n")).not.toContain("whsec-test");
  });

  it("--secret-file checked before anything is sent: existing file, missing folder (AC-9)", async () => {
    const path = await file("w.yaml", "name: pr-2\ntype: github\nagent: Code reviewer\n");
    const existing = await file("taken.secret", "old");
    expect(await fail(createCommand("webhook", { file: path, secretFile: existing }))).toEqual({ code: EXIT.usage, message: `Cannot write the secret to ${existing}: the file exists` });
    const missing = join(dir, "nope", "x.secret");
    expect((await fail(createCommand("webhook", { file: path, secretFile: missing }))).message).toBe(`Cannot write the secret to ${missing}: the folder does not exist`);
    expect(writes()).toEqual([]);
  });

  it("-o json carries secret and url (AC-9)", async () => {
    const path = await file("w.yaml", "name: pr-2\ntype: github\nagent: Code reviewer\n");
    await createCommand("webhook", { file: path, output: "json" });
    const doc = JSON.parse(logs.join("\n"));
    expect(doc.secret).toBe("whsec-test-secret-0123456789");
    expect(doc.cli.webhook_url).toBe("https://elitea.test/api/v2/elitea_core/hooks/prompt_lib/4/u-100");
  });

  it("GitLab signing_token: no secret line (AC-9)", async () => {
    const path = await file("g.yaml", "name: gl\ntype: gitlab\ngitlab_auth_method: signing_token\nsigning_secret_value: whsec_abc\nagent: Code reviewer\n");
    await createCommand("webhook", { file: path });
    expect(out).toBe("");
    expect(errors).not.toContain("Save this secret now; EliteA does not show it again");
  });

  it("toolkits that need a person signed in → one line each, exit 6, nothing created (AC-10)", async () => {
    w.connectionsBad = true;
    const path = await file("w.yaml", "name: pr-2\ntype: github\nagent: Code reviewer\n");
    const err = await fail(createCommand("webhook", { file: path }));
    expect(err).toEqual({
      code: EXIT.conflict,
      message: "Every toolkit must run without a person signed in; sign in on the rows that are not OK\njira: sign_in_required\nSign in on these toolkits in EliteA, then run the command again",
    });
    expect(w.rows.some((r) => r.name === "pr-2")).toBe(false);
  });

  it("sensitive tools in a terminal: listed, asked, saved with the fingerprint (AC-10a)", async () => {
    w.sensitive = "fp-1";
    tty(true);
    prompts.answers = [true];
    await createCommand("schedule", { file: await file("n.yaml", NIGHTLY) });
    expect(prompts.asked).toEqual(["This schedule can use sensitive tools without you watching. Save it?"]);
    expect(errors).toContain("  github: create_pull_request — creates pull requests");
    expect(writes()[1]!.body!.risk_ack).toEqual({ fingerprint: "fp-1", confirmed_name: "" });
  });

  it("no → Not saved, exit 6 (AC-10a)", async () => {
    w.sensitive = "fp-1";
    tty(true);
    prompts.answers = [false];
    expect(await fail(createCommand("schedule", { file: await file("n.yaml", NIGHTLY) }))).toEqual({ code: EXIT.conflict, message: "Not saved" });
    expect(writes()).toHaveLength(1);
  });

  it("--yes consents without asking; the tools are still listed (AC-10b)", async () => {
    w.sensitive = "fp-1";
    await createCommand("schedule", { file: await file("n.yaml", NIGHTLY), yes: true });
    expect(prompts.asked).toEqual([]);
    expect(errors).toContain("  github: create_pull_request — creates pull requests");
    expect(writes()).toHaveLength(2);
  });

  it("no terminal, no --yes → exit 2, nothing saved (AC-10c)", async () => {
    w.sensitive = "fp-1";
    expect(await fail(createCommand("schedule", { file: await file("n.yaml", NIGHTLY) }))).toEqual({ code: EXIT.usage, message: "This schedule uses sensitive tools; pass --yes to confirm" });
    expect(w.rows.some((r) => r.name === "nightly-2")).toBe(false);
  });

  it("Run without asking: the typed name is sent as confirmed_name (AC-10d)", async () => {
    w.sensitive = "fp-1";
    tty(true);
    prompts.answers = [true, "nightly-2"];
    await createCommand("schedule", { file: await file("n.yaml", `${NIGHTLY}approval_rule: run_without_asking\n`) });
    expect(prompts.asked[1]).toBe("Type the schedule name to confirm Run without asking:");
    expect(writes()[1]!.body!.risk_ack).toEqual({ fingerprint: "fp-1", confirmed_name: "nightly-2" });
  });

  it("outside a terminal --confirm-name is required, else exit 2 and nothing sent (AC-10e)", async () => {
    const path = await file("n.yaml", `${NIGHTLY}approval_rule: run_without_asking\n`);
    expect(await fail(createCommand("schedule", { file: path, yes: true }))).toEqual({ code: EXIT.usage, message: "Pass --confirm-name <name> to confirm Run without asking" });
    expect(writes()).toEqual([]);
    w.sensitive = "fp-1";
    await createCommand("schedule", { file: path, yes: true, confirmName: "nightly-2" });
    expect(writes()[1]!.body!.risk_ack).toEqual({ fingerprint: "fp-1", confirmed_name: "nightly-2" });
  });

  it("a wrong name or a project that forbids the rule → the platform's text, exit 6 (AC-10f)", async () => {
    w.sensitive = "fp-1";
    const path = await file("n.yaml", `${NIGHTLY}approval_rule: run_without_asking\n`);
    expect(await fail(createCommand("schedule", { file: path, yes: true, confirmName: "nightly" }))).toEqual({
      code: EXIT.conflict,
      message: 'risk_ack: Type the schedule name exactly to confirm "Run without asking"',
    });
    w.rwaAllowed = false;
    expect(await fail(createCommand("schedule", { file: path, yes: true, confirmName: "nightly-2" }))).toEqual({
      code: EXIT.conflict,
      message: 'approval_rule: This project does not allow "Run without asking"',
    });
  });
});

describe("update, edit (AC-11…AC-15)", () => {
  it("round trip: get -o yaml → update -f → No changes (AC-32)", async () => {
    await getCommand("schedule", "nightly-report", { output: "yaml" });
    const path = await file("s.yaml", out);
    out = "";
    await updateCommand("schedule", "nightly-report", { file: path });
    expect(errors).toEqual(["No changes"]);
    expect(writes()).toEqual([]);
  });

  it("only changed fields are sent; variables compare by name, in any order (AC-11)", async () => {
    await getCommand("schedule", "nightly-report", { output: "yaml" });
    const doc = parse(out);
    doc.variables = [...doc.variables].reverse();
    doc.cron = "30 2 * * *";
    out = "";
    await updateCommand("schedule", "nightly-report", { file: await file("s.json", JSON.stringify(doc)) });
    expect(writes()).toEqual([expect.objectContaining({ method: "PUT", body: { cron: "30 2 * * *" } })]);
    expect(logs).toEqual(["Updated schedule 'nightly-report' (42)"]);
  });

  it("--dry-run prints a unified diff and sends nothing (AC-11)", async () => {
    const path = await file("s.yaml", "prompt: Review only the new PRs\n");
    await updateCommand("schedule", "nightly-report", { file: path, dryRun: true });
    expect(out).toContain("-prompt: Review the open PRs");
    expect(out).toContain("+prompt: Review only the new PRs");
    expect(writes()).toEqual([]);
  });

  it("enabled → pause/resume; the target → create a new one (AC-12)", async () => {
    expect(await fail(updateCommand("schedule", "nightly-report", { file: await file("e.yaml", "enabled: false\n") }))).toEqual({
      code: EXIT.usage,
      message: "Use elitea-cli schedules pause or resume to switch a schedule on or off",
    });
    expect(await fail(updateCommand("schedule", "nightly-report", { file: await file("t.yaml", "application_id: 13\n") }))).toEqual({
      code: EXIT.usage,
      message: "application_id cannot be changed; create a new schedule",
    });
    expect(await fail(updateCommand("webhook", "pr-review", { file: await file("k.yaml", "webhook_type: gitlab\n") }))).toEqual({
      code: EXIT.usage,
      message: "webhook_type cannot be changed; create a new webhook",
    });
    expect(writes()).toEqual([]);
  });

  it("changed on the server since the file was read: no terminal → exit 6; --yes overwrites (AC-13)", async () => {
    await getCommand("schedule", "nightly-report", { output: "yaml" });
    const doc = parse(out);
    doc.prompt = "Mine";
    const path = await file("s.yaml", JSON.stringify(doc));
    w.rows[0]!.cron = "15 2 * * *";
    const err = await fail(updateCommand("schedule", "nightly-report", { file: path }));
    expect(err).toEqual({ code: EXIT.conflict, message: "Schedule 'nightly-report' was changed on the server since you opened it; nothing sent (--yes overwrites)" });
    expect(writes()).toEqual([]);
    ctx.yes = true;
    await updateCommand("schedule", "nightly-report", { file: path });
    expect(writes()[0]!.body).toEqual({ prompt: "Mine", cron: "0 2 * * *" });
  });

  it("deleted between the read and the save → exit 5, nothing created (AC-13a)", async () => {
    const path = await file("s.yaml", "prompt: Mine\n");
    w.deleteOnRead = true;
    // First GET (the list) resolves; the detail read deletes it; the re-read is a 404.
    const err = await fail(updateCommand("schedule", "nightly-report", { file: path }));
    expect(err).toEqual({ code: EXIT.notFound, message: "Schedule 'nightly-report' was deleted on the server" });
    expect(writes()).toEqual([]);
  });

  it("edit opens a 0600 YAML file and saves the change; no terminal → exit 2 (AC-14)", async () => {
    expect(await fail(editCommand("schedule", "nightly-report", {}))).toEqual({ code: EXIT.usage, message: "edit needs a terminal; use update -f" });
    tty(true);
    let seen = "";
    await editCommand("schedule", "nightly-report", {}, async (path) => {
      seen = await readFile(path, "utf8");
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      await writeFile(path, seen.replace("cron: 0 2 * * *", "cron: 0 5 * * *"));
      return 0;
    });
    expect(seen).toContain("# Schedule 'nightly-report' (42)");
    expect(writes()[0]!.body).toEqual({ cron: "0 5 * * *" });
  });

  it("edit: a refusal asks Edit again? (AC-14)", async () => {
    tty(true);
    w.sensitive = "fp";
    prompts.answers = [false, false];
    const err = await fail(
      editCommand("schedule", "nightly-report", {}, async (path) => {
        await writeFile(path, (await readFile(path, "utf8")).replace("cron: 0 2 * * *", "cron: 0 5 * * *"));
        return 0;
      }),
    );
    expect(prompts.asked[0]).toBe("This schedule can use sensitive tools without you watching. Save it?");
    expect(err.code).toBe(EXIT.conflict);
  });

  it("round trip with a stored stop time that is not 23:59 (seen on dev): No changes (AC-32)", async () => {
    w.rows[0]!.timezone = "Europe/London";
    w.rows[0]!.expires_at = "2026-12-15T12:09:43.323186Z";
    await getCommand("schedule", "nightly-report", { output: "yaml" });
    const path = await file("s.yaml", out);
    out = "";
    await updateCommand("schedule", "nightly-report", { file: path, dryRun: true });
    expect(out).toBe("");
    expect(errors).toEqual(["No changes"]);
  });

  it("get shows the target name from the list row (the detail has no entity_name)", async () => {
    const detailOnly = w.rows[1]!;
    const name = detailOnly.entity_name;
    // The fake serves entity_name on both; strip it from the detail answer like the platform does.
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const res = await real(input, init);
      if (new URL(String(input)).pathname !== `${SCHED}/43`) return res;
      const { entity_name: _e, ...rest } = (await res.json()) as Record<string, unknown>;
      return Response.json(rest);
    });
    await getCommand("schedule", "weekly-index", {});
    expect(logs).toContain(`Target: index:${name}/docs`);
  });

  it("updatePlan: the stop date round-trips in the schedule's zone", () => {
    const row = { ...world().rows[0]!, timezone: "America/New_York", expires_at: "2027-02-01T04:59:59+00:00" } as ScheduleRow;
    expect(expiresDate(row.expires_at, row.timezone)).toBe("2027-01-31");
    expect(updatePlan(row, { expires_at: "2027-01-31" }, "f").changes).toEqual({});
    expect(zonedTime("2026-12-16T01:00:00+00:00", "Europe/Berlin")).toBe("2026-12-16 02:00 Europe/Berlin");
  });
});

describe("pause, resume, delete (AC-16…AC-18)", () => {
  it("pause / resume print their sentence; already in that state → exit 0, nothing sent (AC-16)", async () => {
    await pauseCommand("schedule", "nightly-report", {});
    await resumeCommand("schedule", "nightly-report", {});
    expect(logs).toEqual(["Paused schedule 'nightly-report' (42)", "Resumed schedule 'nightly-report' (42), next run 2026-12-16 02:00 Europe/Berlin"]);
    calls = [];
    await resumeCommand("schedule", "nightly-report", {});
    await pauseCommand("schedule", "paused-one", {});
    expect(errors).toEqual(["Schedule 'nightly-report' is already on", "Schedule 'paused-one' is already paused"]);
    expect(writes()).toEqual([]);
  });

  it("webhooks resume refused by the Connections check → the AC-10 lines, exit 6 (AC-17)", async () => {
    w.rows[3]!.enabled = false;
    w.connectionsBad = true;
    const err = await fail(resumeCommand("webhook", "pr-review", {}));
    expect(err.code).toBe(EXIT.conflict);
    expect(err.message.split("\n").slice(1)).toEqual(["jira: sign_in_required", "Sign in on these toolkits in EliteA, then run the command again"]);
  });

  it("delete asks with the run-chat note; --yes skips; no terminal → exit 2 (AC-18)", async () => {
    expect((await fail(deleteCommand("schedule", "nightly-report", {}))).code).toBe(EXIT.usage);
    tty(true);
    prompts.answers = [true];
    await deleteCommand("schedule", "nightly-report", {});
    expect(prompts.asked).toEqual(["Delete schedule 'nightly-report' (42)? Its run chats stay."]);
    prompts.answers = [false];
    await deleteCommand("webhook", "pr-review", {});
    expect(prompts.asked[1]).toBe("Delete webhook 'pr-review' (50)? Deliveries to its URL will fail.");
    expect(writes()).toHaveLength(1);
  });
});

describe("run, test, history, decide (AC-19…AC-24)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  });

  async function settle<T>(p: Promise<T>): Promise<T> {
    for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(3000);
    return p;
  }

  it("run starts a run now (AC-19)", async () => {
    vi.useRealTimers();
    expect(await runCommand("nightly-report", {})).toBe(0);
    expect(writes()[0]).toMatchObject({ path: `${SCHED}/42/run`, body: { trigger: "manual" } });
    expect(errors).toEqual(["Started run 1913 of nightly-report"]);
  });

  it("--wait: success → exit 0 with the summary (AC-19)", async () => {
    const code = await settle(runCommand("nightly-report", { wait: true }));
    expect(code).toBe(0);
    expect(logs).toEqual(["Run 1913: success", "Summary: duration 1m 0s, 900 tokens, $0.02", "Chat: https://elitea.test/app/chat/555"]);
  });

  it("--wait: failed → exit 1 with the reason; waiting → exit 8 with decide (AC-19)", async () => {
    w.runStatuses = ["failed"];
    expect(await settle(runCommand("nightly-report", { wait: true }))).toBe(1);
    expect(errors).toContain("Reason: The agent failed");
    w.runStatuses = ["waiting_for_approval"];
    expect(await settle(runCommand("nightly-report", { wait: true }))).toBe(EXIT.timeout);
    expect(errors).toContain("Run is waiting for approval: elitea-cli schedules decide 42 1913 approve|reject");
  });

  it("--wait over --timeout → exit 8, the run goes on (AC-19)", async () => {
    w.runStatuses = ["running"];
    const p = runCommand("nightly-report", { wait: true, timeout: "1" });
    for (let i = 0; i < 30; i++) await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toBe(EXIT.timeout);
    expect(errors).toContain("The run is still going on EliteA; see elitea-cli schedules history 42 1913");
  });

  it("an active run → the platform's text and Active run, exit 6; run on a webhook → exit 2 (AC-20)", async () => {
    vi.useRealTimers();
    w.activeRun = 900;
    expect(await fail(runCommand("nightly-report", {}))).toEqual({ code: EXIT.conflict, message: "A run of this schedule is active\nActive run: 900" });
    expect(await fail(runCommand("pr-review", {}))).toEqual({ code: EXIT.usage, message: "A webhook runs from a delivery; try it with elitea-cli webhooks test" });
  });

  it("an admin's run of another user's schedule: runs as the admin note (open question 3)", async () => {
    vi.useRealTimers();
    w.admin = true;
    w.rows.push({ ...w.rows[0]!, id: 60, name: "bobs", created_by: 9, owner: { id: 9, name: "Bob" } });
    await runCommand("bobs", {});
    expect(errors[0]).toBe("Runs as you; Bob approves its pauses");
  });

  it("webhooks test sends the sample body; over 512 KB → exit 2, nothing sent (AC-21)", async () => {
    vi.useRealTimers();
    const body = await file("pr.json", '{"action":"opened"}');
    expect(await testCommand("pr-review", { file: body })).toBe(0);
    expect(writes()[0]).toMatchObject({ path: `${SCHED}/50/run`, body: { trigger: "test", payload: '{"action":"opened"}' } });
    expect(errors).toEqual(["Started test run 1913 of pr-review"]);
    const big = await file("big.json", "x".repeat(512 * 1024 + 1));
    calls = [];
    expect(await fail(testCommand("pr-review", { file: big }))).toEqual({ code: EXIT.usage, message: "The sample body is over 512 KB" });
    expect(calls).toEqual([]);
  });

  it("history: pages of 100 up to --limit; Showing n of total (AC-22)", async () => {
    vi.useRealTimers();
    await historyCommand("schedule", "nightly-report", undefined, { limit: "120" });
    expect(logs[0]).toMatch(/^RUN\s+STATUS\s+TRIGGER\s+VERSION\s+STARTED\s+DURATION\s+TOKENS\s+COST\s+REQUESTED BY$/);
    expect(logs).toHaveLength(121);
    expect(logs[1]).toMatch(/^1000\s+waiting_for_approval\s+manual\s+base\s+2026-12-15 01:00\s+2m 5s\s+1200\s+\$0\.03\s+user 7$/);
    expect(errors).toEqual(["Showing 120 of 130 runs"]);
    const pages = calls.filter((c) => c.path === `${SCHED}/42/runs`).map((c) => [c.query.get("limit"), c.query.get("offset")]);
    expect(pages).toEqual([
      ["100", "0"],
      ["20", "100"],
    ]);
  });

  it("history: none → No runs yet; bad trigger → exit 2 (AC-22)", async () => {
    vi.useRealTimers();
    await historyCommand("schedule", "paused-one", undefined, {});
    expect(errors).toEqual(["No runs yet"]);
    expect((await fail(historyCommand("schedule", "paused-one", undefined, { trigger: "nope" }))).code).toBe(EXIT.usage);
    expect((await fail(historyCommand("schedule", "paused-one", undefined, { limit: "1001" }))).code).toBe(EXIT.usage);
  });

  it("history <name> <run> shows one run with its events and chat (AC-23)", async () => {
    vi.useRealTimers();
    w.runStatuses = ["success"];
    await historyCommand("schedule", "nightly-report", "950", {});
    expect(logs).toEqual(
      expect.arrayContaining(["Run 950: success", "Trigger: manual", "Runs as: Ada", "Approval: pause and ask", "Approval expires: 2026-12-16 10:00 UTC", "Chat: https://elitea.test/app/chat/555"]),
    );
    expect(logs.some((l) => /Run started/.test(l))).toBe(true);
  });

  it("decide: approve asks; a run with a chat → its link, exit 6 (AC-24)", async () => {
    vi.useRealTimers();
    w.runs.get(42)!.push({ id: 5, trigger: "cron", status: "waiting_for_approval", conversation_id: null });
    expect((await fail(decideCommand("schedule", "nightly-report", "5", "approve", {}))).code).toBe(EXIT.usage);
    tty(true);
    prompts.answers = [true];
    await decideCommand("schedule", "nightly-report", "5", "approve", {});
    expect(prompts.asked).toEqual(["Approve run 5 of nightly-report? It will use sensitive tools."]);
    await decideCommand("schedule", "nightly-report", "5", "reject", {});
    expect(logs).toEqual(["Approved run 5; it is running", "Rejected run 5"]);
    const chat = await fail(decideCommand("schedule", "nightly-report", "1000", "reject", {}));
    expect(chat).toEqual({ code: EXIT.conflict, message: "Decide this run in its chat\nChat: https://elitea.test/app/chat/777" });
  });
});

describe("test run (AC-25, AC-26)", () => {
  it("runs a file once without saving (AC-25)", async () => {
    const path = await file("n.yaml", "name: try\nagent: Code reviewer\ncron: 0 2 * * *\ntimezone: UTC\n");
    expect(await testRunCommand(undefined, { file: path })).toBe(0);
    expect(writes()[0]).toMatchObject({ path: `${SCHED}/test_run`, body: { application_id: 12, version_id: 34, trigger_kind: "cron" } });
    expect(errors).toEqual(["Started test run 914"]);
    expect(w.rows.some((r) => r.name === "try")).toBe(false);
  });

  it("a webhook body → exit 2, nothing sent (AC-25)", async () => {
    const path = await file("w.yaml", "name: try\ntype: github\nagent: Code reviewer\n");
    expect(await fail(testRunCommand(undefined, { file: path }))).toEqual({ code: EXIT.usage, message: "Use elitea-cli webhooks test for a webhook" });
    expect(writes()).toEqual([]);
  });

  it("--list, --show, --decide (AC-26)", async () => {
    await testRunCommand(undefined, { list: true, agent: "Code reviewer" });
    expect(calls[calls.length - 1]!.query.get("application_id")).toBe("12");
    expect(logs[1]).toMatch(/^914\s+success\s+test/);
    logs = [];
    await testRunCommand(undefined, { show: "914", toolkit: "confluence", index: "docs" });
    expect(calls[calls.length - 1]!.query.get("toolkit_id")).toBe("5");
    expect(logs[0]).toBe("Run 914: running");
    ctx.yes = true;
    logs = [];
    await testRunCommand("approve", { decide: "914" });
    expect(logs).toEqual(["Approved run 914; it is running"]);
    expect((await fail(testRunCommand(undefined, { list: true }))).code).toBe(EXIT.usage);
  });
});

describe("rotate-secret (AC-27…AC-29)", () => {
  it("rotate asks, prints the new secret and the overlap end (AC-27)", async () => {
    tty(true);
    prompts.answers = [true];
    expect(await rotateSecretCommand("pr-review", {})).toBe(0);
    expect(prompts.asked).toEqual(["Rotate the secret of 'pr-review'? The old secret keeps working for 24 hours."]);
    expect(writes()[0]!.body).toEqual({ mode: "rotate" });
    expect(out).toBe("whsec-new-secret-abcdef012345\n");
    expect(errors).toContain("The previous secret works until 2026-12-16 11:00 UTC");
  });

  it("--now regenerates; no overlap line; --secret-file (AC-28)", async () => {
    const secret = join(dir, "new.secret");
    await rotateSecretCommand("pr-review", { now: true, yes: true, secretFile: secret });
    expect(writes()[0]!.body).toEqual({ mode: "regenerate" });
    expect(await readFile(secret, "utf8")).toBe("whsec-new-secret-abcdef012345\n");
    expect(errors.some((e) => e.startsWith("The previous secret works until"))).toBe(false);
  });

  it("GitLab signing_token needs --signing-secret; missing → exit 2 (AC-28)", async () => {
    expect((await fail(rotateSecretCommand("gl-hook", { yes: true }))).code).toBe(EXIT.usage);
    await rotateSecretCommand("gl-hook", { yes: true, signingSecret: "whsec_new" });
    expect(writes()[0]!.body).toEqual({ mode: "rotate", signing_secret_value: "whsec_new" });
    expect(out).toBe("");
  });

  it("a rotate during the overlap → the time the old secret ends and Use --now, exit 6 (AC-29)", async () => {
    w.rotationUntil = "2026-12-16T11:00:00+00:00";
    expect(await fail(rotateSecretCommand("pr-review", { yes: true }))).toEqual({
      code: EXIT.conflict,
      message: "A rotation is in progress: the previous secret works until 2026-12-16 11:00 UTC\nUse --now to replace it now",
    });
  });

  it("no terminal without --yes → exit 2, nothing changed", async () => {
    expect((await fail(rotateSecretCommand("pr-review", {}))).code).toBe(EXIT.usage);
    expect(writes()).toEqual([]);
  });
});

describe("agents (AC-30, AC-31, open question 2)", () => {
  it("read commands run unasked; every other command asks; no ask prefix covers a read (AC-30)", () => {
    for (const c of ["schedules", "schedules list", "schedules get", "schedules history", "webhooks", "webhooks list", "webhooks get", "webhooks history"]) {
      expect(READ_COMMANDS as readonly string[], c).toContain(c);
      expect(readOnlyCommand(c), c).toBe(true);
    }
    for (const c of ["schedules run", "schedules test-run", "schedules decide", "schedules create", "webhooks test", "webhooks rotate-secret", "webhooks delete"]) {
      expect(ASK_COMMANDS as readonly string[], c).toContain(c);
      expect(readOnlyCommand(c), c).toBe(false);
    }
    for (const ask of ASK_COMMANDS) expect(READ_COMMANDS.filter((r) => r === ask || r.startsWith(`${ask} `)), ask).toEqual([]);
    expect(ELITEA_PERMISSIONS.allow).toContain("Bash(elitea-cli schedules)");
    expect(ELITEA_PERMISSIONS.allow).not.toContain("Bash(elitea-cli schedules:*)");
    expect(ELITEA_PERMISSIONS.ask).toContain("Bash(elitea-cli schedules run:*)");
  });

  it("Copilot: history runs unasked, run and decide ask", () => {
    expect(classifyCommand("elitea-cli schedules history nightly-report --json")).toBe("allow");
    expect(classifyCommand("elitea-cli webhooks list")).toBe("allow");
    expect(classifyCommand("elitea-cli schedules --paused")).toBe("allow");
    expect(classifyCommand("elitea-cli schedules run nightly-report")).toBe("ask");
    expect(classifyCommand("elitea-cli schedules decide nightly-report 5 approve --yes")).toBe("ask");
    expect(classifyCommand("elitea-cli webhooks rotate-secret pr-review")).toBe("ask");
  });

  it("the skill text has the section and the secret rule, for every agent (AC-31)", () => {
    for (const agent of ["claude", "codex", "copilot"] as const) {
      const text = skillBody(agent);
      expect(text).toContain("## Schedules and webhooks");
      expect(text).toContain("never print, show or store a webhook secret in a chat");
      expect(text).toContain("--secret-file");
      expect(text).toContain("only on the user's word");
      expect(text).toContain("update <name> -f s.yaml --dry-run");
    }
  });

  it("scoped tokens: run for Run now and webhook tests, build for every other write (open question 2)", () => {
    expect(operationFor("schedules run")).toBe("run");
    expect(operationFor("webhooks test")).toBe("run");
    for (const c of ["schedules create", "schedules test-run", "schedules decide", "webhooks rotate-secret", "webhooks pause"]) expect(operationFor(c), c).toBe("build");
    expect(operationFor("schedules list")).toBeUndefined();
  });
});

describe("review fixes", () => {
  it("-q without --secret-file still prints the secret after the id (create and rotate --now)", async () => {
    ctx.quiet = true;
    const path = await file("w.yaml", "name: pr-2\ntype: github\nagent: Code reviewer\n");
    await createCommand("webhook", { file: path });
    expect(logs).toEqual(["100"]);
    expect(out).toBe("whsec-test-secret-0123456789\n");
    out = "";
    logs = [];
    await rotateSecretCommand("pr-review", { now: true, yes: true });
    expect(logs).toEqual(["50"]);
    expect(out).toBe("whsec-new-secret-abcdef012345\n");
  });

  it("-o json and a --secret-file that fails after the save: one JSON document carrying the secret, exit 1", async () => {
    const path = await file("w.yaml", "name: pr-2\ntype: github\nagent: Code reviewer\n");
    const target = join(dir, "s.secret");
    // Checked before sending, then taken by someone else before the write.
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST") await writeFile(target, "taken");
      return real(input, init);
    });
    expect(await createCommand("webhook", { file: path, secretFile: target, output: "json" })).toBe(EXIT.general);
    expect(JSON.parse(logs.join("\n")).secret).toBe("whsec-test-secret-0123456789");
    expect(out).toBe("");
    expect(errors.some((e) => e.startsWith(`Could not write ${target}; the secret is printed instead`))).toBe(true);
  });

  it("an update that keeps a confirmed Run without asking needs no --confirm-name", async () => {
    w.rows[0]!.approval_rule = "run_without_asking";
    await updateCommand("schedule", "nightly-report", { file: await file("d.yaml", "description: New text\n") });
    expect(writes()[0]!.body).toEqual({ description: "New text" });
    // Setting the rule in a script still needs it (AC-10e).
    w.rows[2]!.approval_rule = "pause_and_ask";
    const err = await fail(updateCommand("schedule", "paused-one", { file: await file("r.yaml", "approval_rule: run_without_asking\n") }));
    expect(err).toEqual({ code: EXIT.usage, message: "Pass --confirm-name <name> to confirm Run without asking" });
  });

  it("a JSON 404 from an existing route is a normal not found, not 'no Schedules API'", async () => {
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).pathname.endsWith("/runs/99999")) return Response.json({ error: "Not here" }, { status: 404 });
      return real(input, init);
    });
    const err = await fail(historyCommand("schedule", "nightly-report", "99999", {}));
    expect(err.code).toBe(EXIT.notFound);
    expect(err.message).not.toContain("no Schedules API");
  });

  it("Copilot: bare list with value flags is a read; test-run --list checks --status", async () => {
    expect(classifyCommand("elitea-cli schedules --agent Reviewer --last-status failed")).toBe("allow");
    expect(classifyCommand("elitea-cli schedules history nightly --trigger cron")).toBe("allow");
    expect((await fail(testRunCommand(undefined, { list: true, agent: "Code reviewer", status: "faild" }))).code).toBe(EXIT.usage);
  });
});

describe("secrets never reach --debug", () => {
  it("the created secret is masked in debug logs", async () => {
    ctx.debug = true;
    const path = await file("w.yaml", "name: pr-2\ntype: github\nagent: Code reviewer\n");
    await createCommand("webhook", { file: path, secretFile: join(dir, "s") });
    const debugLines = errors.filter((e) => e.includes("response:"));
    expect(debugLines.length).toBeGreaterThan(0);
    expect(debugLines.join("\n")).not.toContain("whsec-test-secret");
  });
});

