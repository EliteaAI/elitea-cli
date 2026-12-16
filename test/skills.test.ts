import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prompts = vi.hoisted(() => ({ answers: [] as boolean[], asked: [] as string[] }));
vi.mock("@inquirer/prompts", async (orig) => ({
  ...(await orig<typeof import("@inquirer/prompts")>()),
  confirm: async ({ message }: { message: string }) => {
    prompts.asked.push(message);
    const next = prompts.answers.shift();
    if (next === undefined) throw new Error(`unexpected prompt: ${message}`);
    return next;
  },
}));

import {
  RUN_HELP,
  createSkillCommand,
  deleteSkillCommand,
  editSkillCommand,
  getSkillCommand,
  listSkillsCommand,
  runSkillCommand,
  skillVersionCreateCommand,
  skillVersionDefaultCommand,
  skillVersionsCommand,
  updateSkillCommand,
} from "../src/commands/skills.js";
import { operationFor, resetContext } from "../src/context.js";
import { CliError, EXIT, exitCodeOf } from "../src/errors.js";
import { runAnswer, skillCreateBody } from "../src/skillsCore.js";

const BASE = "/api/v2/elitea_core";
const P = 4;
const ME = 7;

let dir: string;
let logs: string[];
let errors: string[];
let out: string;
let calls: Array<{ method: string; path: string; query: URLSearchParams; body?: Record<string, unknown> }>;

interface V {
  id: number;
  name: string;
  status: string;
  instructions: string;
  tags: Array<{ id: number; name: string }>;
  run_settings: Record<string, unknown> | null;
  meta: Record<string, unknown>;
  author_id: number;
  created_at: string;
}

interface S {
  id: number;
  name: string;
  description: string;
  default?: number;
  versions: V[];
  attached?: number[];
}

/** Three skills, as the story's test notes: one with base (published) + v2 (draft, default), one attached to agents, one by another user. */
function world() {
  const v = (id: number, name: string, extra: Partial<V> = {}): V => ({
    id,
    name,
    status: "draft",
    instructions: "Write release notes from the diff.\nGroup by feature.",
    tags: [{ id: 3, name: "release" }],
    run_settings: { llm_settings: { model_name: "gpt-5-mini", model_project_id: 1, temperature: null }, ignore_project_context: false },
    meta: {},
    author_id: ME,
    created_at: "2026-12-01T10:00:00",
    ...extra,
  });
  return {
    skills: [
      {
        id: 41,
        name: "release-notes",
        description: "Writes release notes from a diff",
        default: 52,
        versions: [v(51, "base", { status: "published" }), v(52, "v2", { created_at: "2026-12-02T10:00:00" })],
      },
      { id: 42, name: "code-style", description: "Checks style", versions: [v(61, "base", { tags: [], run_settings: null })], attached: [61] },
      { id: 43, name: "triage", description: "Sorts bugs", versions: [v(71, "base", { author_id: 9, tags: [{ id: 4, name: "qa" }] })] },
    ] as S[],
    nextId: 100,
    tags: [
      { id: 3, name: "release" },
      { id: 4, name: "qa" },
    ],
    /** The next skill_predict answers with this (status, body). */
    run: { status: 200, body: {} as Record<string, unknown> },
    /** Wait this long (ms) before answering skill_predict. */
    runDelay: 0,
    /** Change the version on the server right after it is read once (another user saving it). */
    concurrentEdit: undefined as undefined | ((s: S) => void),
    refuseVersionPut: undefined as undefined | { status: number; body: unknown },
  };
}

let w: ReturnType<typeof world>;

const author = (id: number) => ({ id, email: id === ME ? "ada@a.test" : "bob@a.test", name: null });

function versionJson(v: V) {
  return { id: v.id, name: v.name, instructions: v.instructions, status: v.status, author_id: v.author_id, author: author(v.author_id), tags: v.tags, created_at: v.created_at, meta: v.meta, run_settings: v.run_settings };
}

function skillJson(s: S, versionId?: number) {
  const def = s.versions.find((v) => v.id === s.default) ?? s.versions.find((v) => v.name === "base") ?? s.versions[0]!;
  const chosen = versionId === undefined ? def : s.versions.find((v) => v.id === versionId)!;
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    owner_id: P,
    created_at: "2026-12-01T10:00:00",
    versions: s.versions.map((v) => ({ id: v.id, name: v.name, status: v.status, created_at: v.created_at, author_name: null, author_email: author(v.author_id).email })),
    version_details: versionJson(chosen),
    default_version_id: s.default ?? null,
    version_id: null,
    meta: s.default ? { default_version_id: s.default } : {},
    is_pinned: false,
  };
}

function rowJson(s: S) {
  const tags = new Map<string, { id: number; name: string }>();
  for (const v of s.versions) for (const t of v.tags) tags.set(t.name, t);
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    owner_id: P,
    created_at: "2026-12-01T10:00:00",
    authors: [...new Set(s.versions.map((v) => v.author_id))].map(author),
    tags: [...tags.values()],
    has_published_version: s.versions.some((v) => v.status === "published"),
  };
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
    if (path === `/api/v2/configurations/models/${P}`) {
      return json({ items: [{ name: "gpt-5-mini", display_name: "GPT-5 mini", project_id: 1 }, { name: "gpt-5", display_name: "GPT-5", project_id: 1 }], default_model_name: "gpt-5" });
    }
    if (path === `${BASE}/tags/prompt_lib/${P}`) return json({ total: w.tags.length, rows: w.tags });
    if (path === `${BASE}/skills/prompt_lib/${P}` && method === "GET") {
      const q = url.searchParams.get("query")?.toLowerCase();
      const tagIds = url.searchParams.get("tags")?.split(",").map(Number) ?? [];
      const statuses = url.searchParams.get("statuses")?.split(",") ?? [];
      const authorId = url.searchParams.get("author_id");
      let rows = [...w.skills]
        .reverse()
        .filter((s) => !q || s.name.includes(q) || s.description.toLowerCase().includes(q))
        .filter((s) => tagIds.every((id) => s.versions.some((v) => v.tags.some((t) => t.id === id))))
        .filter((s) => !statuses.length || s.versions.some((v) => statuses.includes(v.status)))
        .filter((s) => !authorId || s.versions.some((v) => String(v.author_id) === authorId));
      const total = rows.length;
      const offset = Number(url.searchParams.get("offset") ?? 0);
      rows = rows.slice(offset, offset + Number(url.searchParams.get("limit") ?? 10));
      return json({ total, rows: rows.map(rowJson) });
    }
    if (path === `${BASE}/skills/prompt_lib/${P}` && method === "POST") {
      const versions = body!.versions as Array<Record<string, unknown>>;
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(String(body!.name))) {
        return json([{ loc: ["name"], msg: "Value error, Name must be lowercase letters, digits and hyphens only (no spaces), and cannot start or end with a hyphen or contain consecutive hyphens" }], 400);
      }
      if (versions.length !== 1) return json([{ loc: ["versions"], msg: "Value error, Exactly 1 version must be provided when creating a skill" }], 400);
      const src = versions[0]!;
      const v: V = {
        ...world().skills[1]!.versions[0]!,
        id: w.nextId++,
        name: String(src.name),
        instructions: String(src.instructions),
        tags: ((src.tags as Array<{ name: string }>) ?? []).map((t, i) => ({ id: 200 + i, name: t.name })),
        run_settings: (src.run_settings as V["run_settings"]) ?? null,
      };
      const s: S = { id: w.nextId++, name: String(body!.name), description: String(body!.description), versions: [v] };
      w.skills.push(s);
      return json(skillJson(s), 201);
    }
    if ((m = path.match(new RegExp(`^${BASE}/skill/prompt_lib/${P}/(\\d+)(?:/(\\d+))?$`)))) {
      const s = w.skills.find((x) => String(x.id) === m![1]);
      if (!s) return json({ error: "Skill not found" }, 404);
      const versionId = m[2] ? Number(m[2]) : url.searchParams.get("version_id") ? Number(url.searchParams.get("version_id")) : undefined;
      const v = versionId === undefined ? undefined : s.versions.find((x) => x.id === versionId);
      if (versionId !== undefined && !v) return json({ error: `Skill version '${versionId}' not found` }, 404);
      if (method === "GET") {
        const res = json(skillJson(s, versionId));
        if (w.concurrentEdit) {
          const edit = w.concurrentEdit;
          w.concurrentEdit = undefined;
          edit(s);
        }
        return res;
      }
      if (method === "POST") {
        if (body!.name === "base") return json({ error: "Version name 'base' is reserved; use a different name" }, 400);
        if (s.versions.some((x) => x.name === body!.name)) return json({ error: `Version name "${String(body!.name)}" already exists for skill ${s.id}` }, 409);
        const nv: V = {
          id: w.nextId++,
          name: String(body!.name),
          status: "draft",
          instructions: String(body!.instructions),
          tags: ((body!.tags as Array<{ name: string }>) ?? []).map((t, i) => ({ id: 300 + i, name: t.name })),
          run_settings: (body!.run_settings as V["run_settings"]) ?? null,
          meta: (body!.meta as V["meta"]) ?? {},
          author_id: ME,
          created_at: "2026-12-08T10:00:00",
        };
        s.versions.push(nv);
        return json(versionJson(nv), 201);
      }
      if (method === "PUT" && !v) {
        if ("version" in body!) return json({ error: "test: the CLI sends the skill and the version separately" }, 500);
        Object.assign(s, body);
        return json(skillJson(s));
      }
      if (method === "PUT" && v) {
        if (w.refuseVersionPut) return json(w.refuseVersionPut.body, w.refuseVersionPut.status);
        if (v.status === "published" || v.status === "embedded") return json({ error: `Version id ${v.id} is ${v.status} and can not be updated` }, 400);
        const fields = body!.version as Record<string, unknown>;
        if (!fields || Object.keys(body!).length !== 1) return json({ error: "test: only the {version} envelope" }, 500);
        if (fields.instructions !== undefined) v.instructions = String(fields.instructions);
        if (fields.tags !== undefined) v.tags = (fields.tags as Array<{ name: string }>).map((t, i) => ({ id: 400 + i, name: t.name }));
        if ("run_settings" in fields) v.run_settings = fields.run_settings as V["run_settings"];
        return json(versionJson(v));
      }
      if (method === "DELETE" && v) {
        if (s.versions.length === 1) return json({ error: "Cannot delete the only version of a skill. Delete the skill instead." }, 400);
        if (v.status === "published" || v.status === "embedded") return json({ error: "Cannot delete a published version. Unpublish it first." }, 409);
        if (s.attached?.includes(v.id)) return json({ error: `Skill version ${v.id} is attached to 2 agent(s). Detach it from all agents before deleting.` }, 409);
        s.versions = s.versions.filter((x) => x !== v);
        if (s.default === v.id) s.default = undefined;
        return new Response(null, { status: 204 });
      }
      if (method === "DELETE") {
        if (s.versions.some((x) => x.status === "published")) return json({ error: "Cannot delete a skill with published versions. Unpublish them first." }, 409);
        w.skills = w.skills.filter((x) => x !== s);
        return new Response(null, { status: 204 });
      }
    }
    if ((m = path.match(new RegExp(`^${BASE}/skill_default_version/prompt_lib/${P}/(\\d+)$`))) && method === "PATCH") {
      const s = w.skills.find((x) => String(x.id) === m![1])!;
      s.default = Number(body!.version_id);
      return json(skillJson(s));
    }
    if ((m = path.match(new RegExp(`^${BASE}/skill_predict/prompt_lib/${P}/(\\d+)/(\\d+)$`))) && method === "POST") {
      if (w.runDelay) {
        const signal = init?.signal;
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, w.runDelay);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
          });
        });
      }
      return json(w.run.body, w.run.status);
    }
    // #7997: the folder service answers (no folders) so the FOLDER column is empty, not "?".
    if (path.startsWith("/api/v2/social/folders/")) return Response.json({ total: 0, folders: [] });
    return new Response("unexpected", { status: 500 });
  });
  vi.stubGlobal("fetch", fetchMock);
}

const writes = () => calls.filter((c) => c.method !== "GET");
const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as Error);

async function file(name: string, content: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
}

function tty(on: boolean) {
  Object.defineProperty(process.stdin, "isTTY", { value: on, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: on, configurable: true });
}

beforeEach(async () => {
  resetContext();
  dir = await mkdtemp(join(tmpdir(), "elitea-cli-skills-"));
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
  for (const name of await readdir(tmpdir())) {
    if (/^elitea-cli-[0-9a-f]{8}-(release-notes|code-style|triage)-/.test(name)) await rm(join(tmpdir(), name), { force: true });
  }
  await rm(dir, { recursive: true, force: true });
  for (const v of ["ELITEA_CLI_URL", "ELITEA_CLI_TOKEN", "ELITEA_CLI_PROJECT"]) delete process.env[v];
  resetContext();
});

describe("skills list (AC-1, AC-2, AC-2a)", () => {
  it("lists newest first with ID NAME PUBLISHED TAGS DESCRIPTION, all pages", async () => {
    await listSkillsCommand({});
    expect(logs[0]).toMatch(/^ID\s+NAME\s+PUBLISHED\s+TAGS\s+DESCRIPTION\s+FOLDER$/);
    expect(logs.slice(1).map((l) => l.split(/\s+/)[1])).toEqual(["triage", "code-style", "release-notes"]);
    expect(logs[3]).toMatch(/release-notes\s+yes\s+release\s+Writes release notes from a diff/);
    expect(logs[2]).toMatch(/code-style\s+no\s+Checks style/);
    // One request with a large page; the platform's default (10) would cut a long list.
    expect(calls.filter((c) => c.path.endsWith("/skills/prompt_lib/4"))[0]!.query.get("limit")).toBe("100");
  });

  it("none → 'No skills found' on stderr, [] in JSON, exit 0", async () => {
    w.skills = [];
    await listSkillsCommand({});
    expect(errors).toEqual(["No skills found"]);
    errors = [];
    await listSkillsCommand({ output: "json" });
    expect(JSON.parse(logs.join("\n"))).toEqual([]);
  });

  it("-s, --status, --mine and --limit go to the server as for agents", async () => {
    await listSkillsCommand({ search: "notes", status: ["published", "draft"], mine: true, limit: "5", output: "json" });
    const q = calls.find((c) => c.path.endsWith("/skills/prompt_lib/4"))!.query;
    expect(Object.fromEntries(q)).toMatchObject({ query: "notes", statuses: "published,draft", author_id: String(ME), limit: "5" });
    expect((JSON.parse(logs.join("\n")) as Array<{ name: string }>).map((s) => s.name)).toEqual(["release-notes"]);
  });

  it("--mine leaves out skills where the user authored no version", async () => {
    await listSkillsCommand({ mine: true, output: "json" });
    expect((JSON.parse(logs.join("\n")) as Array<{ name: string }>).map((s) => s.name)).toEqual(["code-style", "release-notes"]);
  });

  it("an unknown status exits 2 and sends nothing; embedded is accepted", async () => {
    const err = await failure(listSkillsCommand({ status: ["live"] }));
    expect(err?.message).toBe("Unknown status 'live'. Use one of: draft, published, on_moderation, rejected, user_approval, unpublished, embedded");
    expect(exitCodeOf(err)).toBe(EXIT.usage);
    expect(calls).toEqual([]);
    await listSkillsCommand({ status: ["embedded"] });
    expect(errors).toEqual(["No skills found"]);
  });

  it("--tag turns names into ids (all must match); an unknown tag exits 5", async () => {
    await listSkillsCommand({ tag: ["QA"], output: "json" });
    expect(calls.find((c) => c.path.endsWith("/skills/prompt_lib/4"))!.query.get("tags")).toBe("4");
    expect((JSON.parse(logs.join("\n")) as Array<{ name: string }>).map((s) => s.name)).toEqual(["triage"]);
    const err = await failure(listSkillsCommand({ tag: ["nope"] }));
    expect(err?.message).toBe("No tag named 'nope' in this project");
    expect(exitCodeOf(err)).toBe(EXIT.notFound);
  });
});

describe("naming", () => {
  it("an id, the exact name, any case or a unique part; else exit 5 with the candidates", async () => {
    await getSkillCommand("41", { output: "json" });
    await getSkillCommand("Release-Notes", { output: "json" });
    await getSkillCommand("notes", { output: "json" });
    expect(logs.map((l) => (JSON.parse(l) as { id: number }).id)).toEqual([41, 41, 41]);
    const none = await failure(getSkillCommand("nothing", {}));
    expect(none?.message).toBe('Skill "nothing" not found — run `elitea-cli skills list`');
    expect(exitCodeOf(none)).toBe(EXIT.notFound);
    const several = await failure(getSkillCommand("e", {}));
    expect(several?.message).toMatch(/matches several: triage \(43\), code-style \(42\), release-notes \(41\)/);
    expect(exitCodeOf(several)).toBe(EXIT.notFound);
  });

  it("no name outside a terminal → exit 2 naming the command", async () => {
    const err = await failure(getSkillCommand(undefined, {}));
    expect(err?.message).toBe("The skill picker needs a terminal; name the skill: elitea-cli skills get <skill>");
    expect(exitCodeOf(err)).toBe(EXIT.usage);
  });

  it("--skill-version picks by name or id; unknown → exit 5 with the versions", async () => {
    await getSkillCommand("release-notes", { skillVersion: "base", output: "json" });
    await getSkillCommand("release-notes", { skillVersion: "51", output: "json" });
    expect(logs.map((l) => (JSON.parse(l) as { version_details: { id: number } }).version_details.id)).toEqual([51, 51]);
    const err = await failure(getSkillCommand("release-notes", { skillVersion: "v9" }));
    expect(err?.message).toBe('Skill "release-notes" has no version "v9". Versions: base, v2');
    expect(exitCodeOf(err)).toBe(EXIT.notFound);
  });
});

describe("skills get / versions (AC-3, AC-4, AC-6)", () => {
  it("text: name, id, description, the version and the default one, run model, tags, 20 lines", async () => {
    w.skills[0]!.versions[1]!.instructions = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join("\n");
    await getSkillCommand("release-notes", {});
    const text = logs.join("\n");
    expect(text).toContain("ID:              41");
    expect(text).toContain("Name:            release-notes");
    expect(text).toContain("Description:     Writes release notes from a diff");
    expect(text).toContain("Default version: v2 (52)");
    expect(text).toContain("Version:         v2 (52) — draft");
    expect(text).toContain("Author:          ada@a.test");
    expect(text).toContain("Created:         2026-12-02 10:00");
    expect(text).toContain("Run model:       gpt-5-mini");
    expect(text).toContain("Tags:            release");
    expect(text).toContain("  line 20");
    expect(text).not.toContain("line 21");
    expect(text).toContain("… 5 more lines (full text with -o yaml)");
    expect(text).not.toContain("Project context");
    expect(text).not.toContain("Used by");
  });

  it("no run model → 'project default'; ignore_project_context → 'Project context: ignored'", async () => {
    w.skills[1]!.versions[0]!.run_settings = { ignore_project_context: true };
    await getSkillCommand("code-style", {});
    expect(logs.join("\n")).toContain("Run model:       project default");
    expect(logs.join("\n")).toContain("Project context: ignored");
  });

  it("-o json|yaml: the platform object plus cli {default_version, skill}", async () => {
    await getSkillCommand("release-notes", { output: "json" });
    const json = JSON.parse(logs.join("\n")) as Record<string, unknown> & { cli: Record<string, unknown> };
    expect(json).toMatchObject({ id: 41, versions: expect.any(Array), version_details: expect.objectContaining({ id: 52 }), default_version_id: 52 });
    expect(json.cli).toMatchObject({ default_version: { id: 52, name: "v2" }, skill: { id: 41, name: "release-notes" } });
    await getSkillCommand("release-notes", { output: "yaml" });
    expect(parse(out)).toMatchObject({ id: 41, cli: { skill: { name: "release-notes" } } });
  });

  it("versions: ID NAME STATUS DEFAULT AUTHOR CREATED with * on the default", async () => {
    await skillVersionsCommand("release-notes", {});
    expect(logs[0]).toMatch(/^ID\s+NAME\s+STATUS\s+DEFAULT\s+AUTHOR\s+CREATED$/);
    expect(logs[1]).toMatch(/^51\s+base\s+published\s+ada@a.test\s+2026-12-01 10:00$/);
    expect(logs[2]).toMatch(/^52\s+v2\s+draft\s+\*\s+ada@a.test\s+2026-12-02 10:00$/);
  });

  it("without default_version_id the default is base", async () => {
    w.skills[0]!.default = undefined;
    await skillVersionsCommand("release-notes", { output: "json" });
    expect((JSON.parse(logs.join("\n")) as Array<{ name: string; default: boolean }>).filter((v) => v.default).map((v) => v.name)).toEqual(["base"]);
  });
});

describe("skills run (AC-7…AC-12)", () => {
  beforeEach(() => {
    w.run = {
      status: 200,
      body: { result: { error: null, output_text: "## Release notes\n- fixed" }, run_id: "r1", skill_id: 41, skill_version_id: 52, version_name: "v2", model: { model_name: "gpt-5-mini", model_project_id: 1 }, model_fallback: false },
    };
  });

  it("runs the default version and prints the answer; -o json → {status, answer, skill, version, model, model_fallback}", async () => {
    expect(await runSkillCommand("release-notes", "the diff", {})).toBe(EXIT.ok);
    expect(logs).toEqual(["## Release notes\n- fixed"]);
    const post = writes().find((c) => c.path.includes("skill_predict"))!;
    expect(post.path).toBe(`${BASE}/skill_predict/prompt_lib/${P}/41/52`);
    // No model given: the version's run model (or the project default) is EliteA's choice.
    expect(post.body).toEqual({ user_input: "the diff", return_chat_history: true });
    logs = [];
    expect(await runSkillCommand("release-notes", "the diff", { output: "json" })).toBe(EXIT.ok);
    expect(JSON.parse(logs.join("\n"))).toEqual({
      status: "finished",
      answer: "## Release notes\n- fixed",
      skill: { id: 41, name: "release-notes" },
      version: { id: 52, name: "v2" },
      model: "gpt-5-mini",
      model_fallback: false,
    });
  });

  it("--model must be in the project: sent with its project id; unknown → exit 5, nothing sent", async () => {
    await runSkillCommand("release-notes", "x", { model: "GPT-5", skillVersion: "base" });
    const post = writes().find((c) => c.path.includes("skill_predict"))!;
    expect(post.path.endsWith("/41/51")).toBe(true);
    expect(post.body).toMatchObject({ llm_settings: { model_name: "gpt-5", model_project_id: 1 } });
    calls = [];
    const err = await failure(runSkillCommand("release-notes", "x", { model: "llama" }));
    expect(err?.message).toBe("Model 'llama' is not available in this project (see elitea-cli models)");
    expect(exitCodeOf(err)).toBe(EXIT.notFound);
    expect(writes()).toEqual([]);
  });

  it("model_fallback: stderr says another model ran", async () => {
    w.run.body = { ...w.run.body, model: { model_name: "gpt-5" }, model_fallback: true };
    await runSkillCommand("release-notes", "x", { model: "gpt-5-mini" });
    expect(errors).toContain("Model 'gpt-5-mini' was not available; the project default ran (gpt-5)");
  });

  it("model_fallback without a named model (auto selection) does not invent a name", async () => {
    w.skills[0]!.versions[1]!.run_settings = null;
    w.run.body = { ...w.run.body, model: { model_name: "gpt-5" }, model_fallback: true };
    await runSkillCommand("release-notes", "x", {});
    expect(errors).toContain("The requested model was not available; the project default ran (gpt-5)");
  });

  it("a connect timeout is an error (nothing was sent), not 'still running'", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).includes("skill_predict")) throw Object.assign(new TypeError("fetch failed"), { cause: new Error("Connect Timeout Error") });
        return Response.json(String(input).includes("/skills/") ? { total: 1, rows: [rowJson(w.skills[0]!)] } : skillJson(w.skills[0]!));
      }),
    );
    const err = await failure(runSkillCommand("release-notes", "x", {}));
    expect(err?.message).toContain("Connect Timeout Error");
    expect(exitCodeOf(err)).toBe(EXIT.general);
  });

  it("input: required and not empty; a message with -f exits 2; nothing sent", async () => {
    for (const [message, file] of [[undefined, undefined], ["  ", undefined], ["x", "a.txt"]] as const) {
      const err = await failure(runSkillCommand("release-notes", message, { file }));
      expect(exitCodeOf(err)).toBe(EXIT.usage);
    }
    expect(calls).toEqual([]);
    const path = await file("diff.txt", "+ added a line\n");
    await runSkillCommand("release-notes", undefined, { file: path });
    expect(writes()[0]!.body).toMatchObject({ user_input: "+ added a line\n" });
  });

  it("longer than --timeout → stops waiting, exit 8, the run goes on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    w.runDelay = 120 * 60_000;
    const run = runSkillCommand("release-notes", "x", { timeout: "1" });
    // The CLI's own timer starts once the run is sent.
    for (let i = 0; i < 200 && !calls.some((c) => c.path.includes("skill_predict")); i++) await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await run).toBe(EXIT.timeout);
    expect(errors).toContain("The skill is still running on EliteA; see its Run History");
  });

  it("the run fails on EliteA (a 400 carrying the run) → exit 1 with its error; -o json status failed", async () => {
    w.run = { status: 400, body: { result: { error: "model exploded" }, error: "model exploded", run_id: "r2", model: { model_name: "gpt-5-mini" }, model_fallback: false } };
    expect(await runSkillCommand("release-notes", "x", { output: "json" })).toBe(EXIT.general);
    expect(JSON.parse(logs.join("\n"))).toMatchObject({ status: "failed", answer: "model exploded" });
    expect(errors).toContain("model exploded");
  });

  it("EliteA's own wait ran out (400 {error: Timeout, run_id}) → exit 8", async () => {
    w.run = { status: 400, body: { error: "Timeout", task_id: "t1", run_id: "r3" } };
    expect(await runSkillCommand("release-notes", "x", {})).toBe(EXIT.timeout);
    expect(errors).toContain("The skill is still running on EliteA; see its Run History");
  });

  it("refusals stay errors: a 400 without a run is exit 6, a 429 budget exit 7, a viewer's 403 exit 4", async () => {
    w.run = { status: 400, body: { error: "Skill version 99 not found" } };
    let err = await failure(runSkillCommand("release-notes", "x", {}));
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(err?.message).toContain("Skill version 99 not found");
    w.run = { status: 429, body: { error: { message: "Project budget exhausted", type: "budget_exceeded", code: "project_budget_exceeded" } } };
    expect(exitCodeOf(await failure(runSkillCommand("release-notes", "x", {})))).toBe(EXIT.limit);
    w.run = { status: 403, body: { error: "Forbidden" } };
    err = await failure(runSkillCommand("release-notes", "x", {}));
    expect(exitCodeOf(err)).toBe(EXIT.denied);
  });

  it("help says the skill runs alone without tools; the token needs run", () => {
    expect(RUN_HELP).toBe("Runs the skill alone: its instructions are the system prompt; no tools are available.");
    expect(operationFor("skills run")).toBe("run");
  });

  it("reads the answer from chat_history when the server sends no output_text", () => {
    expect(runAnswer({ chat_history: [{ role: "user", content: "q" }, { role: "assistant", content: "a" }] })).toBe("a");
    expect(runAnswer({ chat_history: [{ type: "ai", content: [{ type: "text", text: "x" }, { type: "text", text: "y" }] }] })).toBe("xy");
    expect(runAnswer(undefined)).toBe("");
  });
});

describe("skills create (AC-13, AC-14, AC-14a)", () => {
  it("the short form becomes one base version; prints the sentence; -q only the id", async () => {
    const path = await file("s.yaml", "name: summarize\ndescription: Summarizes text\ninstructions: |\n  Summarize in 3 bullets.\ntags: [docs]\n");
    await createSkillCommand({ file: path });
    const post = writes()[0]!;
    expect(post.body).toEqual({ name: "summarize", description: "Summarizes text", versions: [{ name: "base", instructions: "Summarize in 3 bullets.\n", tags: [{ name: "docs" }] }] });
    expect(logs).toEqual([`Created skill 'summarize' (101), version base (100)`]);
    logs = [];
    resetContext();
    const { ctx } = await import("../src/context.js");
    ctx.quiet = true;
    await createSkillCommand({ file: await file("t.yaml", "name: other\ndescription: d\ninstructions: x\n") });
    expect(logs).toEqual(["103"]);
  });

  it("accepts the platform's create body unchanged", () => {
    const doc = { name: "a", description: "d", versions: [{ name: "base", instructions: "x", run_settings: { llm_settings: { model_name: "gpt-5" } } }] };
    expect(skillCreateBody(doc, "f")).toEqual({ name: "a", description: "d", versions: [{ name: "base", instructions: "x", run_settings: { llm_settings: { model_name: "gpt-5" } } }] });
  });

  it("a file that is not JSON or YAML → exit 2, nothing sent", async () => {
    const path = await file("bad.yaml", "name: a\n  description: [b\n");
    const err = await failure(createSkillCommand({ file: path }));
    expect(err?.message).toMatch(/bad\.yaml: not valid JSON or YAML \(line \d+: /);
    expect(exitCodeOf(err)).toBe(EXIT.usage);
    expect(calls).toEqual([]);
  });

  it("a name that breaks the rule → the platform's text, exit 6", async () => {
    const err = await failure(createSkillCommand({ file: await file("s.yaml", "name: Release Notes\ndescription: d\ninstructions: x\n") }));
    expect(err?.message).toContain("Name must be lowercase letters, digits and hyphens only");
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
  });

  it("a name another skill has: created, with a note on stderr", async () => {
    await createSkillCommand({ file: await file("s.yaml", "name: triage\ndescription: d\ninstructions: x\n") });
    expect(errors).toEqual(["Note: another skill is named 'triage' (43)"]);
    expect(w.skills.filter((s) => s.name === "triage")).toHaveLength(2);
  });

  it("a copy of a forked skill is not a fork: parent_* keys are left out of meta", () => {
    const body = skillCreateBody(
      { name: "copy", description: "d", version_details: { name: "v2", instructions: "x", meta: { parent_entity_id: 5, parent_project_id: 1, parent_version_id: 9, icon_meta: { url: "i" } } } },
      "f",
    );
    expect((body.versions as Array<Record<string, unknown>>)[0]!.meta).toEqual({ icon_meta: { url: "i" } });
  });

  it("takes the file `get -o yaml` prints: server fields dropped, version_details is the base version", async () => {
    await getSkillCommand("release-notes", { output: "yaml" });
    const doc = parse(out) as Record<string, unknown>;
    doc.name = "release-notes-copy";
    out = "";
    await createSkillCommand({ file: await file("copy.json", JSON.stringify(doc)) });
    const post = writes()[0]!;
    expect(post.body).toEqual({
      name: "release-notes-copy",
      description: "Writes release notes from a diff",
      versions: [
        {
          name: "base",
          instructions: "Write release notes from the diff.\nGroup by feature.",
          tags: [{ name: "release" }],
          run_settings: { llm_settings: { model_name: "gpt-5-mini", model_project_id: 1, temperature: null }, ignore_project_context: false },
          meta: {},
        },
      ],
    });
  });

  it("versions together with top-level instructions → exit 2", async () => {
    const err = await failure(createSkillCommand({ file: await file("s.yaml", "name: a\ndescription: d\ninstructions: x\nversions: [{instructions: y}]\n") }));
    expect(err?.message).toBe("Use either versions or instructions, not both");
    expect(exitCodeOf(err)).toBe(EXIT.usage);
    expect(calls).toEqual([]);
  });

  it("needs build; a viewer's 403 is exit 4", async () => {
    expect(operationFor("skills create")).toBe("build");
    for (const c of ["skills update", "skills edit", "skills delete", "skills version create", "skills version default"]) expect(operationFor(c)).toBe("build");
    for (const c of ["skills", "skills list", "skills get", "skills versions"]) expect(operationFor(c)).toBeUndefined();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Forbidden" }, { status: 403 })));
    const err = await failure(createSkillCommand({ file: await file("s.yaml", "name: a\ndescription: d\ninstructions: x\n") }));
    expect(exitCodeOf(err)).toBe(EXIT.denied);
  });
});

describe("skills update (AC-15…AC-18, AC-28)", () => {
  async function yamlOf(skill: string, extra: { skillVersion?: string } = {}) {
    out = "";
    await getSkillCommand(skill, { output: "yaml", ...extra });
    const text = out;
    out = "";
    return text;
  }

  it("round trip: get -o yaml then update -f → 'No changes', nothing sent", async () => {
    const path = await file("s.yaml", await yamlOf("release-notes"));
    calls = [];
    await updateSkillCommand("release-notes", { file: path });
    expect(errors).toEqual(["No changes"]);
    expect(writes()).toEqual([]);
  });

  it("sends only changed fields: description to the skill, instructions/tags/run_settings to the version", async () => {
    const doc = parse(await yamlOf("release-notes")) as Record<string, any>;
    doc.description = "Release notes, grouped";
    doc.version_details.instructions = "New text";
    doc.version_details.tags = [{ name: "release" }, { name: "docs" }];
    calls = [];
    await updateSkillCommand("release-notes", { file: await file("s.yaml", JSON.stringify(doc)) });
    expect(writes().map((c) => [c.method, c.path, c.body])).toEqual([
      ["PUT", `${BASE}/skill/prompt_lib/${P}/41`, { description: "Release notes, grouped" }],
      ["PUT", `${BASE}/skill/prompt_lib/${P}/41/52`, { version: { instructions: "New text", tags: [{ name: "release" }, { name: "docs" }] } }],
    ]);
    expect(logs).toEqual(["Updated release-notes/v2"]);
  });

  it("fields the file leaves out keep their value; a short file works", async () => {
    calls = [];
    await updateSkillCommand("release-notes", { file: await file("s.yaml", "version_details:\n  instructions: Only this\n") });
    expect(writes().map((c) => c.body)).toEqual([{ version: { instructions: "Only this" } }]);
    expect(w.skills[0]!.versions[1]!.tags).toEqual([{ id: 3, name: "release" }]);
  });

  it("run_settings: null clears them", async () => {
    calls = [];
    await updateSkillCommand("release-notes", { file: await file("s.yaml", "version_details:\n  run_settings: null\n") });
    expect(writes().map((c) => c.body)).toEqual([{ version: { run_settings: null } }]);
  });

  it("--dry-run prints a unified diff for the skill and the version, sends nothing", async () => {
    const doc = parse(await yamlOf("release-notes")) as Record<string, any>;
    doc.description = "Changed";
    doc.version_details.instructions = "Write release notes from the diff.\nGroup by component.";
    calls = [];
    await updateSkillCommand("release-notes", { file: await file("s.yaml", JSON.stringify(doc)), dryRun: true });
    expect(writes()).toEqual([]);
    expect(out).toContain("--- release-notes/v2 (EliteA)");
    expect(out).toContain("-description: Writes release notes from a diff");
    expect(out).toContain("+description: Changed");
    expect(out).toContain("Group by component.");
  });

  it("a published version → the platform's text and the new-version hint, exit 6", async () => {
    const path = await file("s.yaml", "version_details:\n  instructions: x\n");
    const err = await failure(updateSkillCommand("release-notes", { file: path, skillVersion: "base" }));
    expect(err?.message).toBe("Version id 51 is published and can not be updated\nCreate a new version with `elitea-cli skills version create`");
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
  });

  it("a file of another version → 'update does not rename versions', exit 6, nothing sent", async () => {
    const path = await file("s.yaml", await yamlOf("release-notes", { skillVersion: "base" }));
    calls = [];
    const err = await failure(updateSkillCommand("release-notes", { file: path }));
    expect(err?.message).toContain("update does not rename versions");
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(writes()).toEqual([]);
  });

  it("skill saved, version refused → 'Saved the description; the version was not saved: …', exit 6; a rerun saves the rest", async () => {
    w.refuseVersionPut = { status: 400, body: { error: "Skill instructions are 60000 characters long. Maximum allowed is 50000 characters." } };
    const path = await file("s.yaml", "description: New description\nversion_details:\n  instructions: too long\n");
    const err = await failure(updateSkillCommand("release-notes", { file: path }));
    expect(err?.message).toBe("Saved the description; the version was not saved: Skill instructions are 60000 characters long. Maximum allowed is 50000 characters.");
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(w.skills[0]!.description).toBe("New description");
    w.refuseVersionPut = undefined;
    calls = [];
    await updateSkillCommand("release-notes", { file: path });
    expect(writes().map((c) => c.body)).toEqual([{ version: { instructions: "too long" } }]);
  });

  it("changed on the server since the file was read: no terminal → exit 6, nothing sent; --yes overwrites; then 'No changes'", async () => {
    const doc = parse(await yamlOf("release-notes")) as Record<string, any>;
    // Someone saves the version in the UI after the file was written.
    w.skills[0]!.versions[1]!.instructions = "Changed in the UI";
    doc.version_details.instructions = "Mine";
    const path = await file("s.yaml", JSON.stringify(doc));
    calls = [];
    const err = await failure(updateSkillCommand("release-notes", { file: path }));
    expect(err?.message).toBe("release-notes/v2 was changed on the server since you opened it; nothing sent (--yes overwrites)");
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(writes()).toEqual([]);

    const { ctx } = await import("../src/context.js");
    ctx.yes = true;
    await updateSkillCommand("release-notes", { file: path });
    expect(w.skills[0]!.versions[1]!.instructions).toBe("Mine");
    ctx.yes = false;
    errors = [];
    await updateSkillCommand("release-notes", { file: path });
    expect(errors).toEqual(["No changes"]);
  });

  it("an old description in the file never undoes a newer one: changed since get → exit 6, nothing sent", async () => {
    const doc = parse(await yamlOf("release-notes")) as Record<string, any>;
    // Someone changes the description in the UI; the user edits only the instructions.
    w.skills[0]!.description = "Changed in the UI";
    doc.version_details.instructions = "Mine";
    calls = [];
    const err = await failure(updateSkillCommand("release-notes", { file: await file("s.yaml", JSON.stringify(doc)) }));
    expect(err?.message).toBe("release-notes/v2 was changed on the server since you opened it; nothing sent (--yes overwrites)");
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(writes()).toEqual([]);
    expect(w.skills[0]!.description).toBe("Changed in the UI");
  });

  it("a file without a description is not checked against it", async () => {
    w.skills[0]!.description = "Changed in the UI";
    await updateSkillCommand("release-notes", { file: await file("s.yaml", "version_details:\n  instructions: Mine\n") });
    expect(writes().map((c) => c.body)).toEqual([{ version: { instructions: "Mine" } }]);
  });

  it("in a terminal the conflict asks 'Overwrite?'; no → exit 6", async () => {
    tty(true);
    w.concurrentEdit = (s) => (s.versions[1]!.instructions = "Someone else");
    prompts.answers = [false];
    const err = await failure(updateSkillCommand("release-notes", { file: await file("s.yaml", "version_details:\n  instructions: Mine\n") }));
    expect(prompts.asked).toEqual(["release-notes/v2 was changed on the server since you opened it. Overwrite?"]);
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
  });
});

describe("skills edit (AC-19)", () => {
  const editor = (change: (text: string) => string) => async (path: string) => {
    await writeFile(path, change(await readFile(path, "utf8")));
    return 0;
  };

  it("needs a terminal", async () => {
    const err = await failure(editSkillCommand("release-notes", {}));
    expect(err?.message).toBe("edit needs a terminal; use skills update -f");
    expect(exitCodeOf(err)).toBe(EXIT.usage);
  });

  it("opens description, instructions as a block, tags and run_settings in a 0600 file and saves a change", async () => {
    tty(true);
    let seen = "";
    let mode = 0;
    await editSkillCommand("release-notes", {}, async (path) => {
      seen = await readFile(path, "utf8");
      mode = (await stat(path)).mode & 0o777;
      await writeFile(path, seen.replace("Group by feature.", "Group by area."));
      return 0;
    });
    expect(mode).toBe(0o600);
    expect(seen).toContain("description: Writes release notes from a diff");
    expect(seen).toMatch(/instructions: \|-?\n {2}Write release notes from the diff\.\n {2}Group by feature\./);
    expect(seen).toContain("tags:\n  - release");
    expect(seen).toContain("model_name: gpt-5-mini");
    expect(writes().map((c) => c.body)).toEqual([{ version: { instructions: "Write release notes from the diff.\nGroup by area." } }]);
    expect(logs).toEqual(["Updated release-notes/v2"]);
  });

  it("no change → 'No changes'", async () => {
    tty(true);
    await editSkillCommand("release-notes", {}, async () => 0);
    expect(errors).toEqual(["No changes"]);
    expect(writes()).toEqual([]);
  });

  it("a refusal asks 'Edit again?'; no → the temp file path, exit 6", async () => {
    tty(true);
    w.refuseVersionPut = { status: 400, body: { error: "Skill instructions are 60000 characters long. Maximum allowed is 50000 characters." } };
    prompts.answers = [false];
    const err = await failure(editSkillCommand("release-notes", {}, editor((t) => t.replace("Group by feature.", "x"))));
    expect(prompts.asked).toEqual(["Edit again?"]);
    expect(errors[0]).toBe("Skill instructions are 60000 characters long. Maximum allowed is 50000 characters.");
    expect(errors.some((e) => /Your edits are kept in .*release-notes-v2\.yaml/.test(e))).toBe(true);
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
  });

  it("yes reopens the editor with the same file and saves the fix", async () => {
    tty(true);
    w.refuseVersionPut = { status: 400, body: { error: "too long" } };
    prompts.answers = [true];
    let round = 0;
    await editSkillCommand("release-notes", {}, async (path) => {
      const text = await readFile(path, "utf8");
      if (round++ === 1) {
        expect(text).toContain("first try");
        w.refuseVersionPut = undefined;
      }
      await writeFile(path, text.replace(/Group by feature\.|first try/, round === 1 ? "first try" : "second try"));
      return 0;
    });
    expect(round).toBe(2);
    expect(w.skills[0]!.versions[1]!.instructions).toContain("second try");
  });

  it("a published version is not 'Edit again?': editing can't fix it; the edits are kept, exit 6", async () => {
    tty(true);
    const err = await failure(editSkillCommand("release-notes", { skillVersion: "base" }, editor((t) => t.replace("Group by feature.", "x"))));
    expect(prompts.asked).toEqual([]);
    expect(err?.message).toContain("Create a new version with `elitea-cli skills version create`");
    expect(errors.some((e) => /Your edits are kept in .*release-notes-base\.yaml/.test(e))).toBe(true);
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
  });
});

describe("skills version create / default (AC-20, AC-21)", () => {
  it("copies instructions, tags, run settings and files of the default version", async () => {
    await skillVersionCreateCommand("release-notes", "v3", {});
    const post = writes()[0]!;
    expect(post.path).toBe(`${BASE}/skill/prompt_lib/${P}/41`);
    expect(post.body).toEqual({
      name: "v3",
      instructions: "Write release notes from the diff.\nGroup by feature.",
      tags: [{ name: "release" }],
      meta: {},
      run_settings: { llm_settings: { model_name: "gpt-5-mini", model_project_id: 1 } },
      files_from_version_id: 52,
    });
    expect(logs).toEqual(["Created version 'v3' (100) of release-notes"]);
  });

  it("--from picks the source", async () => {
    await skillVersionCreateCommand("release-notes", "v3", { from: "base" });
    expect(writes()[0]!.body).toMatchObject({ files_from_version_id: 51 });
  });

  it("base or an existing name → the platform's text, exit 6", async () => {
    for (const [name, text] of [
      ["base", "Version name 'base' is reserved; use a different name"],
      ["v2", 'Version name "v2" already exists for skill 41'],
    ]) {
      const err = await failure(skillVersionCreateCommand("release-notes", name!, {}));
      expect(err?.message).toBe(text);
      expect(exitCodeOf(err)).toBe(EXIT.conflict);
    }
  });

  it("version default makes it the default; versions shows * on it", async () => {
    await skillVersionDefaultCommand("release-notes", "base", {});
    expect(writes()[0]!.body).toEqual({ version_id: 51 });
    expect(logs).toEqual(["Default version of release-notes: base (51)"]);
    logs = [];
    await skillVersionsCommand("release-notes", {});
    expect(logs[1]).toMatch(/^51\s+base\s+published\s+\*/);
  });
});

describe("skills delete (AC-22, AC-23)", () => {
  it("asks for the whole skill; --yes skips it; no terminal without --yes → exit 2", async () => {
    tty(true);
    prompts.answers = [true];
    await deleteSkillCommand("triage", {});
    expect(prompts.asked).toEqual(["Delete skill 'triage' (43) and all its versions? Agents that use it lose it."]);
    expect(logs).toEqual(["Deleted skill 'triage' (43)"]);
    tty(false);
    const err = await failure(deleteSkillCommand("code-style", {}));
    expect(exitCodeOf(err)).toBe(EXIT.usage);
    await deleteSkillCommand("code-style", { yes: true });
    expect(w.skills.map((s) => s.name)).toEqual(["release-notes"]);
  });

  it("a skill with a published version → the platform's text, exit 6", async () => {
    const err = await failure(deleteSkillCommand("release-notes", { yes: true }));
    expect(err?.message).toBe("Cannot delete a skill with published versions. Unpublish them first.");
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
  });

  it("one version: asks, deletes, and prints the new default after deleting the default", async () => {
    tty(true);
    prompts.answers = [true];
    await deleteSkillCommand("release-notes", { skillVersion: "v2" });
    expect(prompts.asked).toEqual(["Delete version 'v2' of skill 'release-notes'?"]);
    expect(calls.find((c) => c.method === "DELETE")!.query.get("version_id")).toBe("52");
    expect(logs).toEqual(["Deleted version 'v2' (52) of release-notes", "Default version is now base (51)"]);
  });

  it("refusals: only version (+ hint), published ('Unpublish it first'), attached (+ detach in the UI)", async () => {
    const only = await failure(deleteSkillCommand("triage", { skillVersion: "base", yes: true }));
    expect(only?.message).toBe("Cannot delete the only version of a skill. Delete the skill instead.\nTo delete the whole skill: elitea-cli skills delete 43");
    const published = await failure(deleteSkillCommand("release-notes", { skillVersion: "base", yes: true }));
    expect(published?.message).toBe("Cannot delete a published version. Unpublish it first.");
    w.skills[1]!.versions.push({ ...w.skills[1]!.versions[0]!, id: 62, name: "v2" });
    const attached = await failure(deleteSkillCommand("code-style", { skillVersion: "base", yes: true }));
    expect(attached?.message).toBe(
      "Skill version 61 is attached to 2 agent(s). Detach it from all agents before deleting.\nDetach it from those agents first (elitea-cli agents skills remove <agent> <skill>), then delete it again",
    );
    for (const err of [only, published, attached]) expect(exitCodeOf(err)).toBe(EXIT.conflict);
    // No --replace-with: that needs an API that lists a project skill's agents (AC-24, not done).
    expect(attached?.message).not.toContain("--replace-with");
  });
});

describe("errors", () => {
  it("CliError keeps its exit code", () => {
    expect(exitCodeOf(new CliError("x", EXIT.conflict))).toBe(EXIT.conflict);
  });
});
