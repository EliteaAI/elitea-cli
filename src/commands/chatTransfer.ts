import { randomUUID } from "node:crypto";
import { createWriteStream, unlinkSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { once } from "node:events";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { confirm } from "@inquirer/prompts";
import { formatBytes } from "../artifactsCore.js";
import { ctx } from "../context.js";
import { type ChatImportPreview, type EliteaClient, EliteaError } from "../elitea.js";
import { CliError, EXIT, usageError } from "../errors.js";
import { parseFormat, printData } from "../output.js";
import { isInteractive } from "../session.js";
import { dispositionFilename } from "../skillFolder.js";
import { findChat, parseChatId } from "./chats.js";
import { projectSession, withSpinner } from "./common.js";
import { exists, folderRefusal } from "./skillFolders.js";

/**
 * `chats export` and `chats import` (story #7980, AC-21…AC-27). There is no chat fork: the
 * platform has no route for it (AC-27).
 */

export interface ChatTransferOptions {
  project?: string;
  attachments?: boolean; // export: --attachments; import: --no-attachments sets false
  summary?: boolean;
  out?: string;
  force?: boolean;
  yes?: boolean;
  skipParticipant?: string[];
  output?: string;
  json?: boolean;
}

/** The UI's part size (IMPORT_CHUNK_SIZE). */
export const CHUNK_SIZE = 5 * 1024 * 1024;
export const IMPORT_EXTENSIONS = [".json.enc", ".zip.enc"];
export const NOT_ENCRYPTED = "This file is not encrypted and cannot be imported into EliteA";

// ---------------------------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------------------------

/** `chats export <id> [--attachments] [--summary] [-O path] [--force]` (AC-21…AC-23). */
export async function exportCommand(id: string, opts: ChatTransferOptions): Promise<void> {
  const chatId = parseChatId(id);
  const output = parseFormat(opts);
  const { client, projectId } = await projectSession(opts.project);
  const chat = await findChat(client, projectId, chatId);

  if (opts.summary) {
    const s = await client.conversationExportSummary(projectId, chatId);
    if (output !== "text") return printData(output, s);
    console.log(`Chat:         ${chat.name} (${chatId})`);
    console.log(`Messages:     ${s.messages_count}`);
    console.log(`Attachments:  ${s.attachments_count}${s.missing_count ? ` (${s.missing_count} missing in storage)` : ""}`);
    console.log(`Total size:   ${s.total_size === null || s.total_size === undefined ? "unknown" : formatBytes(s.total_size)}`);
    return;
  }

  // The counts for the result line: messages and attachments of what is exported.
  const counts = await client.conversationExportSummary(projectId, chatId).catch(() => undefined);
  const res = await client.exportConversation(projectId, chatId, { attachments: Boolean(opts.attachments) });
  const encrypted = !/^application\/(json|zip)\b/i.test(res.headers.get("content-type") ?? "");
  const fallback = `${chat.name}${opts.attachments ? ".zip" : ".json"}${encrypted ? ".enc" : ""}`;
  const name = dispositionFilename(res.headers.get("content-disposition")) ?? fallback;
  const missing = Number(res.headers.get("x-export-missing-files") ?? "0");

  let target: string | undefined;
  if (opts.out === "-") {
    if (res.body) for await (const chunk of Readable.fromWeb(res.body as import("node:stream/web").ReadableStream)) if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
  } else {
    target = resolve(opts.out ?? name);
    if (opts.out !== undefined && (/[\\/]$/.test(opts.out) || (await stat(target).then((s) => s.isDirectory(), () => false)))) target = join(target, name);
    if (!opts.force && (await exists(target))) {
      await res.body?.cancel().catch(() => undefined);
      throw new CliError(`${target} exists; pass --force to overwrite`, EXIT.conflict);
    }
    await streamTo(res, target, `Exporting ${chat.name}`);
  }

  if (!encrypted) console.error(NOT_ENCRYPTED);
  if (missing > 0) console.error(`${missing} attachment(s) were missing in storage and are not in the file`);
  const messages = counts?.messages_count ?? 0;
  const attachments = opts.attachments ? Math.max(0, (counts?.attachments_count ?? 0) - missing) : 0;
  if (output !== "text") {
    if (!target) return;
    return printData(output, { chat: { id: chatId, name: chat.name }, path: target, encrypted, messages, attachments, missing_attachments: missing });
  }
  if (ctx.quiet) {
    if (target) console.log(target);
    return;
  }
  const line = `Exported chat '${chat.name}' (${messages} messages, ${attachments} attachments) to ${target ?? "stdout"}`;
  (target ? console.log : console.error)(line);
}

/** The body to `target` through a `.part` file; Ctrl-C removes it. */
async function streamTo(res: Response, target: string, label: string): Promise<void> {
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
    await withSpinner(label, pipeline(source, createWriteStream(tmp)));
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

// ---------------------------------------------------------------------------------------------
// import
// ---------------------------------------------------------------------------------------------

const STATUS_TEXT: Record<string, string> = { same: "same", name_only: "name only", not_found: "not found" };

/** The preview as lines (AC-24): title, messages, attachments, participants. */
export function previewLines(p: ChatImportPreview): string[] {
  const attachments = p.attachments ?? [];
  const lines = [
    `Chat:         ${p.name}`,
    `Messages:     ${p.messages_count}`,
    `Attachments:  ${attachments.length}${attachments.length ? ` (${attachments.filter(selectable).length} can be imported)` : ""}`,
  ];
  for (const a of attachments) {
    const why = a.too_large ? ` — too large (over ${a.max_size_mb ?? "?"} MB)` : a.available === false ? " — not in the file" : "";
    lines.push(`  ${a.name}${a.size !== undefined ? `  ${formatBytes(a.size)}` : ""}${why}`);
  }
  const participants = p.participants ?? [];
  if (participants.length) lines.push("Participants:");
  for (const part of participants) {
    const renamed = part.status === "same" && part.target_name && part.target_name !== part.name ? ` (now '${part.target_name}')` : "";
    lines.push(`  ${part.name}: ${STATUS_TEXT[part.status] ?? part.status}${renamed}`);
  }
  return lines;
}

const selectable = (a: NonNullable<ChatImportPreview["attachments"]>[number]) => a.available !== false && !a.too_large;

/** The participants `--skip-participant` names, by id or name; an unknown one is a usage error. */
export function skippedParticipants(p: ChatImportPreview, names: string[] | undefined): number[] {
  const parts = p.participants ?? [];
  return (names ?? []).map((n) => {
    const q = n.trim();
    const hit = parts.find((x) => String(x.id) === q) ?? parts.find((x) => x.name === q) ?? parts.find((x) => x.name.toLowerCase() === q.toLowerCase());
    if (!hit) throw usageError(`No participant '${n}' in this chat. Participants: ${parts.map((x) => x.name).join(", ") || "(none)"}`);
    return hit.id;
  });
}

/**
 * Upload in parts (AC-24, AC-24c): each part retried once; a second failure stops with
 * "Upload failed at part <i> of <n>". A refusal of the file itself (too large, not an export,
 * the public project) is the platform's text, exit 6, without a retry.
 */
export async function uploadChat(client: EliteaClient, projectId: number, data: Uint8Array, fileName: string, chunkSize = CHUNK_SIZE): Promise<ChatImportPreview> {
  const total = Math.max(1, Math.ceil(data.length / chunkSize));
  const fileId = randomUUID();
  let last: unknown;
  for (let i = 0; i < total; i++) {
    const part = data.subarray(i * chunkSize, Math.min((i + 1) * chunkSize, data.length));
    const form = () => {
      const f = new FormData();
      f.append("file", new Blob([new Uint8Array(part)]), fileName);
      f.append("chunk_index", String(i));
      f.append("total_chunks", String(total));
      f.append("file_id", fileId);
      f.append("file_name", fileName);
      return f;
    };
    for (let attempt = 1; ; attempt++) {
      try {
        last = await client.uploadConversationPart(projectId, form());
        break;
      } catch (err) {
        // The platform refused the file: the same answer again would not help.
        if (err instanceof EliteaError && err.status >= 400 && err.status < 500) throw folderRefusal(err);
        if (attempt >= 2) throw new CliError(`Upload failed at part ${i + 1} of ${total}: ${(err as Error).message}`, EXIT.general);
      }
    }
  }
  const preview = last as ChatImportPreview | undefined;
  if (!preview?.import_id) throw new CliError("EliteA did not answer the upload with a preview", EXIT.general);
  return preview;
}

/** `chats import <file> [--yes] [--no-attachments] [--skip-participant <user>…]` (AC-24…AC-26). */
export async function importCommand(file: string, opts: ChatTransferOptions): Promise<number> {
  const output = parseFormat(opts);
  if (!IMPORT_EXTENSIONS.some((e) => file.toLowerCase().endsWith(e))) throw usageError("Use a .json.enc or .zip.enc chat export");
  let data: Buffer;
  try {
    data = await readFile(file);
  } catch (err) {
    throw usageError(`Cannot read ${file}: ${(err as Error).message}`);
  }
  const { client, projectId } = await projectSession(opts.project);
  const preview = await withSpinner(`Uploading ${basename(file)}`, uploadChat(client, projectId, data, basename(file)));
  const discard = () => client.discardConversationImport(projectId, preview.import_id).catch(() => undefined);

  // From here on the upload stays on EliteA until it is imported or discarded (AC-24b).
  let skip: number[];
  try {
    skip = skippedParticipants(preview, opts.skipParticipant);
  } catch (err) {
    await discard();
    throw err;
  }
  const textOut = output === "text" && !ctx.quiet;
  if (textOut) for (const line of previewLines(preview)) console.error(line);

  if (!(opts.yes || ctx.yes)) {
    if (!isInteractive()) {
      await discard();
      throw usageError(`Refusing to import chat '${preview.name}' without --yes in a non-interactive shell; the upload was discarded`);
    }
    let ok: boolean;
    try {
      ok = await confirm({ message: `Import chat '${preview.name}'?`, default: false });
    } catch (err) {
      await discard();
      if ((err as Error).name === "ExitPromptError") return EXIT.interrupted;
      throw err;
    }
    if (!ok) {
      await discard();
      console.error("Not imported; the upload was discarded");
      return EXIT.ok;
    }
  }

  const selected = opts.attachments === false ? [] : (preview.attachments ?? []).filter(selectable).map((a) => a.export_path);
  let result;
  try {
    // The server discards the upload on commit, imported or not.
    result = await withSpinner(`Importing ${preview.name}`, client.commitConversationImport(projectId, preview.import_id, { selected_attachments: selected, skip_participants: skip }));
  } catch (err) {
    throw folderRefusal(err);
  }
  const failed = result.failed_attachments ?? [];
  if (output !== "text") printData(output, result);
  else if (ctx.quiet) console.log(String(result.conversation.id));
  else {
    console.log(`Imported chat '${result.conversation.name}' (${result.conversation.id})`);
    for (const name of failed) console.log(`Not imported: attachment '${name}'`);
  }
  return failed.length ? EXIT.conflict : EXIT.ok;
}
