import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COPILOT_CONTEXT_ENV,
  COPILOT_WRITES_ENV,
  classifyCopilotCommand,
  preToolUseOutput,
  readCommandOf,
  sessionStartOutput,
  shellWords,
  splitPipes,
} from "../src/copilotGate.js";
import { COMMANDS } from "../src/integrations/claudePlugin.js";
import {
  COPILOT_SKILL_FRONTMATTER,
  COPILOT_USER_ENV,
  copilot,
  copilotHooks,
  copilotPluginFiles,
  copilotProviders,
  copilotSkill,
  copilotWritesMode,
  repoEliteaSkill,
} from "../src/integrations/copilot.js";
import { ASK_COMMANDS, READ_COMMANDS, sessionContext, skillBody } from "../src/integrations/eliteaContext.js";
import { findIntegration } from "../src/integrations/registry.js";
import type { LaunchContext } from "../src/integrations/types.js";
import { catalog, modelNamed } from "./fixtures.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const sections = (text: string) => [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]);

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "elitea-cli-copilot-"));
  process.env.ELITEA_CLI_HOME = home;
});
afterEach(async () => {
  delete process.env.ELITEA_CLI_HOME;
  await rm(home, { recursive: true, force: true });
});

function ctx(overrides: Partial<LaunchContext> = {}): LaunchContext {
  return {
    bin: "/usr/local/bin/copilot",
    url: "https://next.elitea.ai",
    token: "pat-secret-token",
    projectId: 4,
    catalog,
    model: modelNamed("global.openai.gpt-5.6-terra"),
    fastModel: modelNamed("global.openai.gpt-5.6-terra"),
    extraArgs: [],
    ...overrides,
  };
}

describe("copilot integration (#7929)", () => {
  it("is found as copilot, github-copilot and copilot-cli (AC-1)", () => {
    for (const n of ["copilot", "github-copilot", "GitHub-Copilot", "copilot-cli"]) expect(findIntegration(n)?.name).toBe("copilot");
    expect(copilot.listLabel).toBe("copilot (github-copilot)");
    expect(copilot.displayName).toBe("GitHub Copilot CLI");
    expect(copilot.installHint).toBe("npm install -g @github/copilot");
    expect(copilot.versionPattern.exec("GitHub Copilot CLI 1.0.125.\nRun 'copilot update'")?.[1]).toBe("1.0.125");
  });

  it("--check probes the responses API Copilot uses (AC-7)", () => {
    expect(copilot.probe.path).toBe("/llm/v1/responses");
    expect(copilot.probe.body("m")).toEqual({ model: "m", input: "ping", max_output_tokens: 16 });
  });

  it("points Copilot at a providers file; the token only in COPILOT_PROVIDER_API_KEY, offline (AC-2, AC-2a)", async () => {
    const spec = await copilot.prepare(ctx({ extraArgs: ["-p", "explain this repo"] }));
    expect(spec.args).toEqual(["--model", "elitea/global.openai.gpt-5.6-terra", "-p", "explain this repo"]);
    expect(spec.env).toMatchObject({
      COPILOT_PROVIDERS_CONFIG: join(home, "copilot-providers.json"),
      COPILOT_PROVIDER_API_KEY: "pat-secret-token",
      COPILOT_OFFLINE: "true",
    });
    const file = await readFile(join(home, "copilot-providers.json"), "utf8");
    expect(file).not.toContain("pat-secret-token");
    expect(JSON.parse(file)).toEqual(copilotProviders({ url: "https://next.elitea.ai", projectId: 4, models: catalog.items }));
  });

  it("sets or unsets each of the user's own provider and model variables (AC-18)", async () => {
    const spec = await copilot.prepare(ctx());
    for (const k of COPILOT_USER_ENV) expect(k in spec.env, k).toBe(true);
    const set = Object.entries(spec.env).filter(([k, v]) => (COPILOT_USER_ENV as readonly string[]).includes(k) && v !== undefined);
    expect(Object.fromEntries(set)).toEqual({
      COPILOT_PROVIDERS_CONFIG: join(home, "copilot-providers.json"),
      COPILOT_PROVIDER_API_KEY: "pat-secret-token",
    });
  });

  it("the providers file: openai type, responses API, X-Project-Id, every project model (AC-3)", () => {
    const p = copilotProviders({ url: "https://next.elitea.ai", projectId: 12, models: catalog.items });
    expect(p.providers).toEqual([
      {
        name: "elitea",
        type: "openai",
        wireApi: "responses",
        baseUrl: "https://next.elitea.ai/llm/v1",
        apiKeyCommand: "printenv COPILOT_PROVIDER_API_KEY",
        headers: { "X-Project-Id": "12" },
      },
    ]);
    expect(p.models.map((m) => m.id)).toEqual(catalog.items.map((m) => m.name));
    expect(p.models[3]).toEqual({
      id: "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
      provider: "elitea",
      name: "Anthropic Claude Haiku 4.5",
      maxContextWindowTokens: 200_000,
      maxOutputTokens: 64_000,
      capabilities: { supports: { vision: false, toolCalls: true, reasoningEffort: false } },
    });
  });

  it("the EliteA context: plugin dir, shim on PATH, environment, session context (AC-10)", async () => {
    const shimDir = join(home, "bin");
    const spec = await copilot.prepare(ctx({ tools: { shimDir, pluginDir: "/unused" }, environment: "dev", userName: "Ada", projectName: "Team" }));
    const pluginDir = join(home, "copilot-plugin");
    expect(spec.args).toEqual(["--model", "elitea/global.openai.gpt-5.6-terra", "--plugin-dir", pluginDir]);
    expect(spec.env.PATH?.split(":")[0]).toBe(shimDir);
    expect(spec.env.ELITEA_CLI_ENV).toBe("dev");
    expect(spec.env[COPILOT_CONTEXT_ENV]).toBe(sessionContext({ url: "https://next.elitea.ai", projectId: 4, userName: "Ada", projectName: "Team" }));
    expect(spec.env[COPILOT_WRITES_ENV]).toBe("ask");
    const files = copilotPluginFiles(join(shimDir, "elitea-cli"));
    for (const [path, content] of Object.entries(files)) expect(await readFile(join(pluginDir, path), "utf8"), path).toBe(content);
  });

  it("the user's args come last, so their own --model wins", async () => {
    const spec = await copilot.prepare(ctx({ extraArgs: ["--model", "elitea/x"] }));
    expect(spec.args.slice(-2)).toEqual(["--model", "elitea/x"]);
  });
});

describe("copilot plugin (#7929)", () => {
  it("ships the manifest, the Copilot skill, the hooks and the /elitea:* commands (open question 5)", () => {
    const files = copilotPluginFiles("/h/bin/elitea-cli");
    expect(Object.keys(files).sort()).toEqual([
      ".claude-plugin/plugin.json",
      "commands/agents.md",
      "commands/chat.md",
      "commands/projects.md",
      "commands/toolkits.md",
      "hooks/hooks.json",
      "skills/elitea/SKILL.md",
    ]);
    expect(JSON.parse(files[".claude-plugin/plugin.json"]!).name).toBe("elitea");
    for (const name of Object.keys(COMMANDS)) expect(files[`commands/${name}`]).toBe(COMMANDS[name]);
    expect(files["skills/elitea/SKILL.md"]).toBe(COPILOT_SKILL_FRONTMATTER + skillBody("copilot"));
  });

  it("the skill description fits Copilot's 1024-character limit and keeps the triggers", () => {
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(copilotSkill())![1]!;
    expect(fm).toMatch(/^name: elitea$/m);
    const description = fm.split("description: >-\n")[1]!.replace(/\n\s*/g, " ").trim();
    expect(description.length).toBeLessThanOrEqual(1024);
    for (const t of ["what agents do we have", "ask the … agent", "run the … pipeline", "my chats", "EliteA"]) expect(description).toContain(t);
  });

  it("hooks call the shim, quoted, for session start and every Bash call", () => {
    expect(copilotHooks("/my home/bin/elitea-cli")).toEqual({
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "'/my home/bin/elitea-cli' __copilot-hook session-start" }] }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "'/my home/bin/elitea-cli' __copilot-hook pre-tool-use" }] }],
      },
    });
  });

  it("the Copilot skill: every Claude section plus Approvals before Using the answer", () => {
    const claude = sections(skillBody("claude"));
    const text = copilotSkill();
    const own = sections(text);
    expect(own.filter((s) => s !== "Approvals")).toEqual(claude);
    expect(own.indexOf("Approvals")).toBe(own.indexOf("Using the answer") - 1);
    expect(text).not.toContain("Bash timeout");
    expect(text).not.toContain("require_escalated");
    expect(text).toContain("read_bash");
    expect(text).not.toMatch(/\$\{/);
  });

  it("names every read and ask command, like the Codex skill", () => {
    const text = skillBody("copilot");
    for (const c of [...READ_COMMANDS, ...ASK_COMMANDS]) {
      expect(text.includes(`elitea-cli ${c}`) || text.includes(`\`${c}`) || text.includes(` ${c} `), c).toBe(true);
    }
  });
});

describe("copilot permission gate (#7929 AC-14, AC-15)", () => {
  it("every read command runs with no prompt, with its arguments and flags", () => {
    for (const c of READ_COMMANDS) {
      expect(classifyCopilotCommand(`elitea-cli ${c}`), c).toBe("allow");
      expect(classifyCopilotCommand(`elitea-cli ${c} --json --project "Team A"`), c).toBe("allow");
    }
    expect(classifyCopilotCommand('elitea-cli agents get "Release bot" -o json')).toBe("allow");
    expect(classifyCopilotCommand("  elitea-cli chats show 5821 --last 5")).toBe("allow");
  });

  it("every ask command asks, however it is written", () => {
    for (const c of ASK_COMMANDS) {
      expect(classifyCopilotCommand(`elitea-cli ${c}`), c).toBe("ask");
      expect(classifyCopilotCommand(`elitea-cli ${c} 1 --yes`), c).toBe("ask");
    }
    // A bare group with a subcommand after flags reaches that subcommand.
    expect(classifyCopilotCommand("elitea-cli agents --json delete 1 --yes")).toBe("ask");
    expect(classifyCopilotCommand("elitea-cli artifacts buckets --json delete b --yes")).toBe("ask");
    // A future verb nobody listed asks too: the read list is the allow-list.
    expect(classifyCopilotCommand("elitea-cli agents frobnicate 1")).toBe("ask");
  });

  it("asks for a read command wrapped in anything that could run something else", () => {
    for (const cmd of [
      "elitea-cli agents list; elitea-cli agents delete 1 --yes",
      "elitea-cli agents list && elitea-cli chats delete 2 --yes",
      "elitea-cli agents list || rm -rf x",
      "cd /tmp && elitea-cli agents list",
      "elitea-cli agents get 1 -o yaml > agent.yaml",
      "elitea-cli agents list $(elitea-cli agents delete 1)",
      "elitea-cli agents list `id`",
      'elitea-cli agents list "$HOME"',
      "env elitea-cli agents delete 1",
      "sh -c 'elitea-cli agents delete 1'",
      "node /x/cli.js agents list # elitea-cli",
      "elitea-cli agents list\nelitea-cli agents delete 1",
      "elitea-cli agents list | sh",
      "elitea-cli agents list | tee out.json",
      "elitea-cli agents list | sort -o /tmp/x",
      "elitea-cli agents list |& cat",
      "elitea-cli agents list | xargs elitea-cli agents delete",
    ]) {
      expect(classifyCopilotCommand(cmd), cmd).toBe("ask");
    }
  });

  it("lets a read command through when it is only piped into filters", () => {
    for (const cmd of [
      "elitea-cli agents list --json | head -c 3000",
      "elitea-cli agents list --json | jq '.[] | {id, name}'",
      "elitea-cli toolkits list --json | grep -i jira | wc -l",
    ]) {
      expect(classifyCopilotCommand(cmd), cmd).toBe("allow");
    }
    expect(classifyCopilotCommand("elitea-cli agents delete 1 --yes | head")).toBe("ask");
  });

  it("leaves other commands to Copilot's own rules", () => {
    expect(classifyCopilotCommand("git status")).toBe("none");
    expect(classifyCopilotCommand("ls -la")).toBe("none");
  });

  it("-p with --allow-all-tools: write commands follow Copilot's rules, reads stay allowed (AC-15b)", () => {
    expect(classifyCopilotCommand("elitea-cli agents delete 1 --yes", { deferWrites: true })).toBe("none");
    expect(classifyCopilotCommand("elitea-cli agents list", { deferWrites: true })).toBe("allow");
    expect(copilotWritesMode(["-p", "hi", "--allow-all-tools"])).toBe("copilot");
    expect(copilotWritesMode(["--prompt=hi", "--yolo"])).toBe("copilot");
    expect(copilotWritesMode(["-p", "hi", "--allow-all"])).toBe("copilot");
    // Interactive sessions always ask, even with allow-all; and -p alone can't approve.
    expect(copilotWritesMode(["--allow-all-tools"])).toBe("ask");
    expect(copilotWritesMode(["-p", "hi"])).toBe("ask");
    expect(copilotWritesMode(["-p", "hi", "--allow-tool", "shell(elitea-cli)"])).toBe("ask");
    expect(copilotWritesMode([])).toBe("ask");
  });

  it("parses commands the way the shell would", () => {
    expect(shellWords(`elitea-cli agents chat 42 "say \\"hi\\"" --json`)).toEqual(["elitea-cli", "agents", "chat", "42", 'say "hi"', "--json"]);
    expect(shellWords("elitea-cli agents get 'Release bot'")).toEqual(["elitea-cli", "agents", "get", "Release bot"]);
    expect(shellWords("elitea-cli 'unclosed")).toBeNull();
    expect(splitPipes("a | jq '.[] | .x' | head")).toEqual(["a ", " jq '.[] | .x' ", " head"]);
    expect(splitPipes("a || b")).toBeNull();
    expect(readCommandOf(["agents", "--help"])).toBe("help");
    expect(readCommandOf([])).toBe("help");
    expect(readCommandOf(["agents", "delete", "1", "--", "--help"])).toBeUndefined();
  });

  it("answers in the hook format Copilot reads", () => {
    const input = (command: string) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
    expect(preToolUseOutput(input("elitea-cli agents list --json"), {})).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
    });
    const ask = preToolUseOutput(input("elitea-cli chats delete 5 --yes"), {}) as { hookSpecificOutput: Record<string, string> };
    expect(ask.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(ask.hookSpecificOutput.permissionDecisionReason).toMatch(/^EliteA: /);
    expect(preToolUseOutput(input("elitea-cli chats delete 5 --yes"), { [COPILOT_WRITES_ENV]: "copilot" })).toEqual({});
    expect(preToolUseOutput(input("git push"), {})).toEqual({});
    // Copilot's own field names, too.
    expect(preToolUseOutput({ toolName: "bash", toolArgs: { command: "elitea-cli status" } }, {})).toMatchObject({
      hookSpecificOutput: { permissionDecision: "allow" },
    });
    expect(preToolUseOutput({}, {})).toEqual({});
  });

  it("sessionStart gives the session context as additionalContext", () => {
    expect(sessionStartOutput({ [COPILOT_CONTEXT_ENV]: "ctx" })).toEqual({ additionalContext: "ctx" });
    expect(sessionStartOutput({})).toEqual({});
  });

  // Needs `npm run build` (dist/cli.js): skipped on a fresh checkout.
  it.skipIf(!existsSync(CLI))("the hook entry answers without a login and never fails", async () => {
    const env = { ...process.env, ELITEA_CLI_HOME: "/nonexistent-elitea-cli-home", ELITEA_CLI_NO_KEYCHAIN: "1", [COPILOT_CONTEXT_ENV]: "hello" };
    const hook = (event: string, stdin: string) =>
      new Promise<{ code: number | null; out: string }>((resolve) => {
        const child = execFile(process.execPath, [CLI, "__copilot-hook", event], { env }, (err, out) =>
          resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out }),
        );
        child.stdin!.end(stdin);
      });
    expect(JSON.parse((await hook("pre-tool-use", JSON.stringify({ tool_input: { command: "elitea-cli agents delete 1" } }))).out)).toMatchObject({
      hookSpecificOutput: { permissionDecision: "ask" },
    });
    expect(await hook("pre-tool-use", "not json")).toEqual({ code: 0, out: "{}" });
    expect(JSON.parse((await hook("session-start", "{}")).out)).toEqual({ additionalContext: "hello" });
  }, 30_000);
});

describe("a repo's own elitea skill (AC-13b)", () => {
  it("is found in Copilot's project skill folders", async () => {
    expect(repoEliteaSkill(home)).toBeUndefined();
    await mkdir(join(home, ".github", "skills", "elitea"), { recursive: true });
    await writeFile(join(home, ".github", "skills", "elitea", "SKILL.md"), "---\nname: elitea\n---\n");
    expect(repoEliteaSkill(home)).toBe(join(".github", "skills", "elitea", "SKILL.md"));
  });
});

