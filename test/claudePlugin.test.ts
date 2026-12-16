import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ELITEA_PERMISSIONS, READ_COMMANDS, pluginFiles, sessionContext, shimScript, supportsDisableWarning, writeClaudeTools } from "../src/integrations/claudePlugin.js";

describe("claude plugin", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "elitea-cli-plugin-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("writes the shim and the plugin under the elitea-cli home", async () => {
    const tools = await writeClaudeTools({ home, nodePath: "/usr/bin/node", cliPath: "/opt/elitea cli/dist/cli.js" });
    expect(tools).toEqual({ shimDir: join(home, "bin"), pluginDir: join(home, "claude-plugin") });

    const shim = join(home, "bin", "elitea-cli");
    expect(await readFile(shim, "utf8")).toBe(`#!/bin/sh\nexec '/usr/bin/node' --disable-warning=UNDICI-EHPA '/opt/elitea cli/dist/cli.js' "$@"\n`);
    expect((await stat(shim)).mode & 0o111).toBe(0o111);

    for (const path of Object.keys(pluginFiles())) {
      expect(await readFile(join(home, "claude-plugin", path), "utf8")).toBe(pluginFiles()[path]);
    }
    expect(JSON.parse(await readFile(join(home, "claude-plugin", ".claude-plugin", "plugin.json"), "utf8")).name).toBe("elitea");
  });

  it("is idempotent and removes files an older version generated", async () => {
    await writeClaudeTools({ home, cliPath: "/x/cli.js" });
    const stale = join(home, "claude-plugin", "commands", "elitea-agents.md");
    await writeFile(stale, "old");
    await writeClaudeTools({ home, cliPath: "/x/cli.js" });
    await expect(stat(stale)).rejects.toThrow();
    await expect(stat(join(home, "claude-plugin", "commands", "agents.md"))).resolves.toBeDefined();
  });

  it("ships the skill and the four slash commands", () => {
    expect(Object.keys(pluginFiles()).sort()).toEqual([
      ".claude-plugin/plugin.json",
      "commands/agents.md",
      "commands/chat.md",
      "commands/projects.md",
      "commands/toolkits.md",
      "skills/elitea/SKILL.md",
    ]);
    const skill = pluginFiles()["skills/elitea/SKILL.md"]!;
    expect(skill).toMatch(/^---\nname: elitea\n/);
    expect(skill).toContain("elitea-cli agents chat <agent id or name>");
    expect(skill).toContain("--conversation");
    expect(skill).toContain("elitea-cli pipelines run <pipeline id or name>");
    expect(skill).not.toContain("pipelines are not listed");
  });

  it("teaches the story 04 commands the way they work without a terminal", () => {
    const skill = pluginFiles()["skills/elitea/SKILL.md"]!;
    for (const cmd of [
      "elitea-cli agents create -f <file>",
      "elitea-cli pipelines create --name",
      "elitea-cli agents update <agent> -f <file> --dry-run",
      "elitea-cli pipelines update <pipeline> --yaml <file>",
      "elitea-cli agents version create <agent>",
      "elitea-cli agents version default <agent>",
      "elitea-cli pipelines validate -f <file> -o json",
      "elitea-cli agents delete <id> --yes",
      "--replace-with <version>",
    ]) {
      expect(skill).toContain(cmd);
    }
    // `edit` needs a terminal: Claude must use get → file → update instead.
    expect(skill).toContain("never use `edit`");
    // Each command named in the skill exists in the CLI (cli.ts registers them).
    expect(skill).toContain("only after the user confirmed");
  });

  it("skills: reads run unasked, runs and writes ask, and the skill text teaches get → update --dry-run (#7932 AC-27, AC-27a)", () => {
    const { allow, ask } = ELITEA_PERMISSIONS;
    for (const read of ["skills list", "skills get", "skills versions"]) expect(allow).toContain(`Bash(elitea-cli ${read}:*)`);
    // Bare `skills` lists; `skills:*` would also let `skills --json delete 1` through.
    expect(allow).toContain("Bash(elitea-cli skills)");
    expect(allow).not.toContain("Bash(elitea-cli skills:*)");
    for (const write of ["run", "create", "update", "edit", "delete", "version create", "version default"]) {
      expect(ask).toContain(`Bash(elitea-cli skills ${write}:*)`);
    }
    const skill = pluginFiles()["skills/elitea/SKILL.md"]!;
    expect(skill).toContain("## Skills");
    for (const text of [
      "elitea-cli skills get <skill> -o yaml > <file>",
      "elitea-cli skills update <skill> -f <file> --dry-run",
      "elitea-cli skills run <skill>",
      "no tools are available",
      "never use `skills edit`",
    ]) {
      expect(skill).toContain(text);
    }
  });

  it("runs only read commands without a prompt and asks before any run or change (AC-23)", () => {
    const { allow, ask } = ELITEA_PERMISSIONS;
    expect(allow).toContain("Bash(elitea-cli agents)");
    expect(allow).toContain("Bash(elitea-cli agents list:*)");
    expect(allow).toContain("Bash(elitea-cli pipelines get:*)");
    expect(allow).toContain("Bash(elitea-cli env list:*)");
    // No resource-wide prefix: `agents:*` would also allow agents delete/create/run.
    for (const broad of ["agents", "pipelines", "skills", "toolkits", "credentials", "chats", "env", "config", "api"]) {
      expect(allow).not.toContain(`Bash(elitea-cli ${broad}:*)`);
    }
    for (const cmd of ["agents run", "agents chat", "agents delete", "agents create", "pipelines run", "api", "env remove", "chats send"]) {
      expect(ask).toContain(`Bash(elitea-cli ${cmd}:*)`);
    }
    // ask beats allow in Claude Code: no ask rule may cover a read command.
    for (const rule of ask) {
      const prefix = rule.slice("Bash(elitea-cli ".length, -":*)".length);
      expect(READ_COMMANDS.filter((c) => c === prefix || c.startsWith(`${prefix} `))).toEqual([]);
    }
  });

  it("shim hides only Node's proxy warning, and only where Node has --disable-warning (#7928)", () => {
    expect(shimScript("/n", "/c.js", "22.12.0")).toBe(`#!/bin/sh\nexec '/n' --disable-warning=UNDICI-EHPA '/c.js' "$@"\n`);
    for (const v of ["20.11.0", "21.3.0", "24.5.0"]) expect(supportsDisableWarning(v)).toBe(true);
    for (const v of ["20.10.0", "21.2.0", "18.20.0"]) expect(supportsDisableWarning(v)).toBe(false);
    expect(shimScript("/n", "/c.js", "20.10.0")).toBe(`#!/bin/sh\nexec '/n' '/c.js' "$@"\n`);
  });

  it("shim quotes paths with single quotes", () => {
    expect(shimScript("/n", "/it's/cli.js")).toContain(`'/it'\\''s/cli.js'`);
  });

  it("shim runs the CLI with the given arguments", async () => {
    const script = join(home, "echo.js");
    await writeFile(script, "console.log(JSON.stringify(process.argv.slice(2)))");
    const { shimDir } = await writeClaudeTools({ home, cliPath: script });
    const out = execFileSync(join(shimDir, "elitea-cli"), ["agents", "chat", "a b", "--json"], { encoding: "utf8" });
    expect(JSON.parse(out)).toEqual(["agents", "chat", "a b", "--json"]);
  });
});

describe("sessionContext", () => {
  it("names the server, user and project", () => {
    expect(sessionContext({ url: "https://next.elitea.ai", projectId: 12321, projectName: "Personal", userName: "Jo Doe" })).toBe(
      [
        "You are running inside elitea-cli, connected to EliteA (https://next.elitea.ai).",
        "User: Jo Doe. Active EliteA project: Personal (id 12321).",
        "The user's EliteA agents and pipelines live in this project and run on the EliteA server.",
        "Use the `elitea` skill (the `elitea-cli` command) for anything about EliteA projects, agents, pipelines, skills, chats, credentials, toolkits, folders, artifacts, schedules or webhooks: running, creating, changing or deleting them.",
      ].join("\n"),
    );
  });

  it("works without names", () => {
    expect(sessionContext({ url: "https://x", projectId: 7 }).split("\n")[1]).toBe("Active EliteA project: id 7.");
  });
});
