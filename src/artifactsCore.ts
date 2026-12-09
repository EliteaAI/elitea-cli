import { CliError, EXIT, usageError } from "./errors.js";
import { AccessDeniedError, EliteaError, type Retention } from "./elitea.js";

/** Story #7931: artifact buckets and files. Parsing, texts and error mapping; no I/O. */

/** Hidden from the bucket list and refused on writes by the platform; never checked against the list. */
export const PLATFORM_MANAGED_BUCKETS = ["skill-files"] as const;
/**
 * The default name of the chat attachments bucket (vault `default_attachment_bucket`). The CLI
 * cannot read that secret, so a project that renamed the bucket gets no warning (AC-16).
 */
export const ATTACHMENTS_BUCKET = "attachments";
export const ATTACHMENTS_WARNING = "This is the chat attachments bucket; files here belong to conversations";
/** What the platform uses when a bucket is created without a retention (buckets.py). */
export const DEFAULT_RETENTION: Retention = { expiration_measure: "years", expiration_value: 1 };

export const isPlatformManaged = (bucket: string) => (PLATFORM_MANAGED_BUCKETS as readonly string[]).includes(bucket);

const UNITS: Record<string, Retention["expiration_measure"]> = { d: "days", w: "weeks", m: "months", y: "years" };
export const RETENTION_HELP = "Retention must be a number followed by d, w, m or y";

/** `30d`, `2w`, `6m`, `1y` (AC-3): a positive whole number and a unit; anything else is exit 2. */
export function parseRetention(value: string): Retention {
  const m = /^\s*(\d+)\s*([dwmy])\s*$/i.exec(value);
  const n = m ? Number(m[1]) : NaN;
  if (!m || !Number.isSafeInteger(n) || n <= 0) throw usageError(`${RETENTION_HELP}, e.g. 30d or 1y; got "${value}"`);
  return { expiration_measure: UNITS[m[2]!.toLowerCase()]!, expiration_value: n };
}

/** "30 days", "1 year" (AC-2). */
export function formatRetention(r: Retention): string {
  const unit = r.expiration_measure.replace(/s$/, "");
  return `${r.expiration_value} ${unit}${r.expiration_value === 1 ? "" : "s"}`;
}

export const bucketNotFound = (bucket: string) => new CliError(`Bucket '${bucket}' not found`, EXIT.notFound);
export const fileNotFound = (name: string, bucket: string) => new CliError(`${name} not found in ${bucket}`, EXIT.notFound);
export const alreadyExists = (name: string, bucket: string) => new CliError(`${name} already exists in ${bucket}; use --overwrite`, EXIT.conflict);

/** The race of AC-8: the file appeared between the CLI's check and the upload (HTTP 500 from the platform). */
export function isAlreadyExists(err: unknown): boolean {
  return err instanceof EliteaError && /File '.*' already exists in bucket/.test(err.platform?.text ?? "");
}

/** The platform's download of a missing file (or bucket): 400 "File was not found". */
export function isFileNotFound(err: unknown): boolean {
  return err instanceof EliteaError && err.status === 400 && /file was not found/i.test(err.platform?.text ?? "");
}

/**
 * A platform refusal shown as the platform said it (AC-3, AC-13, AC-15): 400/409/413/422 → exit 6,
 * 404 → 5, 403 → 4. Scoped-token refusals keep the CLI's own text (AC-17), and an answer with no
 * text (a proxy's HTML 413) keeps a readable one.
 */
export function artifactRefusal(err: unknown): unknown {
  if (!(err instanceof EliteaError) || err.code?.startsWith("TOKEN_SCOPE_")) return err;
  // A bare code ("access_denied": the role lacks the permission) is not a message: keep the CLI's 403 text.
  const said = err.platform?.text;
  const text = said && said !== err.code ? said : undefined;
  // The HTTP status stays on the error, so `-o json` errors still carry it (exit follows from it).
  const again = (message: string) =>
    err.status === 403 ? new AccessDeniedError(message, err.code, err.platform) : new EliteaError(message, err.status, err.code, err.platform);
  if (err.status === 413 && (!text || text.startsWith("<"))) return again("The file exceeds the server's upload limit (HTTP 413)");
  if (!text || ![400, 403, 404, 409, 413, 422].includes(err.status)) return err;
  return again([text, ...(err.platform?.fields ?? [])].join("\n"));
}

/** Bytes as people read them, for local files (the platform's own sizes are shown as it sends them). */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} ${units[i]}`;
}

/** "1 file" / "3 files". */
export const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
