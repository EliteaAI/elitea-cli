/** Scoped-token operation a command needs (AC-9); undefined = the platform names none. */
export type TokenOperation = "build" | "run";

/**
 * Per-invocation state set by the cli.ts preAction hook: global flags, CLI settings and what the
 * command is about, for error texts and output defaults. One process runs one command.
 * No imports: every module may read it.
 */
export interface RunContext {
  debug: boolean;
  quiet: boolean;
  yes: boolean;
  /** False with --no-color (NO_COLOR and `settings.color` are read by colorEnabled). */
  color: boolean;
  /** The command prints JSON: errors go to stderr as one JSON line (AC-7c). */
  json: boolean;
  /** `settings` of the config file (config.ts). */
  settings: Record<string, unknown>;
  /** The project the command works in, once known (for 403 texts). */
  projectId?: number;
  operation?: TokenOperation;
  /** Extra exact key names masked in --debug output (fields a type schema marks secret). */
  secretKeys: string[];
  /** Secret values this command handles (credentials --secret): removed from any text it prints. */
  secretValues: string[];
  /** The option that reads stdin in this command (AC-21b). */
  stdinOwner?: string;
}

function fresh(): RunContext {
  return { debug: false, quiet: false, yes: false, color: true, json: false, settings: {}, secretKeys: [], secretValues: [] };
}

export const ctx: RunContext = fresh();

/** Back to defaults (tests). */
export function resetContext(): void {
  for (const key of Object.keys(ctx)) delete (ctx as unknown as Record<string, unknown>)[key];
  Object.assign(ctx, fresh());
}

export function isDebug(): boolean {
  return ctx.debug || Boolean(process.env.ELITEA_CLI_DEBUG);
}

/** Colours allowed: not disabled by --no-color, NO_COLOR or `settings.color: never`. */
export function colorEnabled(): boolean {
  return ctx.color && !process.env.NO_COLOR && ctx.settings.color !== "never";
}

// #7978 open question 2: token_scope.py names only a schedule's `/run` (Run now, and a webhook's
// sample run) as `run`; every other schedule write — test_run and decision too — is `build`.
const RUN_COMMANDS = ["agents run", "agents chat", "pipelines run", "skills run", "chats send", "toolkits test", "credentials test", "schedules run", "webhooks test"];
const BUILD_COMMANDS = [
  ...["agents", "pipelines", "skills"].flatMap((r) => ["create", "update", "edit", "delete", "version create", "version default"].map((v) => `${r} ${v}`)),
  "agents toolkits add",
  "agents toolkits remove",
  // #7930: skill writes are `build` too (AC-23; open question 3 asks which one the platform checks).
  "skills push",
  "skills import",
  "agents skills add",
  "agents skills remove",
  "agents subagents add",
  "agents subagents remove",
  ...["toolkits", "credentials"].flatMap((r) => ["create", "update", "delete"].map((v) => `${r} ${v}`)),
  // Artifact writes are `build` for scoped tokens (no artifacts route is named in token_scope.py).
  ...["buckets create", "buckets retention", "buckets delete", "upload", "rm", "mv"].map((v) => `artifacts ${v}`),
  ...["schedules", "webhooks"].flatMap((r) => ["create", "update", "edit", "delete", "pause", "resume", "decide"].map((v) => `${r} ${v}`)),
  "schedules test-run",
  "webhooks rotate-secret",
  // #7980: import and fork create items in the project; exports only read.
  ...["agents", "pipelines", "toolkits"].flatMap((r) => ["import", "fork"].map((v) => `${r} ${v}`)),
  "skills fork",
  // #7997: folder writes change the project (no social route is named in token_scope.py).
  ...["create", "rename", "pin", "unpin", "move", "remove", "delete"].map((v) => `folders ${v}`),
  ...["agents", "pipelines", "skills", "toolkits", "credentials"].map((r) => `${r} move`),
];

/** The scoped-token operation for a command path like "agents run" (AC-9 table). */
export function operationFor(path: string): TokenOperation | undefined {
  if (RUN_COMMANDS.includes(path)) return "run";
  if (BUILD_COMMANDS.includes(path)) return "build";
  return undefined;
}
