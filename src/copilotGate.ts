import { READ_COMMANDS } from "./integrations/eliteaContext.js";

/**
 * GitHub Copilot CLI permission gate (#7929 AC-14, AC-15). Copilot's own rules see only the first
 * subcommand (`shell(elitea-cli agents)` also covers `agents delete`), so the elitea plugin's
 * preToolUse hook classifies the whole command line instead:
 * - a plain `elitea-cli <read command> …` → "allow": it runs with no prompt, in `copilot -p` too;
 * - any other command that mentions elitea-cli → "ask": Copilot shows the command and asks every
 *   time (a hook prompt has no "approve for the session"); `copilot -p` can't ask, so it is denied;
 * - commands that don't mention elitea-cli → no decision: Copilot's own rules apply.
 *
 * Like the Codex gate, this keeps a model that follows its instructions from changing EliteA unasked.
 * It is not a security boundary: a command can build the name at run time.
 */

/** The hidden argv[2] the plugin's hooks call the shim with; handled before commander parses. */
export const COPILOT_HOOK_COMMAND = "__copilot-hook";
/** Set by launch for `copilot -p … --allow-all-tools`: write commands follow Copilot's own rules (AC-15b). */
export const COPILOT_WRITES_ENV = "ELITEA_CLI_COPILOT_WRITES";
/** The session context the sessionStart hook gives the model (server, user, project; no secret). */
export const COPILOT_CONTEXT_ENV = "ELITEA_CLI_COPILOT_CONTEXT";

export type GateDecision = "allow" | "ask" | "none";

/** Groups that list when run alone: allowed only with nothing but flags after them. */
const BARE_ONLY = new Set<string>(["agents", "skills", "artifacts buckets", "schedules", "webhooks"]);
const READS = [...READ_COMMANDS].map((c) => c.split(" ")).sort((a, b) => b.length - a.length);

/**
 * Words of a simple command, or null when the shell would do more than run one program with these
 * arguments: pipes, lists, redirects, substitutions, globs, unclosed quotes, several lines.
 */
export function shellWords(command: string): string[] | null {
  const s = command.trim();
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return null;
      cur += s.slice(i + 1, end);
      inWord = true;
      i = end;
    } else if (ch === '"') {
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        const c = s[j]!;
        if (c === "$" || c === "`") return null;
        if (c === "\\") {
          const next = s[j + 1];
          if (next === undefined) return null;
          if ('"\\$`'.includes(next)) {
            cur += next;
            j++;
            continue;
          }
        }
        cur += c;
      }
      if (j >= s.length) return null;
      inWord = true;
      i = j;
    } else if (ch === "\\") {
      const next = s[i + 1];
      if (next === undefined || next === "\n") return null;
      cur += next;
      inWord = true;
      i++;
    } else if (ch === " " || ch === "\t") {
      if (inWord) words.push(cur);
      cur = "";
      inWord = false;
    } else if ("\n\r|&;<>()$`{}*?[]~#!".includes(ch)) {
      return null;
    } else {
      cur += ch;
      inWord = true;
    }
  }
  if (inWord) words.push(cur);
  return words;
}

/** Options of the bare list groups that take a value (`--project Team` is not a subcommand). */
const VALUE_FLAGS = new Set(["-p", "--project", "--env", "-o", "--output", "-s", "--search", "--tag", "--status", "--limit", "--type", "--agent", "--pipeline", "--last-status", "--trigger"]);

function onlyFlags(rest: string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("-")) return false;
    if (VALUE_FLAGS.has(a)) i++;
  }
  return true;
}

/** The read command a plain `elitea-cli …` runs, or undefined when it may run anything else. */
export function readCommandOf(args: string[]): string | undefined {
  // `elitea-cli` alone and `… --help` print help only (commander stops before the action).
  const end = args.indexOf("--");
  if (args.length === 0 || (end < 0 ? args : args.slice(0, end)).includes("--help")) return "help";
  for (const words of READS) {
    if (!words.every((w, i) => args[i] === w)) continue;
    const path = words.join(" ");
    // `agents --json delete 1` reaches `agents delete`: a bare group takes flags (and their values) only.
    if (BARE_ONLY.has(path) && !onlyFlags(args.slice(words.length))) return undefined;
    return path;
  }
  return undefined;
}

/**
 * Filters a read command's output may be piped into: they only read stdin and print (no file
 * arguments are allowed after them, see FILTER_FLAG). Models add `| head` or `| jq …` by habit.
 */
const FILTERS = new Set(["head", "tail", "wc", "grep", "jq", "sort", "cut", "tr", "cat", "column"]);
/** A filter's words: flags, numbers, field lists and patterns; nothing path-like, no output file. */
const FILTER_FLAG = /^(?!-o$|--output)[^/>]*$/;

/** Segments of a pipeline split on unquoted single `|`; null for `||` or `|&`. */
export function splitPipes(command: string): string[] | null {
  const out: string[] = [];
  let start = 0;
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "\\") {
      i++;
    } else if (ch === "|") {
      if (command[i + 1] === "|" || command[i + 1] === "&") return null;
      out.push(command.slice(start, i));
      start = i + 1;
    }
  }
  out.push(command.slice(start));
  return out;
}

/** `elitea-cli <read> … | head -n 5 | jq '.[]'`: the first segment a read, the rest plain filters. */
function readPipeline(command: string): boolean {
  const segments = splitPipes(command);
  if (!segments) return false;
  const first = shellWords(segments[0]!);
  if (!first || first[0] !== "elitea-cli" || !readCommandOf(first.slice(1))) return false;
  return segments.slice(1).every((seg) => {
    const words = shellWords(seg);
    return Boolean(words && words.length > 0 && FILTERS.has(words[0]!) && words.slice(1).every((w) => FILTER_FLAG.test(w)));
  });
}

export function classifyCopilotCommand(command: string, opts: { deferWrites?: boolean } = {}): GateDecision {
  if (!command.includes("elitea-cli")) return "none";
  if (readPipeline(command)) return "allow";
  return opts.deferWrites ? "none" : "ask";
}

const ASK_REASON =
  "EliteA: this elitea-cli command runs an EliteA agent, changes EliteA or writes local files, so it needs your OK";

/** The preToolUse answer, in the Claude Code hook format that Copilot reads for `PreToolUse`. */
export function preToolUseOutput(input: unknown, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const i = (input ?? {}) as { tool_input?: { command?: unknown }; toolArgs?: { command?: unknown } };
  const command = i.tool_input?.command ?? i.toolArgs?.command;
  if (typeof command !== "string") return {};
  const decision = classifyCopilotCommand(command, { deferWrites: env[COPILOT_WRITES_ENV] === "copilot" });
  if (decision === "none") return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision,
      ...(decision === "ask" ? { permissionDecisionReason: ASK_REASON } : {}),
    },
  };
}

export function sessionStartOutput(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const context = env[COPILOT_CONTEXT_ENV];
  return context ? { additionalContext: context } : {};
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * `elitea-cli __copilot-hook <event>`: reads the event JSON on stdin, prints the answer, exits 0.
 * A failing preToolUse hook would deny every shell command, so any error means "no decision".
 */
export async function runCopilotHook(event: string | undefined): Promise<number> {
  let out: Record<string, unknown> = {};
  try {
    const raw = await readStdin();
    if (event === "pre-tool-use") out = preToolUseOutput(raw.trim() ? JSON.parse(raw) : {});
    else if (event === "session-start") out = sessionStartOutput();
  } catch {
    out = {};
  }
  process.stdout.write(JSON.stringify(out));
  return 0;
}
