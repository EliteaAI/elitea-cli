import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prompts = vi.hoisted(() => ({ answers: [] as unknown[], asked: [] as string[] }));
vi.mock("@inquirer/prompts", async (orig) => ({
  ...(await orig<typeof import("@inquirer/prompts")>()),
  confirm: async ({ message }: { message: string }) => {
    prompts.asked.push(message);
    if (prompts.answers.length === 0) throw new Error(`unexpected prompt: ${message}`);
    return prompts.answers.shift();
  },
}));

import { formatBytes, formatRetention, parseRetention } from "../src/artifactsCore.js";
import {
  bucketsCreateCommand,
  bucketsDeleteCommand,
  bucketsListCommand,
  bucketsRetentionCommand,
  downloadCommand,
  lsCommand,
  mvCommand,
  rmCommand,
  uploadCommand,
} from "../src/commands/artifacts.js";
import { ctx, operationFor, resetContext } from "../src/context.js";
import { EXIT, exitCodeOf } from "../src/errors.js";
import { ELITEA_PERMISSIONS, READ_COMMANDS, pluginFiles } from "../src/integrations/claudePlugin.js";

const P = 4;
const ART = "/api/v2/artifacts";

interface StoredFile {
  data: Buffer;
  modified: string;
}
interface StoredBucket {
  tags: Record<string, string>;
  size?: string;
  size_updated_at?: string | null;
  files: Map<string, StoredFile>;
}

let dir: string;
let logs: string[];
let errors: string[];
let calls: Array<{ method: string; path: string; query: URLSearchParams; body?: Record<string, unknown> }>;

/**
 * The artifacts plugin as it behaves on the libcloud engine (next.elitea.ai):
 * - the bucket list hides skill-files and, for a user with a limiting S3 credential, unlisted buckets;
 * - an unknown bucket's file listing is 400; a missing file download is 400 "File was not found";
 * - PUT retention accepts an unknown bucket; DELETE of a missing file is 500;
 * - names in ?filename= / ?old_name= are unquoted a second time.
 */
function world() {
  const buckets = new Map<string, StoredBucket>([
    [
      "test-data",
      {
        tags: { expiration_date: "2027-12-09", type: "local" },
        size: "3K",
        size_updated_at: "2026-12-09T02:00:00+00:00",
        files: new Map([
          ["login.json", { data: Buffer.from('{"user":"a"}'), modified: "2026-12-08T10:00:00" }],
          ["b.txt", { data: Buffer.from("bee"), modified: "2026-12-08T11:00:00" }],
        ]),
      },
    ],
    ["empty", { tags: { expiration_date: "2027-01-01" }, size: "0B", size_updated_at: null, files: new Map() }],
    ["attachments", { tags: {}, size: "0B", size_updated_at: null, files: new Map([["chat.png", { data: Buffer.from("png"), modified: "2026-12-01T00:00:00" }]]) }],
    ["skill-files", { tags: {}, files: new Map([["s.py", { data: Buffer.from("x"), modified: "2026-12-01T00:00:00" }]]) }],
    // Exists, but a limiting S3 credential hides it from the list (blacklist: not in the dict = allowed).
    ["hidden-ok", { tags: {}, files: new Map([["h.txt", { data: Buffer.from("h"), modified: "2026-12-01T00:00:00" }]]) }],
  ]);
  return {
    buckets,
    role: "editor" as "editor" | "viewer",
    readOnly: new Set<string>(),
    listHides: new Set(["hidden-ok"]),
    retentionLimitDays: -1,
    maxUploadBytes: 150 * 1024 * 1024,
    /** A file that appears between the CLI's check and the upload (AC-8 race). */
    raceFile: undefined as string | undefined,
    scopeRefusesWrites: false,
  };
}

let w: ReturnType<typeof world>;

const DAYS: Record<string, number> = { days: 1, weeks: 7, months: 31, years: 365 };
const retentionDays = (b: Record<string, unknown>) => Number(b.expiration_value) * (DAYS[String(b.expiration_measure)] ?? 1);
const human = (n: number) => (n < 1024 ? `${n}B` : `${Math.round(n / 1024)}K`);

function serve() {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const raw = typeof init?.body === "string" ? init.body : undefined;
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
    const path = url.pathname;
    calls.push({ method, path, query: url.searchParams, body });
    const json = (data: unknown, status = 200) => Response.json(data, { status });
    const write = method !== "GET";
    const managed = (b: string) => b === "skill-files";
    const guard = (bucket: string) => {
      if (write && w.scopeRefusesWrites) {
        return json({ error: "This API token's scope does not include this operation here. Use a token scoped to it, or sign in.", code: "TOKEN_SCOPE_OPERATION" }, 403);
      }
      // DEV's body for a missing permission: a bare code, no sentence.
      if (write && w.role === "viewer") return json({ ok: false, error: "access_denied", required: ["configuration.artifacts.artifacts.edit"] }, 403);
      if (managed(bucket)) return json({ error: "This bucket is managed by the platform" }, 403);
      if (write && w.readOnly.has(bucket)) return json({ error: "You have read-only permission for this bucket" }, 403);
      return undefined;
    };
    let m: RegExpMatchArray | null;

    if (path === "/api/v2/auth/user/") return json({ id: 7, name: "Ada", personal_project_id: 9 });

    if (path === `${ART}/buckets/default/${P}`) {
      if (method === "GET") {
        const rows = [...w.buckets.entries()]
          .filter(([name]) => !managed(name) && !w.listHides.has(name))
          .map(([name, b]) => ({ name, tags: b.tags, id: `p--${P}.${name}`, ...(url.searchParams.get("with_size") === "false" ? {} : { size: b.size ?? "0B", size_updated_at: b.size_updated_at ?? null }) }))
          .sort((a, b) => (a.name < b.name ? -1 : 1));
        return json({ total: rows.length, rows });
      }
      if (w.role === "viewer") return json({ error: "Forbidden" }, 403);
      const name = String(body!.name).replace(/_/g, "").replace(/ /g, "").toLowerCase();
      if (method === "POST") {
        if (!/^[a-z][a-z0-9-]*$/.test(name)) {
          return json({ message: "Invalid bucket name. Bucket name must start with a letter and contain only letters, numbers, and hyphens." }, 400);
        }
        if (managed(name)) return json({ error: "This bucket is managed by the platform" }, 403);
        if (w.buckets.has(name)) return json({ message: `Bucket with name ${name} already exists` }, 400);
        if (w.retentionLimitDays !== -1 && body!.expiration_value !== undefined && retentionDays(body!) > w.retentionLimitDays) {
          return json({ error: "The data retention limit allowed in the project has been exceeded" }, 403);
        }
        w.buckets.set(name, { tags: { expiration_date: "2027-12-09" }, files: new Map() });
        return json({ message: "Created", id: `p--${P}.${name}`, name });
      }
      if (method === "PUT") {
        const g = guard(name);
        if (g) return g;
        if (w.retentionLimitDays !== -1 && retentionDays(body!) > w.retentionLimitDays) {
          return json({ error: "The data retention limit allowed in the project has been exceeded" }, 403);
        }
        // libcloud: an unknown bucket gets a meta row and "Updated".
        const b = w.buckets.get(name);
        if (b) b.tags.expiration_date = "2027-03-09";
        return json({ message: "Updated", id: `p--${P}.${name}` });
      }
    }

    if ((m = path.match(new RegExp(`^${ART}/artifacts/default/${P}/([^/]+)$`)))) {
      const bucket = decodeURIComponent(m[1]!);
      const b = w.buckets.get(bucket);
      if (method === "GET") {
        if (managed(bucket)) return json({ error: "This bucket is managed by the platform" }, 403);
        if (!b) return json({ error: "Container does not exist" }, 400);
        const rows = [...b.files.entries()].map(([name, f]) => ({ name, size: human(f.data.length), modified: f.modified }));
        return json({ retention_policy: { expiration_measure: "years", expiration_value: 1 }, total: rows.length, rows });
      }
      const g = guard(bucket);
      if (g) return g;
      if (method === "POST") {
        const form = init!.body as FormData;
        const file = form.get("file") as File;
        if (file.size > w.maxUploadBytes) return json({ error: `File exceeds the ${w.maxUploadBytes / 1048576} MB limit` }, 413);
        const overwrite = url.searchParams.get("overwrite") === "true";
        let target = b;
        if (!target) {
          target = { tags: { type: "local" }, files: new Map() };
          w.buckets.set(bucket, target);
        }
        if (w.raceFile === file.name) target.files.set(file.name, { data: Buffer.from("other"), modified: "2026-12-09T00:00:00" });
        if (!overwrite && target.files.has(file.name)) return json({ error: `File '${file.name}' already exists in bucket '${bucket}'` }, 500);
        target.files.set(file.name, { data: Buffer.from(await file.arrayBuffer()), modified: "2026-12-09T12:00:00" });
        return json({ message: "Done", ok: true, filepath: `/${bucket}/${file.name}`, bucket, filename: file.name, size: human(file.size) });
      }
      if (method === "DELETE") {
        const names = url.searchParams.getAll("fname[]");
        if (names.length === 0) {
          w.buckets.delete(bucket);
          return json({ message: "Deleted" });
        }
        for (const n of names) b?.files.delete(n);
        return json({ message: "Deleted" });
      }
    }

    if ((m = path.match(new RegExp(`^${ART}/artifact/default/${P}/([^/]+)$`)))) {
      const bucket = decodeURIComponent(m[1]!);
      const g = guard(bucket);
      if (g) return g;
      const b = w.buckets.get(bucket);
      if (method === "DELETE") {
        const name = decodeURIComponent(url.searchParams.get("filename")!);
        if (!b?.files.has(name)) return json({ error: "Object not found" }, 500);
        b.files.delete(name);
        return json({ message: "Deleted" });
      }
      if (method === "PUT") {
        const oldName = decodeURIComponent(url.searchParams.get("old_name")!);
        const newName = decodeURIComponent(url.searchParams.get("new_name")!);
        if (newName.includes("..") || newName.includes("/")) return json({ error: "File name cannot contain slashes" }, 400);
        if (!b?.files.has(oldName)) return json({ error: `Source file not found: ${oldName}` }, 404);
        if (b.files.has(newName)) return json({ error: `Destination file already exists: ${newName}` }, 409);
        b.files.set(newName, b.files.get(oldName)!);
        b.files.delete(oldName);
        return json({ message: "Renamed", old_name: oldName, new_name: newName });
      }
    }

    if ((m = path.match(new RegExp(`^${ART}/artifact/default/${P}/([^/]+)/(.+)$`))) && method === "GET") {
      const bucket = decodeURIComponent(m[1]!);
      const name = m[2]!.split("/").map(decodeURIComponent).join("/");
      if (managed(bucket)) return json({ error: "This bucket is managed by the platform" }, 403);
      const f = w.buckets.get(bucket)?.files.get(name);
      if (!f) return json({ error: "File was not found" }, 400);
      return new Response(new Uint8Array(f.data), { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(f.data.length) } });
    }
    return new Response("unexpected", { status: 500 });
  });
  vi.stubGlobal("fetch", fetchMock);
}

const writes = () => calls.filter((c) => c.method !== "GET");
const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as Error);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function tty(on: boolean) {
  Object.defineProperty(process.stdin, "isTTY", { value: on, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: on, configurable: true });
}

let stdoutBytes: Buffer[];

beforeEach(async () => {
  resetContext();
  dir = await mkdtemp(join(tmpdir(), "elitea-cli-art-"));
  process.env.ELITEA_CLI_HOME = join(dir, "home");
  process.env.ELITEA_CLI_NO_KEYCHAIN = "1";
  process.env.ELITEA_CLI_URL = "https://elitea.test";
  process.env.ELITEA_CLI_TOKEN = "tok-0123456789abcdef";
  process.env.ELITEA_CLI_PROJECT = String(P);
  process.env.TZ = "UTC";
  for (const v of ["ELITEA_CLI_OUTPUT", "ELITEA_CLI_ENV", "CI", "NO_COLOR"]) delete process.env[v];
  logs = [];
  errors = [];
  calls = [];
  stdoutBytes = [];
  prompts.answers = [];
  prompts.asked = [];
  w = world();
  serve();
  tty(false);
  vi.spyOn(console, "log").mockImplementation((...a) => void logs.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void errors.push(a.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdoutBytes.push(Buffer.from(chunk as Uint8Array));
    logs.push(String(chunk));
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  tty(false);
  await rm(dir, { recursive: true, force: true });
  for (const v of ["ELITEA_CLI_URL", "ELITEA_CLI_TOKEN", "ELITEA_CLI_PROJECT"]) delete process.env[v];
  resetContext();
});

async function local(name: string, content: string | Buffer): Promise<string> {
  const path = join(dir, name);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
  return path;
}

// ---------------------------------------------------------------------------------------------

describe("retention", () => {
  it("reads <n>d|w|m|y and refuses anything else with the AC-3 text, exit 2", () => {
    expect(parseRetention("30d")).toEqual({ expiration_measure: "days", expiration_value: 30 });
    expect(parseRetention("2w")).toEqual({ expiration_measure: "weeks", expiration_value: 2 });
    expect(parseRetention("6M")).toEqual({ expiration_measure: "months", expiration_value: 6 });
    expect(parseRetention("1y")).toEqual({ expiration_measure: "years", expiration_value: 1 });
    for (const bad of ["10x", "0d", "d", "1.5d", "-1d", "", "30"]) {
      let err: unknown;
      try {
        parseRetention(bad);
      } catch (e) {
        err = e;
      }
      expect(exitCodeOf(err)).toBe(EXIT.usage);
      expect((err as Error).message).toContain("Retention must be a number followed by d, w, m or y");
    }
  });

  it("prints singular for 1", () => {
    expect(formatRetention({ expiration_measure: "days", expiration_value: 30 })).toBe("30 days");
    expect(formatRetention({ expiration_measure: "years", expiration_value: 1 })).toBe("1 year");
    expect(formatRetention({ expiration_measure: "weeks", expiration_value: 1 })).toBe("1 week");
    expect(formatRetention({ expiration_measure: "months", expiration_value: 2 })).toBe("2 months");
  });

  it("formats local sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2150)).toBe("2.1 KB");
    expect(formatBytes(140 * 1024 * 1024)).toBe("140 MB");
  });
});

describe("artifacts buckets list (AC-1)", () => {
  it("shows NAME SIZE EXPIRES SIZE UPDATED; never measured → —", async () => {
    await bucketsListCommand({});
    expect(logs[0]).toMatch(/^NAME\s+SIZE\s+EXPIRES\s+SIZE UPDATED$/);
    const td = logs.find((l) => l.startsWith("test-data"))!;
    expect(td).toMatch(/test-data\s+3K\s+2027-12-09\s+2026-12-09 02:00/);
    expect(logs.find((l) => l.startsWith("empty"))).toMatch(/empty\s+0B\s+2027-01-01\s+—/);
    expect(logs.join("\n")).not.toContain("skill-files");
  });

  it("keeps the platform fields in JSON; none → [] and 'No buckets found' on stderr", async () => {
    await bucketsListCommand({ output: "json" });
    const rows = JSON.parse(logs.join("")) as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ name: "attachments", tags: {}, size_updated_at: null });
    w.buckets.clear();
    logs = [];
    await bucketsListCommand({ output: "json" });
    expect(JSON.parse(logs.join(""))).toEqual([]);
    logs = [];
    await bucketsListCommand({});
    expect(logs).toEqual([]);
    expect(errors).toContain("No buckets found");
  });
});

describe("artifacts buckets create (AC-2, AC-3)", () => {
  it("creates with --retention and prints the stored name", async () => {
    await bucketsCreateCommand("Test_Run", { retention: "30d" });
    expect(logs).toEqual(["Created bucket 'testrun' (retention 30 days)"]);
    expect(writes()[0]!.body).toEqual({ name: "Test_Run", expiration_measure: "days", expiration_value: 30 });
  });

  it("without --retention sends none and prints the platform default", async () => {
    await bucketsCreateCommand("reports", {});
    expect(logs).toEqual(["Created bucket 'reports' (retention 1 year)"]);
    expect(writes()[0]!.body).toEqual({ name: "reports" });
  });

  it("platform refusals: invalid name and duplicate → exit 6, retention limit → exit 4, with the platform's text", async () => {
    let err = await failure(bucketsCreateCommand("1abc", {}));
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(err!.message).toMatch(/^Invalid bucket name/);

    err = await failure(bucketsCreateCommand("test-data", {}));
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(err!.message).toBe("Bucket with name test-data already exists");

    w.retentionLimitDays = 30;
    err = await failure(bucketsCreateCommand("big", { retention: "90d" }));
    expect(exitCodeOf(err)).toBe(EXIT.denied);
    expect(err!.message).toBe("The data retention limit allowed in the project has been exceeded");
  });

  it("a bad --retention is exit 2 before any request", async () => {
    const err = await failure(bucketsCreateCommand("x", { retention: "10x" }));
    expect(exitCodeOf(err)).toBe(EXIT.usage);
    expect(calls).toEqual([]);
  });
});

describe("artifacts buckets retention (AC-4)", () => {
  it("changes it and prints the new value", async () => {
    await bucketsRetentionCommand("test-data", "3m", {});
    expect(logs).toEqual(["Bucket 'test-data' retention set to 3 months"]);
    expect(writes()[0]).toMatchObject({ method: "PUT", body: { name: "test-data", expiration_measure: "months", expiration_value: 3 } });
  });

  it("an unknown bucket is exit 5 and nothing is sent (the platform would accept it)", async () => {
    const err = await failure(bucketsRetentionCommand("nope", "3m", {}));
    expect(exitCodeOf(err)).toBe(EXIT.notFound);
    expect(err!.message).toBe("Bucket 'nope' not found");
    expect(writes()).toEqual([]);
  });

  it("over the project limit → exit 4", async () => {
    w.retentionLimitDays = 30;
    const err = await failure(bucketsRetentionCommand("test-data", "1y", {}));
    expect(exitCodeOf(err)).toBe(EXIT.denied);
  });
});

describe("artifacts buckets delete (AC-5)", () => {
  it("asks with the file count; yes deletes the bucket", async () => {
    tty(true);
    prompts.answers = [true];
    expect(await bucketsDeleteCommand("test-data", {})).toBe(EXIT.ok);
    expect(prompts.asked).toEqual(["Delete bucket 'test-data' and its 2 files?"]);
    expect(writes()).toEqual([expect.objectContaining({ method: "DELETE", path: `${ART}/artifacts/default/${P}/test-data` })]);
    expect(w.buckets.has("test-data")).toBe(false);
    expect(logs).toEqual(["Deleted bucket 'test-data'"]);
  });

  it("no → nothing deleted; outside a terminal without --yes → exit 2; --yes skips", async () => {
    tty(true);
    prompts.answers = [false];
    await bucketsDeleteCommand("test-data", {});
    expect(writes()).toEqual([]);
    tty(false);
    const err = await failure(bucketsDeleteCommand("test-data", {}));
    expect(exitCodeOf(err)).toBe(EXIT.usage);
    expect(writes()).toEqual([]);
    await bucketsDeleteCommand("test-data", { yes: true });
    expect(w.buckets.has("test-data")).toBe(false);
  });

  it("an unknown bucket is exit 5; skill-files gets the platform's 403", async () => {
    expect(exitCodeOf(await failure(bucketsDeleteCommand("nope", { yes: true })))).toBe(EXIT.notFound);
    const err = await failure(bucketsDeleteCommand("skill-files", { yes: true }));
    expect(exitCodeOf(err)).toBe(EXIT.denied);
    expect(err!.message).toBe("This bucket is managed by the platform");
  });

  it("a bucket hidden from the list but readable is found; when its files cannot be listed the question says 'all its files'", async () => {
    tty(true);
    prompts.answers = [false];
    await bucketsDeleteCommand("hidden-ok", {});
    expect(prompts.asked).toEqual(["Delete bucket 'hidden-ok' and its 1 file?"]);
  });
});

describe("artifacts ls (AC-6)", () => {
  it("lists NAME SIZE MODIFIED sorted by name", async () => {
    await lsCommand("test-data", {});
    expect(logs[0]).toMatch(/^NAME\s+SIZE\s+MODIFIED$/);
    expect(logs.slice(1).map((l) => l.split(/\s+/)[0])).toEqual(["b.txt", "login.json"]);
    expect(logs[1]).toMatch(/b\.txt\s+3B\s+2026-12-08 11:00/);
  });

  it("json keeps the platform's rows, sorted", async () => {
    await lsCommand("test-data", { output: "json" });
    expect(JSON.parse(logs.join(""))).toEqual([
      { name: "b.txt", size: "3B", modified: "2026-12-08T11:00:00" },
      { name: "login.json", size: "12B", modified: "2026-12-08T10:00:00" },
    ]);
  });

  it("empty → 'No files in <bucket>' on stderr, exit 0; unknown → exit 5", async () => {
    await lsCommand("empty", {});
    expect(errors).toContain("No files in empty");
    const err = await failure(lsCommand("nope", {}));
    expect(exitCodeOf(err)).toBe(EXIT.notFound);
    expect(err!.message).toBe("Bucket 'nope' not found");
  });

  it("a bucket hidden by S3 permissions is still listed (blacklist semantics)", async () => {
    await lsCommand("hidden-ok", { output: "json" });
    expect(JSON.parse(logs.join(""))).toEqual([expect.objectContaining({ name: "h.txt" })]);
  });

  it("skill-files: the platform's 403, exit 4", async () => {
    const err = await failure(lsCommand("skill-files", {}));
    expect(exitCodeOf(err)).toBe(EXIT.denied);
    expect(err!.message).toBe("This bucket is managed by the platform");
  });
});

describe("artifacts upload (AC-7…AC-10a)", () => {
  it("uploads under the base name with overwrite=false and prints 'Uploaded <name> (<size>)'", async () => {
    const path = await local("cases/new case.json", "x".repeat(2150));
    expect(await uploadCommand("test-data", [path], {})).toBe(EXIT.ok);
    expect(logs).toEqual(["Uploaded new case.json (2.1 KB)"]);
    const post = writes()[0]!;
    expect(post.query.get("overwrite")).toBe("false");
    expect(post.query.has("create_if_not_exists")).toBe(false);
    expect(w.buckets.get("test-data")!.files.get("new case.json")!.data.length).toBe(2150);
  });

  it("an existing name: no terminal → exit 6 with the hint, nothing sent; --overwrite replaces it", async () => {
    const path = await local("login.json", "new");
    const err = await failure(uploadCommand("test-data", [path], {}));
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(err!.message).toBe("login.json already exists in test-data; use --overwrite");
    expect(writes()).toEqual([]);

    expect(await uploadCommand("test-data", [path], { overwrite: true })).toBe(EXIT.ok);
    expect(writes()[0]!.query.get("overwrite")).toBe("true");
    expect(w.buckets.get("test-data")!.files.get("login.json")!.data.toString()).toBe("new");
  });

  it("an existing name in a terminal asks; yes replaces, no skips", async () => {
    tty(true);
    const path = await local("login.json", "new");
    prompts.answers = [false];
    expect(await uploadCommand("test-data", [path], {})).toBe(EXIT.ok);
    expect(prompts.asked).toEqual(["login.json already exists in test-data. Replace it?"]);
    expect(writes()).toEqual([]);
    prompts.answers = [true];
    await uploadCommand("test-data", [path], {});
    expect(writes()[0]!.query.get("overwrite")).toBe("true");
  });

  it("the race: the platform's 'already exists' (HTTP 500) is the AC-8 message, exit 6", async () => {
    const path = await local("late.json", "x");
    w.raceFile = "late.json";
    const err = await failure(uploadCommand("test-data", [path], {}));
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(err!.message).toBe("late.json already exists in test-data; use --overwrite");
  });

  it("several files: one failure doesn't stop the others; summary; exit = first failure's code (AC-9, AC-9a)", async () => {
    const a = await local("a.json", "a");
    const dup = await local("login.json", "dup");
    const missing = join(dir, "missing.json");
    const c = await local("c.json", "c");
    const code = await uploadCommand("test-data", [a, dup, missing, c], {});
    expect(code).toBe(EXIT.conflict);
    expect(logs).toContain("Uploaded a.json (1 B)");
    expect(logs).toContain("Uploaded c.json (1 B)");
    expect(logs).toContain("Uploaded: a.json, c.json");
    expect(errors.find((e) => e.startsWith("Failed:"))).toBe(
      `Failed: login.json (login.json already exists in test-data; use --overwrite), missing.json (${missing} is not a file)`,
    );
    expect(writes()).toHaveLength(2);
  });

  it("json output: one row per file", async () => {
    const a = await local("a.json", "a");
    const missing = join(dir, "nope.bin");
    await uploadCommand("test-data", [a, missing], { output: "json" });
    expect(JSON.parse(logs.join(""))).toEqual([
      { name: "a.json", status: "uploaded", size: "1 B", path: a },
      { name: "nope.bin", status: "failed", path: missing, error: { message: `${missing} is not a file`, exit: EXIT.usage } },
    ]);
  });

  it("a folder or a missing file → '<path> is not a file', exit 2, no request at all (AC-10)", async () => {
    await mkdir(join(dir, "folder"));
    const err = await failure(uploadCommand("test-data", [join(dir, "folder")], {}));
    expect(exitCodeOf(err)).toBe(EXIT.usage);
    expect(err!.message).toBe(`${join(dir, "folder")} is not a file`);
    expect(calls).toEqual([]);
  });

  it("over the limit → the platform's text, exit 6 (AC-10)", async () => {
    w.maxUploadBytes = 1048576;
    const path = await local("big.bin", randomBytes(1048577));
    const err = await failure(uploadCommand("test-data", [path], {}));
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(err!.message).toBe("File exceeds the 1 MB limit");
  });

  it("a proxy's HTML 413 is a readable message, exit 6", async () => {
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) =>
      init?.method === "POST" ? new Response("<html><body>413 Request Entity Too Large</body></html>", { status: 413 }) : real(input, init),
    );
    const path = await local("big.bin", "x");
    const err = await failure(uploadCommand("test-data", [path], {}));
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(err!.message).toBe("The file exceeds the server's upload limit (HTTP 413)");
  });

  it("an unknown bucket → exit 5, nothing sent; --create creates it with the default retention first (AC-10a)", async () => {
    const path = await local("a.json", "a");
    const err = await failure(uploadCommand("fresh", [path], {}));
    expect(exitCodeOf(err)).toBe(EXIT.notFound);
    expect(err!.message).toBe("Bucket 'fresh' not found");
    expect(writes()).toEqual([]);

    expect(await uploadCommand("fresh", [path], { create: true })).toBe(EXIT.ok);
    expect(writes().map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${ART}/buckets/default/${P}`, `POST ${ART}/artifacts/default/${P}/fresh`]);
    expect(writes()[0]!.body).toEqual({ name: "fresh" });
    expect(errors).toContain("Created bucket 'fresh' (retention 1 year)");
  });

  it("--create with a name the platform would change is refused before creating anything", async () => {
    const path = await local("a.json", "a");
    const err = await failure(uploadCommand("New_Bucket", [path], { create: true }));
    expect(exitCodeOf(err)).toBe(EXIT.usage);
    expect(err!.message).toContain("'newbucket'");
    expect(writes()).toEqual([]);
  });

  it("skill-files → the platform's 403, exit 4 (no 'not found')", async () => {
    const path = await local("s.py", "x");
    const err = await failure(uploadCommand("skill-files", [path], {}));
    expect(exitCodeOf(err)).toBe(EXIT.denied);
    expect(err!.message).toBe("This bucket is managed by the platform");
  });

  it("the attachments bucket warns first (AC-16)", async () => {
    const path = await local("x.txt", "x");
    await uploadCommand("attachments", [path], {});
    expect(errors[0]).toBe("Warning: This is the chat attachments bucket; files here belong to conversations");
  });
});

describe("artifacts download (AC-11, AC-19)", () => {
  it("saves byte for byte in the current folder under its name", async () => {
    const data = randomBytes(64 * 1024);
    w.buckets.get("test-data")!.files.set("blob.bin", { data, modified: "2026-12-09T00:00:00" });
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await downloadCommand("test-data", "blob.bin", {});
    } finally {
      process.chdir(cwd);
    }
    const saved = await readFile(join(dir, "blob.bin"));
    expect(sha(saved)).toBe(sha(data));
    expect(logs[0]).toMatch(/^Downloaded blob\.bin to .*blob\.bin \(64 KB\)$/);
  });

  it("-O to a file or a folder; an existing local file is exit 6 unless --force", async () => {
    const out = join(dir, "out", "r.json");
    await downloadCommand("test-data", "login.json", { out });
    expect(await readFile(out, "utf8")).toBe('{"user":"a"}');
    const err = await failure(downloadCommand("test-data", "login.json", { out }));
    expect(exitCodeOf(err)).toBe(EXIT.conflict);
    expect(err!.message).toBe(`${out} already exists; use --force to replace it`);
    await writeFile(out, "old");
    await downloadCommand("test-data", "login.json", { out, force: true });
    expect(await readFile(out, "utf8")).toBe('{"user":"a"}');

    await downloadCommand("test-data", "b.txt", { out: join(dir, "out") });
    expect(await readFile(join(dir, "out", "b.txt"), "utf8")).toBe("bee");

    // A path ending with / is a folder even when it does not exist yet (found on DEV).
    await downloadCommand("test-data", "b.txt", { out: `${join(dir, "new-dir")}/` });
    expect(await readFile(join(dir, "new-dir", "b.txt"), "utf8")).toBe("bee");
  });

  it("-O - writes the bytes to stdout", async () => {
    await downloadCommand("test-data", "login.json", { out: "-" });
    expect(Buffer.concat(stdoutBytes).toString()).toBe('{"user":"a"}');
  });

  it("a missing remote file → '<name> not found in <bucket>', exit 5, and no local file", async () => {
    const out = join(dir, "x.bin");
    const err = await failure(downloadCommand("test-data", "x.bin", { out }));
    expect(exitCodeOf(err)).toBe(EXIT.notFound);
    expect(err!.message).toBe("x.bin not found in test-data");
    await expect(stat(out)).rejects.toThrow();
    const bucketErr = await failure(downloadCommand("nope", "x.bin", { out }));
    expect(bucketErr!.message).toBe("Bucket 'nope' not found");
  });

  it("a name with spaces and folders is sent path-encoded", async () => {
    w.buckets.get("test-data")!.files.set("dir/a b.txt", { data: Buffer.from("ab"), modified: "2026-12-09T00:00:00" });
    await downloadCommand("test-data", "dir/a b.txt", { out: join(dir, "ab.txt") });
    expect(calls.at(-1)!.path).toBe(`${ART}/artifact/default/${P}/test-data/dir/a%20b.txt`);
    expect(await readFile(join(dir, "ab.txt"), "utf8")).toBe("ab");
  });

  it("--debug does not read a binary body (sha256 still equal)", async () => {
    ctx.debug = true;
    const data = randomBytes(4096);
    w.buckets.get("test-data")!.files.set("bin.dat", { data, modified: "2026-12-09T00:00:00" });
    await downloadCommand("test-data", "bin.dat", { out: join(dir, "bin.dat") });
    expect(sha(await readFile(join(dir, "bin.dat")))).toBe(sha(data));
    expect(errors.some((e) => e.includes("(file, 4096 bytes)"))).toBe(true);
  });
});

describe("artifacts rm (AC-12, AC-12a)", () => {
  it("asks with the names, then deletes each file on its own", async () => {
    tty(true);
    prompts.answers = [true];
    expect(await rmCommand("test-data", ["login.json", "b.txt"], {})).toBe(EXIT.ok);
    expect(prompts.asked).toEqual(["Delete 2 files from test-data?"]);
    expect(errors).toEqual(["  login.json", "  b.txt"]);
    expect(writes().map((c) => `${c.method} ${c.path} ${c.query.get("filename")}`)).toEqual([
      `DELETE ${ART}/artifact/default/${P}/test-data login.json`,
      `DELETE ${ART}/artifact/default/${P}/test-data b.txt`,
    ]);
    expect(logs).toEqual(["Deleted: login.json, b.txt"]);
  });

  it("no names → exit 2 and no request at all (the batch without names deletes the bucket)", async () => {
    const err = await failure(rmCommand("test-data", [], { yes: true }));
    expect(exitCodeOf(err)).toBe(EXIT.usage);
    expect(err!.message).toBe("Name at least one file; to delete the bucket use artifacts buckets delete");
    expect(calls).toEqual([]);
    expect(w.buckets.has("test-data")).toBe(true);
  });

  it("never sends the batch delete", async () => {
    await rmCommand("test-data", ["b.txt"], { yes: true });
    expect(calls.some((c) => c.method === "DELETE" && c.path.includes("/artifacts/default/"))).toBe(false);
  });

  it("a name not in the bucket → exit 5; the other names are deleted", async () => {
    const code = await rmCommand("test-data", ["ghost.txt", "b.txt"], { yes: true });
    expect(code).toBe(EXIT.notFound);
    expect(logs).toEqual(["Deleted: b.txt"]);
    expect(errors).toEqual(["Failed: ghost.txt (ghost.txt not found in test-data)"]);
    expect(w.buckets.get("test-data")!.files.has("b.txt")).toBe(false);
  });

  it("one missing name alone → exit 5, no question, nothing deleted", async () => {
    const err = await failure(rmCommand("test-data", ["ghost.txt"], {}));
    expect(exitCodeOf(err)).toBe(EXIT.notFound);
    expect(writes()).toEqual([]);
  });

  it("names are encoded once more for the platform's second unquote", async () => {
    w.buckets.get("test-data")!.files.set("100%25 done.txt", { data: Buffer.from("x"), modified: "2026-12-09T00:00:00" });
    await rmCommand("test-data", ["100%25 done.txt"], { yes: true });
    expect(w.buckets.get("test-data")!.files.has("100%25 done.txt")).toBe(false);
  });

  it("without a terminal and without --yes → exit 2", async () => {
    expect(exitCodeOf(await failure(rmCommand("test-data", ["b.txt"], {})))).toBe(EXIT.usage);
    expect(writes()).toEqual([]);
  });
});

describe("artifacts mv (AC-13)", () => {
  it("renames; the platform's 400 / 404 / 409 → 6 / 5 / 6 with its text", async () => {
    await mvCommand("test-data", "b.txt", "c.txt", {});
    expect(logs).toEqual(["Renamed b.txt to c.txt in test-data"]);
    expect(w.buckets.get("test-data")!.files.has("c.txt")).toBe(true);

    let err = await failure(mvCommand("test-data", "c.txt", "x/y.txt", {}));
    expect([exitCodeOf(err), err!.message]).toEqual([EXIT.conflict, "File name cannot contain slashes"]);
    err = await failure(mvCommand("test-data", "ghost", "z.txt", {}));
    expect([exitCodeOf(err), err!.message]).toEqual([EXIT.notFound, "Source file not found: ghost"]);
    err = await failure(mvCommand("test-data", "c.txt", "login.json", {}));
    expect([exitCodeOf(err), err!.message]).toEqual([EXIT.conflict, "Destination file already exists: login.json"]);
  });
});

describe("roles, special buckets, scoped tokens (AC-14, AC-15, AC-17)", () => {
  it("a viewer reads, and every write is the platform's 403 (exit 4)", async () => {
    w.role = "viewer";
    await bucketsListCommand({ output: "json" });
    await lsCommand("test-data", { output: "json" });
    await downloadCommand("test-data", "b.txt", { out: join(dir, "b.txt") });
    const path = await local("a.json", "a");
    for (const run of [
      () => bucketsCreateCommand("v", {}),
      () => bucketsRetentionCommand("test-data", "1y", {}),
      () => bucketsDeleteCommand("test-data", { yes: true }),
      () => uploadCommand("test-data", [path], {}),
      () => rmCommand("test-data", ["b.txt"], { yes: true }),
      () => mvCommand("test-data", "b.txt", "c.txt", {}),
    ]) {
      const err = await failure(run());
      expect(exitCodeOf(err)).toBe(EXIT.denied);
    }
    // A bare `access_denied` keeps the CLI's explanation (found on DEV).
    const err = await failure(mvCommand("test-data", "b.txt", "c.txt", {}));
    expect(err!.message).toBe("Forbidden: access_denied\nThe token may lack permissions, or your role in project 4 does not allow this");
  });

  it("a read-only S3 bucket: the platform's text, exit 4", async () => {
    w.readOnly.add("test-data");
    const err = await failure(rmCommand("test-data", ["b.txt"], { yes: true }));
    // rm reports per-file; a single name throws its error
    expect(exitCodeOf(err)).toBe(EXIT.denied);
    expect(err!.message).toBe("You have read-only permission for this bucket");
  });

  it("a scoped token refusal keeps the token text (story 02 AC-9)", async () => {
    w.scopeRefusesWrites = true;
    ctx.operation = operationFor("artifacts upload");
    const path = await local("a.json", "a");
    const err = await failure(uploadCommand("test-data", [path], {}));
    expect(exitCodeOf(err)).toBe(EXIT.denied);
    expect(err!.message).toContain("TOKEN_SCOPE_OPERATION");
    expect(err!.message).toContain("'build' operation");
  });

  it("writes are 'build' for scoped tokens; reads need none", () => {
    for (const c of ["buckets create", "buckets retention", "buckets delete", "upload", "rm", "mv"]) expect(operationFor(`artifacts ${c}`)).toBe("build");
    for (const c of ["buckets list", "ls", "download"]) expect(operationFor(`artifacts ${c}`)).toBeUndefined();
  });
});

describe("Claude plugin (AC-18)", () => {
  it("reads run unasked; download and every write ask; the skill has an Artifacts section", () => {
    const { allow, ask } = ELITEA_PERMISSIONS;
    for (const c of ["artifacts buckets list", "artifacts ls"]) expect(allow).toContain(`Bash(elitea-cli ${c}:*)`);
    expect(allow).not.toContain("Bash(elitea-cli artifacts:*)");
    expect(allow).toContain("Bash(elitea-cli artifacts buckets)");
    expect(allow).not.toContain("Bash(elitea-cli artifacts buckets:*)");
    for (const c of ["download", "upload", "rm", "mv", "buckets create", "buckets retention", "buckets delete"]) {
      expect(ask).toContain(`Bash(elitea-cli artifacts ${c}:*)`);
    }
    for (const rule of ask) {
      const prefix = rule.slice("Bash(elitea-cli ".length, -":*)".length);
      expect(READ_COMMANDS.filter((c) => c === prefix || c.startsWith(`${prefix} `))).toEqual([]);
    }
    const skill = pluginFiles()["skills/elitea/SKILL.md"]!;
    expect(skill).toContain("## Artifacts");
    expect(skill).toContain("only after the user confirmed the exact bucket and file names");
    expect(skill).toContain("never the bucket");
  });
});
