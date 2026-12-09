import { confirm } from "@inquirer/prompts";
import { createWriteStream, openAsBlob, unlinkSync } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  ATTACHMENTS_BUCKET,
  ATTACHMENTS_WARNING,
  DEFAULT_RETENTION,
  alreadyExists,
  artifactRefusal,
  bucketNotFound,
  fileNotFound,
  files,
  formatBytes,
  formatRetention,
  isAlreadyExists,
  isFileNotFound,
  isPlatformManaged,
  parseRetention,
} from "../artifactsCore.js";
import { ctx } from "../context.js";
import { type ArtifactFile, type Bucket, type EliteaClient, EliteaError } from "../elitea.js";
import { CliError, EXIT, exitCodeOf, usageError } from "../errors.js";
import { parseFormat, printData, render } from "../output.js";
import { isInteractive } from "../session.js";
import { localTime } from "./chats.js";
import { projectSession, withSpinner } from "./common.js";

export interface ArtifactOptions {
  project?: string;
  output?: string;
  json?: boolean;
  yes?: boolean;
  retention?: string;
  overwrite?: boolean;
  create?: boolean;
  /** download -O: a file, a folder, or `-` for stdout. */
  out?: string;
  force?: boolean;
}

// ---------------------------------------------------------------------------------------------
// The bucket a command names
// ---------------------------------------------------------------------------------------------

interface CheckedBucket {
  /** The bucket's files, sorted by name; undefined when they could not be listed. */
  files?: ArtifactFile[];
  /** Why the files could not be listed (the bucket exists). */
  listError?: unknown;
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * The bucket exists (AC-6, AC-10a): it is in `buckets list`, or — for a user whose S3 credential
 * limits the list — its files can be read. Not listed and its listing refused with 400 → exit 5.
 * Platform-managed buckets are not checked: the platform's own 403 is the answer (AC-15).
 */
async function checkBucket(client: EliteaClient, projectId: number, bucket: string): Promise<CheckedBucket> {
  if (isPlatformManaged(bucket)) return {};
  const listed = (await client.listBuckets(projectId, { withSize: false })).some((b) => b.name === bucket);
  try {
    return { files: (await client.listArtifacts(projectId, bucket)).rows.sort(byName) };
  } catch (err) {
    if (!listed && err instanceof EliteaError && err.status === 400) throw bucketNotFound(bucket);
    if (!listed) throw artifactRefusal(err);
    return { listError: err };
  }
}

/** AC-16: printed before any write to the chat attachments bucket. */
function warnAttachments(bucket: string): void {
  if (bucket === ATTACHMENTS_BUCKET && !ctx.quiet) console.error(`Warning: ${ATTACHMENTS_WARNING}`);
}

/** y/N for a delete; --yes skips it; outside a terminal without --yes → exit 2, nothing changed. */
async function confirmDelete(what: string, question: string, opts: ArtifactOptions, lines: string[] = []): Promise<boolean> {
  if (opts.yes || ctx.yes) return true;
  if (!isInteractive()) throw new CliError(`Refusing to delete ${what} without --yes in a non-interactive shell`, EXIT.usage);
  for (const line of lines) console.error(line);
  return confirm({ message: question, default: false });
}

const reason = (err: unknown) => ((err as Error).message ?? String(err)).split("\n")[0];

/** One line per failure on stderr: "Failed: a (why), b (why)". */
function printFailed(failed: Array<{ name: string; error?: unknown }>): void {
  if (failed.length) console.error(`Failed: ${failed.map((f) => `${f.name} (${reason(f.error)})`).join(", ")}`);
}

interface ItemResult {
  name: string;
  status: "uploaded" | "deleted" | "skipped" | "failed";
  size?: string;
  path?: string;
  error?: unknown;
}

const resultJson = (r: ItemResult) => ({
  name: r.name,
  status: r.status,
  ...(r.size !== undefined ? { size: r.size } : {}),
  ...(r.path !== undefined ? { path: r.path } : {}),
  ...(r.error !== undefined ? { error: { message: (r.error as Error).message, exit: exitCodeOf(r.error) } } : {}),
});

// ---------------------------------------------------------------------------------------------
// Buckets
// ---------------------------------------------------------------------------------------------

const dash = (v: string | null | undefined) => (v ? v : "—");

/** `artifacts buckets list` (AC-1): sizes as the platform stores them, not live. */
export async function bucketsListCommand(opts: ArtifactOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const { client, projectId } = await projectSession(opts.project);
  const rows = await withSpinner("Listing buckets", client.listBuckets(projectId));
  if (ctx.quiet && format === "text") {
    for (const b of rows) console.log(b.name);
    return;
  }
  render<Bucket>(
    rows,
    [
      { header: "NAME", value: (b) => b.name },
      { header: "SIZE", value: (b) => dash(b.size) },
      { header: "EXPIRES", value: (b) => dash(b.tags?.expiration_date) },
      { header: "SIZE UPDATED", value: (b) => (b.size_updated_at ? localTime(b.size_updated_at) || b.size_updated_at : "—") },
    ],
    format,
    "buckets",
  );
}

/** `artifacts buckets create <name> [--retention 30d]` (AC-2, AC-3). */
export async function bucketsCreateCommand(name: string, opts: ArtifactOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const retention = opts.retention === undefined ? undefined : parseRetention(opts.retention);
  const { client, projectId } = await projectSession(opts.project);
  let created: { name?: string; id?: string };
  try {
    created = await client.createBucket(projectId, name, retention);
  } catch (err) {
    throw artifactRefusal(err);
  }
  const stored = created.name ?? name;
  const used = retention ?? DEFAULT_RETENTION;
  if (format !== "text") return printData(format, { name: stored, id: created.id, retention: used });
  if (ctx.quiet) return void console.log(stored);
  console.log(`Created bucket '${stored}' (retention ${formatRetention(used)})`);
}

/** `artifacts buckets retention <bucket> <period>` (AC-4). */
export async function bucketsRetentionCommand(bucket: string, period: string, opts: ArtifactOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const retention = parseRetention(period);
  const { client, projectId } = await projectSession(opts.project);
  // The platform accepts an unknown bucket here (and starts a lifecycle for it): check first.
  await checkBucket(client, projectId, bucket);
  warnAttachments(bucket);
  try {
    await client.setBucketRetention(projectId, bucket, retention);
  } catch (err) {
    throw artifactRefusal(err);
  }
  if (format !== "text") return printData(format, { name: bucket, retention });
  if (ctx.quiet) return void console.log(bucket);
  console.log(`Bucket '${bucket}' retention set to ${formatRetention(retention)}`);
}

/** `artifacts buckets delete <bucket>` (AC-5): the question counts the files when they can be listed. */
export async function bucketsDeleteCommand(bucket: string, opts: ArtifactOptions): Promise<number> {
  const { client, projectId } = await projectSession(opts.project);
  const checked = await checkBucket(client, projectId, bucket);
  warnAttachments(bucket);
  const question = checked.files
    ? `Delete bucket '${bucket}' and its ${files(checked.files.length)}?`
    : `Delete bucket '${bucket}' and all its files?`;
  if (!(await confirmDelete(`bucket '${bucket}'`, question, opts))) return EXIT.ok;
  try {
    await client.deleteBucket(projectId, bucket);
  } catch (err) {
    throw artifactRefusal(err);
  }
  if (ctx.quiet) console.log(bucket);
  else console.log(`Deleted bucket '${bucket}'`);
  return EXIT.ok;
}

// ---------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------

/** `artifacts ls <bucket>` (AC-6): name, size and modified time, sorted by name. */
export async function lsCommand(bucket: string, opts: ArtifactOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const { client, projectId } = await projectSession(opts.project);
  const checked = await withSpinner("Listing files", checkBucket(client, projectId, bucket));
  if (checked.listError) throw artifactRefusal(checked.listError);
  const rows = checked.files ?? (await listOrRefuse(client, projectId, bucket));
  if (format !== "text") return printData(format, rows);
  if (ctx.quiet) {
    for (const f of rows) console.log(f.name);
    return;
  }
  if (rows.length === 0) return void console.error(`No files in ${bucket}`);
  render<ArtifactFile>(
    rows,
    [
      { header: "NAME", value: (f) => f.name },
      { header: "SIZE", value: (f) => f.size },
      { header: "MODIFIED", value: (f) => localTime(f.modified) || f.modified },
    ],
    "text",
    "files",
  );
}

/** A platform-managed bucket: no check, the platform answers. */
async function listOrRefuse(client: EliteaClient, projectId: number, bucket: string): Promise<ArtifactFile[]> {
  try {
    return (await client.listArtifacts(projectId, bucket)).rows.sort(byName);
  } catch (err) {
    throw artifactRefusal(err);
  }
}

/** A local path to upload: a regular file, else "<path> is not a file" (exit 2, nothing sent). */
async function localFile(path: string): Promise<number> {
  try {
    const s = await stat(path);
    if (s.isFile()) return s.size;
  } catch {
    // missing or unreadable: the same message
  }
  throw usageError(`${path} is not a file`);
}

/**
 * `artifacts upload <bucket> <file>…` (AC-7…AC-10a): one by one under each base name. An existing
 * name is never replaced unless --overwrite (or a yes in a terminal); one failure doesn't stop the
 * others. Exit 0 when all were uploaded, else the code of the first failure.
 */
export async function uploadCommand(bucket: string, paths: string[], opts: ArtifactOptions): Promise<number> {
  const format = parseFormat(opts, true);
  // One path that is not a file is a usage error before any request (AC-10); several are reported per file.
  if (paths.length === 1) await localFile(paths[0]!);
  const { client, projectId } = await projectSession(opts.project);

  let checked: CheckedBucket;
  try {
    checked = await checkBucket(client, projectId, bucket);
  } catch (err) {
    if (!(err instanceof CliError && err.exitCode === EXIT.notFound && opts.create)) throw err;
    // The platform would store "Test_Data" as "testdata": refuse before creating a bucket under another name.
    const stored = bucket.replace(/[_ ]/g, "").toLowerCase();
    if (stored !== bucket) throw usageError(`Bucket names are lower case without _ or spaces; the platform would store '${stored}' — use that name`);
    try {
      await client.createBucket(projectId, bucket);
    } catch (createErr) {
      throw artifactRefusal(createErr);
    }
    if (!ctx.quiet && format === "text") console.error(`Created bucket '${bucket}' (retention ${formatRetention(DEFAULT_RETENTION)})`);
    checked = { files: [] };
  }
  warnAttachments(bucket);
  // Unknown (a listing that failed, a platform-managed bucket): the platform refuses duplicates itself.
  const existing = new Set((checked.files ?? []).map((f) => f.name));

  const results: ItemResult[] = [];
  const single = paths.length === 1;
  for (const path of paths) {
    const name = basename(path);
    const result: ItemResult = { name, status: "failed", path };
    results.push(result);
    try {
      const bytes = await localFile(path);
      let overwrite = Boolean(opts.overwrite);
      if (existing.has(name) && !overwrite) {
        if (!isInteractive()) throw alreadyExists(name, bucket);
        if (!(await confirm({ message: `${name} already exists in ${bucket}. Replace it?`, default: false }))) {
          result.status = "skipped";
          continue;
        }
        overwrite = true;
      }
      const blob = await openAsBlob(path);
      try {
        await withSpinner(`Uploading ${name}`, client.uploadArtifact(projectId, bucket, blob, name, { overwrite }));
      } catch (err) {
        throw isAlreadyExists(err) ? alreadyExists(name, bucket) : artifactRefusal(err);
      }
      existing.add(name);
      result.status = "uploaded";
      result.size = formatBytes(bytes);
      if (format === "text" && !ctx.quiet) console.log(`Uploaded ${name} (${result.size})`);
      if (format === "text" && ctx.quiet) console.log(name);
    } catch (err) {
      if (single) throw err;
      result.error = err;
    }
  }

  const failed = results.filter((r) => r.status === "failed");
  if (format !== "text") {
    printData(format, results.map(resultJson));
  } else if (!single) {
    const uploaded = results.filter((r) => r.status === "uploaded");
    const skipped = results.filter((r) => r.status === "skipped");
    if (!ctx.quiet) console.log(`Uploaded: ${uploaded.map((r) => r.name).join(", ") || "none"}`);
    if (skipped.length && !ctx.quiet) console.log(`Skipped: ${skipped.map((r) => r.name).join(", ")}`);
    printFailed(failed);
  }
  return failed.length ? exitCodeOf(failed[0]!.error) : EXIT.ok;
}

/** Where `download` writes: -O as a file, into -O when it is a folder (or ends with /), else ./<base name>. */
async function destination(name: string, out: string | undefined): Promise<string> {
  const base = basename(name);
  if (out === undefined) return resolve(base);
  if (/[\\/]$/.test(out)) return resolve(join(out, base));
  try {
    if ((await stat(out)).isDirectory()) return resolve(join(out, base));
  } catch {
    // not there yet: a file path
  }
  return resolve(out);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * `artifacts download <bucket> <name> [-O <path>|-]` (AC-11, AC-19): streamed to a temporary file
 * next to the target and renamed once complete, so a failed or cancelled download leaves nothing.
 */
export async function downloadCommand(bucket: string, name: string, opts: ArtifactOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const toStdout = opts.out === "-";
  if (toStdout && format !== "text") throw usageError("-O - writes the file to stdout; it cannot be combined with -o json/yaml");
  const target = toStdout ? undefined : await destination(name, opts.out);
  if (target && !opts.force && (await exists(target))) {
    throw new CliError(`${target} already exists; use --force to replace it`, EXIT.conflict);
  }
  const { client, projectId } = await projectSession(opts.project);

  let res: Response;
  try {
    res = await client.downloadArtifact(projectId, bucket, name);
  } catch (err) {
    if (!isFileNotFound(err)) throw artifactRefusal(err);
    // The platform says the same for a missing bucket: name the bucket when that is the reason.
    await checkBucket(client, projectId, bucket);
    throw fileNotFound(name, bucket);
  }

  if (!target) {
    if (!res.body) return;
    for await (const chunk of Readable.fromWeb(res.body as import("node:stream/web").ReadableStream)) {
      if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
    }
    return;
  }

  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.part`;
  const onSigint = () => {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing written yet
    }
    process.exit(EXIT.interrupted);
  };
  process.once("SIGINT", onSigint);
  try {
    const source = res.body ? Readable.fromWeb(res.body as import("node:stream/web").ReadableStream) : Readable.from([]);
    await withSpinner(`Downloading ${name}`, pipeline(source, createWriteStream(tmp, { flags: "wx" })));
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
  const bytes = (await stat(target)).size;
  if (format !== "text") return printData(format, { bucket, name, path: target, bytes });
  if (ctx.quiet) return void console.log(target);
  console.log(`Downloaded ${name} to ${target} (${formatBytes(bytes)})`);
}

/**
 * `artifacts rm <bucket> <name>…` (AC-12, AC-12a): one question for all, then each file deleted on
 * its own; names not in the bucket fail with exit 5 and the others are deleted. Never sends the
 * platform's name-less batch delete, which removes the whole bucket.
 */
export async function rmCommand(bucket: string, names: string[], opts: ArtifactOptions): Promise<number> {
  const format = parseFormat(opts, true);
  if (names.length === 0) throw usageError("Name at least one file; to delete the bucket use artifacts buckets delete");
  const unique = [...new Set(names)];
  const { client, projectId } = await projectSession(opts.project);
  const checked = await checkBucket(client, projectId, bucket);
  if (checked.listError) throw artifactRefusal(checked.listError);
  const present = checked.files ? new Set(checked.files.map((f) => f.name)) : undefined;

  const results: ItemResult[] = unique.map((name) =>
    present && !present.has(name) ? { name, status: "failed", error: fileNotFound(name, bucket) } : { name, status: "deleted" },
  );
  const targets = results.filter((r) => r.status === "deleted");
  const single = unique.length === 1;
  if (single && results[0]!.error) throw results[0]!.error;

  if (targets.length) {
    warnAttachments(bucket);
    const lines = targets.map((t) => `  ${t.name}`);
    const question = `Delete ${files(targets.length)} from ${bucket}?`;
    if (!(await confirmDelete(`${files(targets.length)} from ${bucket}`, question, opts, lines))) return EXIT.ok;
  }
  for (const t of targets) {
    try {
      await client.deleteArtifact(projectId, bucket, t.name);
    } catch (err) {
      t.status = "failed";
      t.error = artifactRefusal(err);
    }
  }

  const failed = results.filter((r) => r.status === "failed");
  const deleted = results.filter((r) => r.status === "deleted");
  if (format !== "text") {
    printData(format, results.map(resultJson));
  } else if (ctx.quiet) {
    for (const d of deleted) console.log(d.name);
    printFailed(failed);
  } else if (single) {
    if (failed.length) throw failed[0]!.error;
    console.log(`Deleted ${deleted[0]!.name} from ${bucket}`);
  } else {
    console.log(`Deleted: ${deleted.map((d) => d.name).join(", ") || "none"}`);
    printFailed(failed);
  }
  return failed.length ? exitCodeOf(failed[0]!.error) : EXIT.ok;
}

/** `artifacts mv <bucket> <old> <new>` (AC-13): the platform's 400 / 404 / 409 as exit 6 / 5 / 6. */
export async function mvCommand(bucket: string, oldName: string, newName: string, opts: ArtifactOptions): Promise<void> {
  const format = parseFormat(opts, true);
  const { client, projectId } = await projectSession(opts.project);
  await checkBucket(client, projectId, bucket);
  warnAttachments(bucket);
  try {
    await client.renameArtifact(projectId, bucket, oldName, newName);
  } catch (err) {
    throw artifactRefusal(err);
  }
  if (format !== "text") return printData(format, { bucket, old_name: oldName, new_name: newName });
  if (ctx.quiet) return void console.log(newName);
  console.log(`Renamed ${oldName} to ${newName} in ${bucket}`);
}
