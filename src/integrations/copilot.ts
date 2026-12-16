import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { eliteaCliHome } from "../config.js";
import { COPILOT_CONTEXT_ENV, COPILOT_HOOK_COMMAND, COPILOT_WRITES_ENV } from "../copilotGate.js";
import type { EliteaModel } from "../elitea.js";
import { writeFileAtomic } from "../fsutil.js";
import { COMMANDS, writePluginDir } from "./claudePlugin.js";
import { sessionContext, skillBody } from "./eliteaContext.js";
import type { Integration, LaunchContext } from "./types.js";

/**
 * GitHub Copilot CLI on EliteA (#7929). Spike on Copilot 1.0.125 and dev.elitea.ai, 2026-12-14:
 * - BYOK needs no GitHub sign-in and no Copilot licence. `COPILOT_OFFLINE=true` also turns off
 *   GitHub sign-in, telemetry, the GitHub MCP server and auto-update, so no request reaches GitHub.
 * - Type `openai` with the responses wire API on `<url>/llm/v1` works with tools and streaming for
 *   every project model, Claude ones too (type `anthropic` warns on every non-catalog model name).
 * - The provider comes from a providers file (COPILOT_PROVIDERS_CONFIG) so that /model lists the
 *   project's models. The file holds no secret: `apiKeyCommand` prints COPILOT_PROVIDER_API_KEY,
 *   which Copilot, like every COPILOT_PROVIDER_* variable, never passes to its shell (AC-16).
 * - `--plugin-dir` loads a `.claude-plugin` plugin: the skill, `commands/*.md` as `/elitea:*`, and its
 *   hooks: sessionStart `additionalContext` (the session context) and PreToolUse (copilotGate.ts).
 */

export const COPILOT_PROVIDER = "elitea";
/** The session's providers file: written on every launch, never in COPILOT_HOME. */
export function copilotProvidersPath(): string {
  return join(eliteaCliHome(), "copilot-providers.json");
}
export function copilotPluginDir(): string {
  return join(eliteaCliHome(), "copilot-plugin");
}

/**
 * The user's own provider and model settings (AC-18): each is set or unset for this run, so a
 * personal BYOK provider, model or providers file never reaches the EliteA session.
 */
export const COPILOT_USER_ENV = [
  "COPILOT_PROVIDER_BASE_URL",
  "COPILOT_PROVIDER_TYPE",
  "COPILOT_PROVIDER_BEARER_TOKEN",
  "COPILOT_PROVIDER_API_KEY",
  "COPILOT_PROVIDER_API_KEY_COMMAND",
  "COPILOT_PROVIDER_MODEL_ID",
  "COPILOT_PROVIDER_WIRE_MODEL",
  "COPILOT_PROVIDER_WIRE_API",
  "COPILOT_PROVIDER_TRANSPORT",
  "COPILOT_PROVIDER_HEADERS",
  "COPILOT_PROVIDER_AZURE_API_VERSION",
  "COPILOT_PROVIDER_MAX_PROMPT_TOKENS",
  "COPILOT_PROVIDER_MAX_OUTPUT_TOKENS",
  "COPILOT_PROVIDER_VISION",
  "COPILOT_MODEL",
  "COPILOT_PROVIDERS_CONFIG",
] as const;

/** The model's id in Copilot: `<provider>/<id>`, as /model and --model name it. */
export function copilotModelId(model: Pick<EliteaModel, "name">): string {
  return `${COPILOT_PROVIDER}/${model.name}`;
}

/** The providers file (Copilot's NamedProviderConfig + ProviderModelConfig). No secret in it. */
export function copilotProviders(opts: { url: string; projectId: number; models: EliteaModel[] }) {
  return {
    providers: [
      {
        name: COPILOT_PROVIDER,
        type: "openai",
        wireApi: "responses",
        baseUrl: `${opts.url}/llm/v1`,
        // Copilot sends it as `Authorization: Bearer`; the value stays in Copilot's own environment.
        apiKeyCommand: "printenv COPILOT_PROVIDER_API_KEY",
        headers: { "X-Project-Id": String(opts.projectId) },
      },
    ],
    models: opts.models.map((m) => ({
      id: m.name,
      provider: COPILOT_PROVIDER,
      name: m.display_name || m.name,
      ...(m.context_window ? { maxContextWindowTokens: m.context_window } : {}),
      ...(m.max_output_tokens ? { maxOutputTokens: m.max_output_tokens } : {}),
      capabilities: { supports: { vision: m.supports_vision, toolCalls: true, reasoningEffort: m.supports_reasoning } },
    })),
  };
}

/**
 * Copilot refuses a skill whose description is over 1024 characters ("Skill load error"), and
 * Claude's is longer, so the Copilot skill has its own, shorter one with the same triggers.
 */
export const COPILOT_SKILL_FRONTMATTER = `---
name: elitea
description: >-
  Use for anything about EliteA: the current EliteA project, user or server; EliteA projects,
  agents and pipelines (list, show, run, create, change, version, validate, delete); EliteA
  credentials, toolkits (create, test, attach to agents), chats (list, read, continue, delete),
  skills and artifact buckets and files; export, import and fork of agents, pipelines, toolkits
  and skills, chat export and import; EliteA folders (list, create, rename, pin, delete, move
  items in or out). Triggers: "which project are we in", "what agents do we
  have", "ask the … agent", "run the … pipeline", "create an agent", "change the … agent's
  instructions", "delete the … agent", "what toolkits do we have", "my chats", "upload … to the …
  bucket", "put … in the … folder", "EliteA", "my project".
---
`;

/** The Copilot skill: its frontmatter and the shared body with Copilot's wording. */
export function copilotSkill(): string {
  return COPILOT_SKILL_FRONTMATTER + skillBody("copilot");
}

/**
 * The plugin's hooks, in the Claude Code format Copilot reads from plugins. Both call the elitea-cli
 * shim (on PATH for the session), so they run this exact CLI build and need no other interpreter.
 */
export function copilotHooks(shim: string) {
  const run = (event: string) => `'${shim.replace(/'/g, `'\\''`)}' ${COPILOT_HOOK_COMMAND} ${event}`;
  return {
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: run("session-start") }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: run("pre-tool-use") }] }],
    },
  };
}

export function copilotPluginFiles(shim: string): Record<string, string> {
  return {
    ".claude-plugin/plugin.json":
      JSON.stringify({ name: "elitea", description: "EliteA projects and agents from GitHub Copilot CLI, via elitea-cli" }, null, 2) + "\n",
    "skills/elitea/SKILL.md": copilotSkill(),
    "hooks/hooks.json": JSON.stringify(copilotHooks(shim), null, 2) + "\n",
    ...Object.fromEntries(Object.entries(COMMANDS).map(([name, body]) => [`commands/${name}`, body])),
  };
}

/**
 * How write and run commands are approved (AC-15b): in `copilot -p` (no one to ask) with
 * --allow-all-tools / --allow-all / --yolo, the hook leaves them to Copilot's own rules so the
 * user's choice applies; otherwise the hook asks. Interactive sessions always ask.
 */
export function copilotWritesMode(extraArgs: string[]): "ask" | "copilot" {
  const end = extraArgs.indexOf("--");
  const args = end < 0 ? extraArgs : extraArgs.slice(0, end);
  const prompt = args.some((a) => a === "-p" || a === "--prompt" || a.startsWith("--prompt="));
  const allowAll = args.some((a) => a === "--allow-all-tools" || a === "--allow-all" || a === "--yolo");
  return prompt && allowAll ? "copilot" : "ask";
}

/** Copilot's project skill folders (AC-13b): a repo's own `elitea` skill wins over the plugin's. */
export function repoEliteaSkill(cwd: string = process.cwd()): string | undefined {
  for (const dir of [".github/skills", ".claude/skills", ".agents/skills"]) {
    const path = join(cwd, dir, "elitea", "SKILL.md");
    if (existsSync(path)) return join(dir, "elitea", "SKILL.md");
  }
  return undefined;
}

export const copilot: Integration = {
  name: "copilot",
  aliases: ["github-copilot", "copilot-cli"],
  displayName: "GitHub Copilot CLI",
  listLabel: "copilot (github-copilot)",
  family: "openai",
  usesFastModel: false,
  binary: { name: "copilot", fallbacks: [join(homedir(), ".local", "bin", "copilot")] },
  installHint: "npm install -g @github/copilot",
  // Tested with 1.0.125 (#7929). The providers file with apiKeyCommand and headers is from 1.0.109,
  // COPILOT_OFFLINE from 1.0.118, hook "ask" prompts from 1.0.97; 1.0.122 is the oldest the story names.
  minVersion: "1.0.122",
  versionPattern: /(\d+\.\d+\.\d+)/,
  launchNote: "GitHub Copilot CLI gets EliteA models and the EliteA context: agents, pipelines, chats, toolkits and credentials.",
  probe: {
    path: "/llm/v1/responses",
    body: (model) => ({ model, input: "ping", max_output_tokens: 16 }),
  },

  async prepare(ctx: LaunchContext) {
    const providersPath = copilotProvidersPath();
    await writeFileAtomic(
      providersPath,
      JSON.stringify(copilotProviders({ url: ctx.url, projectId: ctx.projectId, models: ctx.catalog.items }), null, 2) + "\n",
    );
    const env: Record<string, string | undefined> = Object.fromEntries(COPILOT_USER_ENV.map((k) => [k, undefined]));
    Object.assign(env, {
      COPILOT_PROVIDERS_CONFIG: providersPath,
      // Read by the providers file's apiKeyCommand; Copilot strips it from its shell's environment.
      COPILOT_PROVIDER_API_KEY: ctx.token,
      // No GitHub sign-in, telemetry, GitHub MCP server, web tools or auto-update (AC-2a).
      COPILOT_OFFLINE: "true",
    });
    const args = ["--model", copilotModelId(ctx.model)];
    if (ctx.tools) {
      const pluginDir = copilotPluginDir();
      await writePluginDir(pluginDir, copilotPluginFiles(join(ctx.tools.shimDir, "elitea-cli")));
      args.push("--plugin-dir", pluginDir);
      env.PATH = [ctx.tools.shimDir, process.env.PATH].filter(Boolean).join(delimiter);
      // The shim reads the token from the store itself; it only needs to know which environment.
      if (ctx.environment) env.ELITEA_CLI_ENV = ctx.environment;
      env[COPILOT_CONTEXT_ENV] = sessionContext(ctx);
      env[COPILOT_WRITES_ENV] = copilotWritesMode(ctx.extraArgs);
    }
    // The user's args come last, so their own --model or flags win.
    return { args: [...args, ...ctx.extraArgs], env };
  },
};
