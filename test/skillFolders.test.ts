import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parse as parseYaml, stringify } from "yaml";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import {
  agentSkillAddCommand,
  agentSkillRemoveCommand,
  createFromFolderCommand,
  exportCommand,
  importCommand,
  pullCommand,
  pushCommand,
  skillFilesCommand,
} from "../src/commands/skillFolders.js";
import { operationFor, resetContext } from "../src/context.js";
import { CliError, EXIT, exitCodeOf } from "../src/errors.js";
import { ignoreMatcher } from "../src/ignore.js";
import { ELITEA_PERMISSIONS, READ_COMMANDS, pluginFiles } from "../src/integrations/claudePlugin.js";
import { NAME_RULE, FRONTMATTER_RULE, badPathReason, dispositionFilename, parseSkillMd, planFiles, readSkillFolder } from "../src/skillFolder.js";
import { readZip, writeZip } from "../src/zip.js";
import { resolveSkillVersion } from "../src/commands/skills.js";

const BASE = "/api/v2/elitea_core";
const P = 4;
const ME = 7;
const sha = (d: Uint8Array | string) => createHash("sha256").update(d).digest("hex");

let dir: string;
let logs: string[];
let errors: string[];
let out: string;
let calls: Array<{ method: string; path: string }>;

interface SV {
  id: number;
  name: string;
  status: string;
  instructions: string;
  files: Map<string, Buffer>;
}
interface SK {
  id: number;
  name: string;
  description: string;
  versions: SV[];
}

/** A fake EliteA that imports, exports and stores skill files as elitea_core does. */
function world() {
  const v = (id: number, name: string, status = "draft", files: Record<string, string | Buffer> = {}): SV => ({
    id,
    name,
    status,
    instructions: "Write release notes.\nGroup by feature.",
    files: new Map(Object.entries(files).map(([k, d]) => [k, Buffer.from(d)])),
  });
  return {
    skills: [
      { id: 41, name: "release-notes", description: "Writes release notes", versions: [v(51, "base", "published", { "templates/notes.md": "# Notes\n" }), v(52, "v2", "draft", { "templates/notes.md": "# Notes\n", "old.txt": "old" })] },
      { id: 42, name: "code-style", description: "Checks style", versions: [v(61, "base")] },
    ] as SK[],
    agents: [
      { id: 10, name: "Release bot", agent_type: "openai", versions: [{ id: 100, name: "base", status: "draft" }, { id: 101, name: "live", status: "published" }] },
      { id: 11, name: "Flow", agent_type: "pipeline", versions: [{ id: 110, name: "base", status: "draft" }] },
    ],
    /** agent version id → [{skill_id, version_id}] */
    attached: new Map<number, Array<{ skill_id: number; version_id: number }>>([[100, [{ skill_id: 42, version_id: 61 }]]]),
    nextId: 200,
    maxSkills: 50,
    maxFileBytes: 10 * 1024 * 1024,
    /** Refuse the PUT of this path once (status, error). */
    refuseFile: undefined as undefined | { path: string; status: number; error: string },
  };
}
let w: ReturnType<typeof world>;

const findSkill = (id: string | number) => w.skills.find((s) => String(s.id) === String(id));

function skillJson(s: SK, versionId?: number) {
  const chosen = s.versions.find((x) => x.id === versionId) ?? s.versions.find((x) => x.name === "base") ?? s.versions[0]!;
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    versions: s.versions.map((x) => ({ id: x.id, name: x.name, status: x.status })),
    version_details: { id: chosen.id, name: chosen.name, status: chosen.status, instructions: chosen.instructions, tags: [], run_settings: null, meta: {} },
    default_version_id: null,
    meta: {},
  };
}

/** skill_to_md: frontmatter (name, description, metadata.elitea-version unless base), a blank line, the instructions. */
function exportMd(s: SK, v: SV): string {
  const fm: Record<string, unknown> = { name: s.name, description: s.description };
  if (v.name !== "base") fm.metadata = { "elitea-version": v.name };
  return `---\n${stringify(fm)}---\n\n${v.instructions}`;
}

function filesJson(v: SV) {
  return [...v.files].map(([path, d]) => ({ path, size: d.length, sha256: sha(d), content_type: "text/plain", is_text: !d.includes(0) }));
}

/** read_skill_zip + import: one SKILL.md at the root or in one folder; refused files leave nothing. */
function importZip(data: Buffer, filename: string) {
  if (!/\.(md|zip|skill)$/i.test(filename)) return { status: 400, body: { error: "Invalid file extension. Skill import only accepts .md, .zip or .skill files." } };
  let md: string;
  const files = new Map<string, Buffer>();
  if (/\.md$/i.test(filename)) md = data.toString("utf8");
  else {
    const entries = readZip(data);
    if (entries.some((e) => e.path.endsWith(".claude-plugin/plugin.json"))) {
      // A plugin: every skills/<x>/SKILL.md becomes a skill.
      const created = entries
        .filter((e) => /^skills\/[^/]+\/SKILL\.md$/.test(e.path))
        .map((e) => importOne(Buffer.from(e.data).toString("utf8"), new Map()));
      return { status: 201, body: { skills: created.map((s) => skillJson(s)) } };
    }
    const mdEntry = entries.find((e) => /^([^/]+\/)?SKILL\.md$/.test(e.path))!;
    const root = mdEntry.path.slice(0, -"SKILL.md".length);
    md = Buffer.from(mdEntry.data).toString("utf8");
    for (const e of entries) if (e !== mdEntry) files.set(e.path.slice(root.length), Buffer.from(e.data));
    for (const [path, d] of files) {
      if (d.length > w.maxFileBytes) return { status: 400, body: { error: `'${path}' is ${(d.length / 1048576).toFixed(1)} MB; a skill file can be at most ${(w.maxFileBytes / 1048576).toFixed(1)} MB` } };
    }
  }
  return { status: 201, body: skillJson(importOne(md, files)) };
}

function importOne(md: string, files: Map<string, Buffer>): SK {
  const parts = md.replace(/\r\n/g, "\n").trim().split("---");
  const fm = parseYaml(parts[1]!) as { name: string; description: string };
  const s: SK = { id: w.nextId++, name: fm.name, description: fm.description, versions: [{ id: w.nextId++, name: "base", status: "draft", instructions: parts.slice(2).join("---").trim(), files }] };
  w.skills.push(s);
  return s;
}

function serve() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const path = decodeURI(url.pathname);
      calls.push({ method, path });
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      const form = init?.body instanceof FormData ? init.body : undefined;
      const json = (data: unknown, status = 200) => Response.json(data, { status });
      let m: RegExpMatchArray | null;

      if (path === "/api/v2/auth/user/") return json({ id: ME, name: "Ada", email: "ada@a.test", personal_project_id: 99 });
      if (path === `${BASE}/skills/prompt_lib/${P}` && method === "GET") {
        const q = url.searchParams.get("query");
        const rows = w.skills.filter((s) => !q || s.name.includes(q)).map((s) => ({ id: s.id, name: s.name, description: s.description }));
        return json({ total: rows.length, rows });
      }
      if (path === `${BASE}/skills_limits/prompt_lib/${P}`) return json({ max_skills_per_agent: w.maxSkills, max_file_bytes: w.maxFileBytes });
      if (path === `${BASE}/skill_import/prompt_lib/${P}` && method === "POST") {
        const file = form!.get("file") as File;
        const r = importZip(Buffer.from(await file.arrayBuffer()), file.name);
        return json(r.body, r.status);
      }
      if ((m = path.match(new RegExp(`^${BASE}/skill_export/prompt_lib/${P}/(\\d+)(?:/(\\d+))?$`)))) {
        const s = findSkill(m[1]!)!;
        const v = s.versions.find((x) => String(x.id) === m![2]) ?? s.versions[0]!;
        const md = exportMd(s, v);
        const stem = v.name === "base" ? s.name : `${s.name}.${v.name}`;
        if (v.files.size === 0) return new Response(md, { headers: { "content-type": "text/markdown", "content-disposition": `attachment; filename="${stem}.md"; filename*=UTF-8''${stem}.md` } });
        const zip = writeZip([{ path: `${s.name}/SKILL.md`, data: Buffer.from(md) }, ...[...v.files].map(([p, d]) => ({ path: `${s.name}/${p}`, data: d }))]);
        return new Response(new Uint8Array(zip), { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${stem}.zip"; filename*=UTF-8''${stem}.zip` } });
      }
      if ((m = path.match(new RegExp(`^${BASE}/skill_files/prompt_lib/${P}/(\\d+)/(\\d+)$`)))) {
        const v = findSkill(m[1]!)!.versions.find((x) => String(x.id) === m![2])!;
        return json({ files: filesJson(v) });
      }
      if ((m = path.match(new RegExp(`^${BASE}/skill_file/prompt_lib/${P}/(\\d+)/(\\d+)/(.+)$`)))) {
        const v = findSkill(m[1]!)!.versions.find((x) => String(x.id) === m![2])!;
        const filePath = m[3]!;
        if (method !== "GET" && (v.status === "published" || v.status === "embedded")) return json({ error: `Version id ${v.id} is ${v.status} and can not be updated` }, 400);
        if (method === "PUT") {
          if (w.refuseFile?.path === filePath) {
            const r = w.refuseFile;
            w.refuseFile = undefined;
            return json({ error: r.error }, r.status);
          }
          const d = Buffer.from(await (form!.get("file") as File).arrayBuffer());
          v.files.set(filePath, d);
          return json({ path: filePath, size: d.length, sha256: sha(d) });
        }
        if (method === "DELETE") {
          v.files.delete(filePath);
          return new Response(null, { status: 204 });
        }
        return new Response(new Uint8Array(v.files.get(filePath) ?? Buffer.alloc(0)), { status: v.files.has(filePath) ? 200 : 404 });
      }
      if ((m = path.match(new RegExp(`^${BASE}/skill/prompt_lib/${P}/(\\d+)(?:/(\\d+))?$`)))) {
        const s = findSkill(m[1]!);
        if (!s) return json({ error: "Skill not found" }, 404);
        const v = m[2] ? s.versions.find((x) => String(x.id) === m![2]) : undefined;
        if (method === "GET") return json(skillJson(s, v?.id));
        if (method === "PUT" && !v) {
          s.description = String(body!.description);
          return json(skillJson(s));
        }
        if (method === "PUT" && v) {
          if (v.status === "published") return json({ error: `Version id ${v.id} is published and can not be updated` }, 400);
          v.instructions = String((body!.version as Record<string, unknown>).instructions);
          return json(skillJson(s, v.id).version_details);
        }
        if (method === "DELETE") {
          w.skills = w.skills.filter((x) => x !== s);
          return new Response(null, { status: 204 });
        }
        if (method === "PATCH") {
          const agentVersion = w.agents.flatMap((a) => a.versions).find((x) => x.id === body!.entity_version_id)!;
          if (agentVersion.status === "published") return json({ error: `Agent version ${agentVersion.id} is published and can not be updated` }, 409);
          const list = w.attached.get(agentVersion.id) ?? [];
          if (body!.has_relation) {
            if (list.length >= w.maxSkills) return json({ error: `Agent version ${agentVersion.id} already has ${list.length} skills attached. Maximum allowed is ${w.maxSkills}.` }, 400);
            if (list.some((x) => x.skill_id === s.id)) return json({ error: `Skill ${s.id} is already attached to agent version ${agentVersion.id}` }, 409);
            list.push({ skill_id: s.id, version_id: Number(body!.skill_version_id) });
            w.attached.set(agentVersion.id, list);
            return json({ skill_id: s.id }, 201);
          }
          if (!list.some((x) => x.skill_id === s.id)) return json({ error: `Skill ${s.id} is not attached to agent version ${agentVersion.id}` }, 404);
          w.attached.set(agentVersion.id, list.filter((x) => x.skill_id !== s.id));
          return json({ ok: true });
        }
      }
      if (path === `${BASE}/applications/prompt_lib/${P}`) return json({ total: w.agents.length, rows: w.agents.map(({ versions, ...a }) => a) });
      if ((m = path.match(new RegExp(`^${BASE}/application/prompt_lib/${P}/(\\d+)$`)))) {
        const a = w.agents.find((x) => String(x.id) === m![1])!;
        return json({ ...a, version_details: { id: a.versions[0]!.id, name: a.versions[0]!.name } });
      }
      if ((m = path.match(new RegExp(`^${BASE}/application_skills/prompt_lib/${P}/(\\d+)$`)))) {
        const list = w.attached.get(Number(m[1])) ?? [];
        return json({
          skills: list.map((x) => ({ name: findSkill(x.skill_id)!.name, skill_id: x.skill_id, version_id: x.version_id, version_name: "base" })),
          max_skills: w.maxSkills,
        });
      }
      return new Response("unexpected", { status: 500 });
    }),
  );
}

const writes = () => calls.filter((c) => c.method !== "GET");
const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as Error);

async function makeFolder(name: string, files: Record<string, string | Buffer>): Promise<string> {
  const root = join(dir, name);
  for (const [path, data] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), data);
  }
  return root;
}

const skillMd = (name = "release-notes", body = "Write release notes.\nGroup by feature.", description = "Writes release notes") => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]), Buffer.alloc(2048, 7)]);

beforeEach(async () => {
  resetContext();
  dir = await mkdtemp(join(tmpdir(), "elitea-cli-skillfolders-"));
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
    out += String(chunk);
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe("zip", () => {
  it("round-trips bytes and paths, stored and deflated", () => {
    const entries = [
      { path: "a/SKILL.md", data: Buffer.from("---\nname: a\n---\n" + "x".repeat(5000)) },
      { path: "a/bin.png", data: PNG },
      { path: "a/ünïcode/ф.txt", data: Buffer.from("привіт") },
      { path: "a/empty", data: Buffer.alloc(0) },
    ];
    const back = readZip(writeZip(entries));
    expect(back.map((e) => e.path)).toEqual(entries.map((e) => e.path));
    back.forEach((e, i) => expect(sha(e.data)).toBe(sha(entries[i]!.data)));
  });

  it("is read by Python's zipfile, as EliteA reads it (skipped without python3)", async () => {
    let python = true;
    try {
      execFileSync("python3", ["-V"], { stdio: "ignore" });
    } catch {
      python = false;
    }
    if (!python) return;
    const zip = writeZip([{ path: "s/SKILL.md", data: Buffer.from("hello") }, { path: "s/ф/y.bin", data: PNG }]);
    const file = join(dir, "t.zip");
    await writeFile(file, zip);
    const script = "import sys,zipfile,hashlib\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nfor i in z.infolist(): print(i.filename, hashlib.sha256(z.read(i)).hexdigest())";
    const listing = execFileSync("python3", ["-I", "-c", script, file], { encoding: "utf8" });
    expect(listing.trim().split("\n")).toEqual([`s/SKILL.md ${sha("hello")}`, `s/ф/y.bin ${sha(PNG)}`]);
  });

  it("reads a ZIP written by Python's zipfile (what skill_export sends)", async () => {
    let python = true;
    try {
      execFileSync("python3", ["-V"], { stdio: "ignore" });
    } catch {
      python = false;
    }
    if (!python) return;
    const file = join(dir, "py.zip");
    const script =
      "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED) as z:\n" +
      " i=zipfile.ZipInfo('s/SKILL.md',date_time=(1980,1,1,0,0,0)); i.compress_type=zipfile.ZIP_DEFLATED; z.writestr(i,'---\\nname: s\\n---\\n'+'x'*3000)\n" +
      " z.writestr('s/a/b.bin', bytes(range(256))*10)";
    execFileSync("python3", ["-I", "-c", script, file]);
    const entries = readZip(await readFile(file));
    expect(entries.map((e) => e.path)).toEqual(["s/SKILL.md", "s/a/b.bin"]);
    expect(entries[1]!.data.length).toBe(2560);
  });
});

describe(".eliteaignore", () => {
  it("follows gitignore rules", () => {
    const ignored = ignoreMatcher("# comment\n*.log\n/build/\ndocs/**/draft.md\n!keep.log\nsecret?.txt\n");
    expect(ignored("a.log", false)).toBe(true);
    expect(ignored("x/b.log", false)).toBe(true);
    expect(ignored("keep.log", false)).toBe(false);
    expect(ignored("build", true)).toBe(true);
    expect(ignored("x/build", true)).toBe(false);
    expect(ignored("build", false)).toBe(false);
    expect(ignored("docs/a/b/draft.md", false)).toBe(true);
    expect(ignored("docs/draft.md", false)).toBe(true);
    expect(ignored("secret1.txt", false)).toBe(true);
    expect(ignored("readme.md", false)).toBe(false);
  });
});

describe("folder rules", () => {
  it("SKILL.md frontmatter (AC-6a) and name rule (AC-6b)", () => {
    expect(() => parseSkillMd("no frontmatter")).toThrow(FRONTMATTER_RULE);
    expect(() => parseSkillMd("---\nname: a\n---\nbody")).toThrow(FRONTMATTER_RULE);
    expect(parseSkillMd("---\nname: a\ndescription: d\n---\n\nBody\n").body).toBe("Body");
  });

  it("refused paths (AC-6c)", () => {
    expect(badPathReason("a/../b")).toBeDefined();
    expect(badPathReason("a\\b")).toBeDefined();
    expect(badPathReason("a\0b")).toBeDefined();
    expect(badPathReason("x".repeat(1025))).toMatch(/1024/);
    expect(badPathReason(Array(17).fill("d").join("/"))).toMatch(/16/);
    expect(badPathReason("scripts/run.py")).toBeUndefined();
  });

  it("skips .git, .DS_Store, __MACOSX, .eliteaignore paths and symlinks (AC-6e, AC-7)", async () => {
    const root = await makeFolder("s", {
      "SKILL.md": skillMd(),
      "notes.md": "n",
      ".git/config": "x",
      ".DS_Store": "x",
      "__MACOSX/a": "x",
      ".eliteaignore": "*.log\ntmp/\n",
      "debug.log": "x",
      "tmp/a.txt": "x",
      "scripts/run.py": "print(1)",
    });
    await symlink(join(root, "notes.md"), join(root, "link.md"));
    const folder = await readSkillFolder(root);
    expect(folder.files.map((f) => f.path)).toEqual(["notes.md", "scripts/run.py"]);
    expect(folder.skippedLinks).toEqual(["link.md"]);
  });

  it("plans files by sha256", () => {
    const local = [
      { path: "a", size: 1, sha256: "1", data: Buffer.from("a") },
      { path: "b", size: 1, sha256: "2", data: Buffer.from("b") },
      { path: "c", size: 1, sha256: "3", data: Buffer.from("c") },
    ];
    const plan = planFiles(local, [{ path: "b", size: 1, sha256: "2" }, { path: "c", size: 1, sha256: "x" }, { path: "z", size: 1, sha256: "9" }]);
    expect([plan.added, plan.changed, plan.unchanged].map((l) => l.map((f) => f.path))).toEqual([["a"], ["c"], ["b"]]);
    expect(plan.onlyRemote.map((f) => f.path)).toEqual(["z"]);
  });

  it("reads Content-Disposition as the platform writes it", () => {
    expect(dispositionFilename(`attachment; filename="r?.zip"; filename*=UTF-8''%D1%80.zip`)).toBe("р.zip");
    expect(dispositionFilename(`attachment; filename="../x.md"`)).toBe("x.md");
    expect(dispositionFilename(null)).toBeUndefined();
  });

  it("a --skill-version that is one version's id and another's name is ambiguous (exit 5)", () => {
    const details = { id: 1, name: "s", description: "", versions: [{ id: 3, name: "base" }, { id: 4, name: "3" }] };
    const err = (() => {
      try {
        resolveSkillVersion(details, "3");
      } catch (e) {
        return e as CliError;
      }
    })();
    expect(err?.exitCode).toBe(EXIT.notFound);
    expect(err?.message).toContain("base (id 3)");
    expect(err?.message).toContain("3 (id 4)");
  });
});

describe("skills files (AC-3)", () => {
  it("lists PATH SIZE TEXT SHA256 (12 chars), full sha in JSON", async () => {
    await skillFilesCommand("release-notes", { skillVersion: "v2" });
    expect(logs[0]).toMatch(/^PATH\s+SIZE\s+TEXT\s+SHA256/);
    expect(logs.join("\n")).toContain(sha("old").slice(0, 12));
    expect(logs.join("\n")).not.toContain(sha("old"));
    logs = [];
    await skillFilesCommand("release-notes", { skillVersion: "v2", output: "json" });
    expect(JSON.parse(logs.join("\n")).map((f: { sha256: string }) => f.sha256)).toContain(sha("old"));
  });
});

describe("skills create <folder>", () => {
  it("creates the skill with every file in one import (AC-4) and `files` lists the same paths and sizes", async () => {
    const root = await makeFolder("release-notes", { "SKILL.md": skillMd("release-notes-v3"), "templates/notes.md": "# T\n", "logo.png": PNG, "scripts/run.py": "print(1)\n" });
    await createFromFolderCommand(root, {});
    expect(writes().map((c) => c.path)).toEqual([`${BASE}/skill_import/prompt_lib/${P}`]);
    const created = w.skills.at(-1)!;
    expect(logs).toEqual([`Created skill 'release-notes-v3' (${created.id}) with 3 files`]);
    expect(created.versions[0]!.instructions).toBe("Write release notes.\nGroup by feature.");
    expect(sha(created.versions[0]!.files.get("logo.png")!)).toBe(sha(PNG));
    logs = [];
    await skillFilesCommand(String(created.id), { output: "json" });
    expect(JSON.parse(logs.join("\n")).map((f: { path: string; size: number }) => [f.path, f.size]).sort()).toEqual(
      [["logo.png", PNG.length], ["scripts/run.py", 9], ["templates/notes.md", 4]].sort(),
    );
  });

  it("only SKILL.md → 0 files", async () => {
    const root = await makeFolder("solo", { "SKILL.md": skillMd("solo") });
    await createFromFolderCommand(root, {});
    expect(logs[0]).toMatch(/with 0 files$/);
  });

  it("a refused file leaves nothing and names the file, exit 6 (AC-5, AC-6d)", async () => {
    w.maxFileBytes = 1000;
    const root = await makeFolder("big", { "SKILL.md": skillMd("big"), "big.bin": Buffer.alloc(2000) });
    const before = w.skills.length;
    const err = await failure(createFromFolderCommand(root, {}));
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(err?.message).toContain("'big.bin'");
    expect(w.skills.length).toBe(before);
  });

  it("checks the folder before sending anything (AC-6, AC-6a, AC-6b, AC-6c)", async () => {
    const none = await makeFolder("empty", { "x.txt": "x" });
    expect((await failure(createFromFolderCommand(none, {})))?.message).toBe(`${none} has no SKILL.md`);
    const nofm = await makeFolder("nofm", { "SKILL.md": "---\nname: a\n---\nbody" });
    expect((await failure(createFromFolderCommand(nofm, {})))?.message).toBe(FRONTMATTER_RULE);
    const bad = await makeFolder("bad", { "SKILL.md": skillMd("my-claude-skill") });
    const err = await failure(createFromFolderCommand(bad, {}));
    expect(err?.message).toBe(NAME_RULE);
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    const deep = await makeFolder("deep", { "SKILL.md": skillMd("deep"), [`${Array(17).fill("d").join("/")}/f.txt`]: "x" });
    expect((await failure(createFromFolderCommand(deep, {})))?.message).toMatch(/: not allowed as a skill file path/);
    expect(calls).toEqual([]);
  });

  it("--dry-run lists name, description and files and sends nothing (AC-7a)", async () => {
    const root = await makeFolder("dry", { "SKILL.md": skillMd("dry"), "a.txt": "a" });
    await createFromFolderCommand(root, { dryRun: true });
    expect(logs.join("\n")).toContain("Would create skill 'dry' with 1 file");
    expect(logs.join("\n")).toContain("a.txt");
    expect(calls).toEqual([]);
  });

  it("an existing name still creates and notes the push command (AC-8)", async () => {
    const root = await makeFolder("dup", { "SKILL.md": skillMd("code-style") });
    await createFromFolderCommand(root, {});
    expect(errors).toContain(`Note: another skill is named 'code-style' (42). To update it instead: elitea-cli skills push 42 ${root}`);
    expect(w.skills.filter((s) => s.name === "code-style")).toHaveLength(2);
  });
});

describe("skills pull / push", () => {
  it("pull writes SKILL.md and every file byte for byte (AC-9); push right after → No changes (AC-25)", async () => {
    w.skills[0]!.versions[1]!.files.set("logo.png", PNG);
    const target = join(dir, "pulled");
    await pullCommand("release-notes", target, { skillVersion: "v2" });
    expect(sha(await readFile(join(target, "logo.png")))).toBe(sha(PNG));
    expect(await readFile(join(target, "old.txt"), "utf8")).toBe("old");
    const md = await readFile(join(target, "SKILL.md"), "utf8");
    expect(md).toContain("elitea-version: v2");
    calls = [];
    await pushCommand("release-notes", target, { skillVersion: "v2" });
    expect(errors).toContain("No changes");
    expect(writes()).toEqual([]);
  });

  it("a folder that is not empty needs --force (AC-9a); .git alone is fine; other files stay", async () => {
    const target = await makeFolder("existing", { "mine.txt": "keep", ".git/HEAD": "x" });
    const err = await failure(pullCommand("release-notes", target, { skillVersion: "v2" }));
    expect(err?.message).toBe(`${target} is not empty; use --force`);
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    await pullCommand("release-notes", target, { skillVersion: "v2", force: true });
    expect(await readFile(join(target, "mine.txt"), "utf8")).toBe("keep");
    const gitOnly = await makeFolder("gitonly", { ".git/HEAD": "x" });
    await pullCommand("release-notes", gitOnly, { skillVersion: "v2" });
    expect((await readdir(gitOnly)).sort()).toEqual([".git", "SKILL.md", "old.txt", "templates"]);
  });

  it("a skill without files pulls as SKILL.md only", async () => {
    const target = join(dir, "cs");
    await pullCommand("code-style", target, {});
    expect(await readdir(target)).toEqual(["SKILL.md"]);
  });

  it("push uploads new and changed files and the instructions (AC-10); a second push → No changes", async () => {
    const target = join(dir, "work");
    await pullCommand("release-notes", target, { skillVersion: "v2" });
    await writeFile(join(target, "templates/notes.md"), "# Notes v2\n");
    await writeFile(join(target, "new.txt"), "new");
    const md = await readFile(join(target, "SKILL.md"), "utf8");
    await writeFile(join(target, "SKILL.md"), md.replace("Group by feature.", "Group by area."));
    logs = [];
    await pushCommand("release-notes", target, { skillVersion: "v2" });
    expect(logs).toEqual(["Pushed: 1 added, 1 changed, 1 unchanged; instructions updated"]);
    const v2 = w.skills[0]!.versions[1]!;
    expect(v2.instructions).toBe("Write release notes.\nGroup by area.");
    expect(v2.files.get("new.txt")!.toString()).toBe("new");
    errors = [];
    calls = [];
    await pushCommand("release-notes", target, { skillVersion: "v2" });
    expect(errors).toContain("No changes");
    expect(writes()).toEqual([]);
  });

  it("files only on EliteA are kept and listed; --delete removes them (AC-11)", async () => {
    const target = join(dir, "del");
    await pullCommand("release-notes", target, { skillVersion: "v2" });
    await rm(join(target, "old.txt"));
    await pushCommand("release-notes", target, { skillVersion: "v2" });
    expect(errors).toContain("Only on ELITEA: old.txt (use --delete to remove)");
    expect(w.skills[0]!.versions[1]!.files.has("old.txt")).toBe(true);
    await pushCommand("release-notes", target, { skillVersion: "v2", delete: true });
    expect(w.skills[0]!.versions[1]!.files.has("old.txt")).toBe(false);
  });

  it("a published version → exit 6, nothing sent (AC-12)", async () => {
    const root = await makeFolder("pub", { "SKILL.md": skillMd(), "x.txt": "x" });
    calls = [];
    const err = await failure(pushCommand("release-notes", root, { skillVersion: "base" }));
    expect(err?.message).toBe("Version 'base' is published and can't change. Create a draft: elitea-cli skills version create release-notes <new name>");
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(writes()).toEqual([]);
  });

  it("SKILL.md naming another skill → exit 6, nothing sent (AC-13)", async () => {
    const root = await makeFolder("other", { "SKILL.md": skillMd("code-style") });
    const err = await failure(pushCommand("release-notes", root, { skillVersion: "v2" }));
    expect(err?.message).toBe("SKILL.md names 'code-style' but you are pushing to 'release-notes'");
    expect(writes()).toEqual([]);
  });

  it("a push that fails part-way says what was applied; running it again finishes (AC-14, AC-14a)", async () => {
    const root = await makeFolder("partial", { "SKILL.md": skillMd(), "a.txt": "a", "b.txt": "b", "templates/notes.md": "# Notes\n" });
    w.refuseFile = { path: "b.txt", status: 409, error: "'b.txt' already exists in skill version 52" };
    const err = await failure(pushCommand("release-notes", root, { skillVersion: "v2" }));
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(err?.message).toContain("Push stopped at b.txt: 'b.txt' already exists in skill version 52\nTry again");
    expect(err?.message).toContain("Applied: a.txt");
    expect(err?.message).toContain("Not applied: b.txt");
    logs = [];
    await pushCommand("release-notes", root, { skillVersion: "v2" });
    expect(logs).toEqual(["Pushed: 1 added, 0 changed, 2 unchanged"]);
  });

  it("--dry-run lists everything and sends nothing (AC-15)", async () => {
    const root = await makeFolder("dry", { "SKILL.md": skillMd(), "a.txt": "a", "templates/notes.md": "# changed\n" });
    calls = [];
    await pushCommand("release-notes", root, { skillVersion: "v2", dryRun: true, output: "json" });
    expect(JSON.parse(logs.join("\n"))).toMatchObject({ added: ["a.txt"], changed: ["templates/notes.md"], unchanged: [], only_on_elitea: ["old.txt"] });
    expect(writes()).toEqual([]);
  });
});

describe("skills export / import", () => {
  it("export saves the platform's file under its own name, never overwriting without --force (AC-17)", async () => {
    const cwd = process.cwd();
    process.chdir(dir);
    onTestFinished(() => process.chdir(cwd));
    await exportCommand("release-notes", { skillVersion: "v2" });
    const path = join(process.cwd(), "release-notes.v2.zip");
    expect(readZip(await readFile(path)).map((e) => e.path)).toContain("release-notes/SKILL.md");
    const err = await failure(exportCommand("release-notes", { skillVersion: "v2" }));
    expect(err?.message).toBe(`${path} already exists; use --force to replace it`);
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    await exportCommand("code-style", { out: join(dir, "cs.md") });
    expect(await readFile(join(dir, "cs.md"), "utf8")).toMatch(/^---\nname: code-style/);
  });

  it("import accepts .md/.zip/.skill (others exit 2) and notes an existing name (AC-18)", async () => {
    const bad = join(dir, "s.txt");
    await writeFile(bad, "x");
    const err = await failure(importCommand(bad, {}));
    expect(exitCodeOf(err)).toBe(EXIT.usage);
    expect(err?.message).toBe("Invalid file extension. Skill import only accepts .md, .zip or .skill files.");
    const md = join(dir, "cs.md");
    await writeFile(md, skillMd("code-style"));
    await importCommand(md, {});
    expect(errors).toContain("Note: a skill named 'code-style' already exists (42); this created another one");
    expect(logs[0]).toMatch(/^Imported skill 'code-style' \(\d+\)$/);
  });

  it("a Claude plugin ZIP prints each created skill", async () => {
    const zip = writeZip([
      { path: ".claude-plugin/plugin.json", data: Buffer.from("{}") },
      { path: "skills/one/SKILL.md", data: Buffer.from(skillMd("one")) },
      { path: "skills/two/SKILL.md", data: Buffer.from(skillMd("two")) },
    ]);
    const file = join(dir, "plugin.zip");
    await writeFile(file, zip);
    await importCommand(file, {});
    expect(logs.map((l) => l.replace(/\(\d+\)/, "(N)"))).toEqual(["Imported skill 'one' (N)", "Imported skill 'two' (N)"]);
  });

  it("created, exported and imported elsewhere: same files and instructions (AC-25a)", async () => {
    const root = await makeFolder("trip", { "SKILL.md": skillMd("trip", "Do the thing.\n\nCarefully."), "a/b.bin": PNG });
    await createFromFolderCommand(root, {});
    const created = w.skills.at(-1)!;
    await exportCommand(String(created.id), { out: join(dir, "trip.zip") });
    await importCommand(join(dir, "trip.zip"), {});
    const again = w.skills.at(-1)!;
    expect(again.id).not.toBe(created.id);
    expect(again.versions[0]!.instructions).toBe(created.versions[0]!.instructions);
    expect(sha(again.versions[0]!.files.get("a/b.bin")!)).toBe(sha(PNG));
  });
});

describe("agents skills add / remove", () => {
  it("attaches (AC-20); already attached → exit 0", async () => {
    await agentSkillAddCommand("Release bot", "release-notes", { skillVersion: "v2" });
    expect(logs).toEqual(["Attached release-notes (v2) to Release bot/base"]);
    expect(w.attached.get(100)).toContainEqual({ skill_id: 41, version_id: 52 });
    logs = [];
    calls = [];
    await agentSkillAddCommand("Release bot", "release-notes", {});
    expect(logs).toEqual(["Already attached"]);
    expect(writes()).toEqual([]);
  });

  it("a published agent version → the platform's 409, exit 6", async () => {
    const err = await failure(agentSkillAddCommand("Release bot", "release-notes", { agentVersion: "live" }));
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(err?.message).toContain("Agent version 101 is published and can not be updated");
  });

  it("over the cap → exit 7, from skills limits before attaching", async () => {
    w.maxSkills = 1;
    calls = [];
    const err = await failure(agentSkillAddCommand("Release bot", "release-notes", {}));
    expect(err?.message).toBe("Release bot already has 1 skills (the project limit)");
    expect(exitCodeOf(err)).toBe(EXIT.limit);
    expect(writes()).toEqual([]);
  });

  it("detaches (AC-21); not attached → exit 5; pipelines → exit 2", async () => {
    await agentSkillRemoveCommand("Release bot", "code-style", {});
    expect(logs).toEqual(["Detached code-style from Release bot/base"]);
    const err = await failure(agentSkillRemoveCommand("Release bot", "code-style", {}));
    expect(exitCodeOf(err)).toBe(EXIT.notFound);
    expect(err?.message).toBe("code-style is not attached to Release bot/base");
    const pipe = await failure(agentSkillAddCommand("Flow", "code-style", {}));
    expect(exitCodeOf(pipe)).toBe(EXIT.usage);
    expect(pipe?.message).toMatch(/^Skills attach to agents only/);
  });
});

describe("Claude plugin and scoped tokens (AC-23, AC-24, AC-24a)", () => {
  it("skills files runs unasked; pull, push, import, export and agents skills ask", () => {
    const { allow, ask } = ELITEA_PERMISSIONS;
    expect(allow).toContain("Bash(elitea-cli skills files:*)");
    for (const cmd of ["skills pull", "skills push", "skills import", "skills export", "agents skills"]) expect(ask).toContain(`Bash(elitea-cli ${cmd}:*)`);
    // `skills create` (folder or file) already asks.
    expect(ask).toContain("Bash(elitea-cli skills create:*)");
    for (const rule of ask) {
      const prefix = rule.slice("Bash(elitea-cli ".length, -":*)".length);
      expect(READ_COMMANDS.filter((c) => c === prefix || c.startsWith(`${prefix} `))).toEqual([]);
    }
    const skill = pluginFiles()["skills/elitea/SKILL.md"]!;
    for (const text of ["skills create <folder> --dry-run", "skills pull <skill> <folder>", "skills push <skill> <folder> --dry-run", "agents skills add"]) expect(skill).toContain(text);
  });

  it("writes are build for scoped tokens", () => {
    for (const cmd of ["skills create", "skills push", "skills import", "agents skills add", "agents skills remove"]) expect(operationFor(cmd)).toBe("build");
    expect(operationFor("skills pull")).toBeUndefined();
  });
});

it("errors are CliErrors with the exit code (story 02)", () => {
  expect(new CliError("x", EXIT.conflict).exitCode).toBe(6);
});
