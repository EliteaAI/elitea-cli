import { chmod, readdir, rm } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { eliteaCliHome } from "../config.js";
import { writeFileAtomic } from "../fsutil.js";
import { ASK_COMMANDS, READ_COMMANDS, SKILL_FRONTMATTER, sessionContext, skillBody } from "./eliteaContext.js";

export { ASK_COMMANDS, READ_COMMANDS, sessionContext };

/**
 * EliteA context for Claude Code: an `elitea-cli` shim for Claude's shell and a plugin
 * (skill + slash commands) passed with `--plugin-dir`. Everything lives under
 * ELITEA_CLI_HOME and is rewritten on every launch; nothing is written into ~/.claude.
 */
export interface ClaudeTools {
  /** Directory holding the `elitea-cli` shim; prepended to Claude's PATH. */
  shimDir: string;
  pluginDir: string;
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * `--disable-warning` exists from Node 20.11 / 21.3. Inside Codex's network proxy Node 22 prints
 * `[UNDICI-EHPA] EnvHttpProxyAgent is experimental` on every call (#7928); the shim hides only that one.
 */
export function supportsDisableWarning(version: string = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 21 || (major === 21 && minor >= 3) || (major === 20 && minor >= 11);
}

/** Runs this exact CLI build, so Claude's and Codex's calls match the version that launched it. */
export function shimScript(nodePath: string, cliPath: string, nodeVersion: string = process.versions.node): string {
  const flag = supportsDisableWarning(nodeVersion) ? " --disable-warning=UNDICI-EHPA" : "";
  return `#!/bin/sh\nexec ${shQuote(nodePath)}${flag} ${shQuote(cliPath)} "$@"\n`;
}

export const PLUGIN_JSON = {
  name: "elitea",
  description: "EliteA projects and agents from Claude Code, via elitea-cli",
};

const SKILL = SKILL_FRONTMATTER + skillBody("claude");

/** The /elitea:* slash commands; Copilot loads the same files from its plugin (#7929). */
export const COMMANDS: Record<string, string> = {
  "agents.md": `---
description: List EliteA agents and pipelines in the active project
argument-hint: "[search text] [--project <id|name>]"
---
List the EliteA agents and pipelines. Arguments: $ARGUMENTS

Run \`elitea-cli agents list --json\`. If the arguments contain search text, add \`--search "<text>"\`;
if they name a project, add \`--project <id|name>\`.
Show a compact table: id, name, type (agent or pipeline), a one-line description.
`,
  "projects.md": `---
description: List your EliteA projects and show the active one
---
Run \`elitea-cli projects --json\` and \`elitea-cli status\`. Show the projects as a compact table
(id, name) and mark the active project from \`status\`. Don't switch projects.
`,
  "toolkits.md": `---
description: List EliteA toolkits in the active project, or the tools of one
argument-hint: "[toolkit | search text] [--project <id|name>]"
---
List the EliteA toolkits. Arguments: $ARGUMENTS

Without arguments run \`elitea-cli toolkits list --json\` and show a compact table: id, name, type,
credential. If the arguments name one toolkit (an id or an exact name), run
\`elitea-cli toolkits tools <toolkit> --json\` instead and show its tools, marking the selected
ones. A toolkit type (jira, github…): add \`--type <type>\`; other text: \`--search "<text>"\`. If
they name a project, add \`--project <id|name>\`. Run each command as is, without pipes. Don't
change anything.
`,
  "chat.md": `---
description: Send a message to an EliteA agent and show its answer
argument-hint: <agent> <message>
---
Send a message to an EliteA agent. Arguments: $ARGUMENTS

The first argument (a quoted phrase, a name or an id) is the agent; the rest is the message.
If the agent is unclear, run \`elitea-cli agents list --json\` and pick the matching one.
For a pipeline (\`agent_type: "pipeline"\`) run \`elitea-cli pipelines run <pipeline> "<message>" -o json\`;
otherwise run \`elitea-cli agents chat <agent> "<message>" --json\`, as the \`elitea\` skill describes. If this
session already talked to the same agent about the same task, add
\`--conversation <conversation_id>\` from the previous result.
Show the agent's answer as is, then add your own comment only if it helps.
`,
};

/** Relative path → file content, for the whole plugin. */
export function pluginFiles(): Record<string, string> {
  return {
    ".claude-plugin/plugin.json": JSON.stringify(PLUGIN_JSON, null, 2) + "\n",
    "skills/elitea/SKILL.md": SKILL,
    ...Object.fromEntries(Object.entries(COMMANDS).map(([name, body]) => [`commands/${name}`, body])),
  };
}

/** Writes a plugin directory that is ours alone, dropping files an older elitea-cli generated. */
export async function writePluginDir(pluginDir: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await writeFileAtomic(join(pluginDir, path), content);
  }
  for (const entry of await readdir(pluginDir, { recursive: true, withFileTypes: true })) {
    const path = relative(pluginDir, join(entry.parentPath, entry.name)).split(sep).join("/");
    if (entry.isFile() && !(path in files)) await rm(join(pluginDir, path), { force: true });
  }
}

export async function writeClaudeTools(
  opts: { home?: string; nodePath?: string; cliPath: string },
): Promise<ClaudeTools> {
  const home = opts.home ?? eliteaCliHome();
  const shimDir = join(home, "bin");
  const pluginDir = join(home, "claude-plugin");

  const shim = join(shimDir, "elitea-cli");
  await writeFileAtomic(shim, shimScript(opts.nodePath ?? process.execPath, opts.cliPath), { mode: 0o755 });
  await chmod(shim, 0o755);
  await writePluginDir(pluginDir, pluginFiles());
  return { shimDir, pluginDir };
}

/**
 * Exactly the read commands run without a prompt (AC-23). A bare `agents` is allowed only with
 * no arguments: `agents --json delete 1` reaches the delete subcommand, so no `agents:*` prefix.
 * Anything not allowed prompts in Claude Code's default mode; ASK_COMMANDS prompt in every mode.
 */
/** Groups that list when run alone: allowed only exactly, since a prefix would reach their write subcommands. */
const BARE_ONLY = new Set<string>(["agents", "skills", "artifacts buckets", "schedules", "webhooks"]);

export const ELITEA_PERMISSIONS = {
  allow: READ_COMMANDS.flatMap((c) => (BARE_ONLY.has(c) ? [`Bash(elitea-cli ${c})`] : [`Bash(elitea-cli ${c})`, `Bash(elitea-cli ${c}:*)`])),
  ask: ASK_COMMANDS.map((c) => `Bash(elitea-cli ${c}:*)`),
};
