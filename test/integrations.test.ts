import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ELITEA_PERMISSIONS } from "../src/integrations/claudePlugin.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claude } from "../src/integrations/claude.js";
import {
  buildCodexCatalog,
  codex,
  codexArgs,
  CODEX_READ_POST_PATHS,
  codexContextArgs,
  codexDeveloperInstructions,
  pickTemplate,
  userDeveloperInstructions,
} from "../src/integrations/codex.js";
import { EliteaClient } from "../src/elitea.js";
import { sessionContext } from "../src/integrations/eliteaContext.js";
import { findIntegration } from "../src/integrations/registry.js";
import type { LaunchContext } from "../src/integrations/types.js";
import { catalog, modelNamed } from "./fixtures.js";

function ctx(overrides: Partial<LaunchContext> = {}): LaunchContext {
  return {
    bin: "/usr/local/bin/agent",
    url: "https://next.elitea.ai",
    token: "pat-secret-token",
    projectId: 4,
    catalog,
    model: modelNamed("eu.anthropic.claude-sonnet-5"),
    fastModel: modelNamed("eu.anthropic.claude-haiku-4-5-20251001-v1:0"),
    extraArgs: [],
    ...overrides,
  };
}

describe("registry", () => {
  it("finds integrations by name and alias", () => {
    expect(findIntegration("claude")?.name).toBe("claude");
    expect(findIntegration("Claude-Code")?.name).toBe("claude");
    expect(findIntegration("codex")?.name).toBe("codex");
    expect(findIntegration("codex-cli")?.name).toBe("codex");
    expect(findIntegration("vim")).toBeUndefined();
  });
});

describe("claude", () => {
  const saved = process.env.CLAUDE_CODE_AUTO_MODE_SERVER;
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CODE_AUTO_MODE_SERVER;
    else process.env.CLAUDE_CODE_AUTO_MODE_SERVER = saved;
  });

  it("points Claude Code at the EliteA Anthropic endpoint with bearer auth and project header", async () => {
    delete process.env.CLAUDE_CODE_AUTO_MODE_SERVER;
    const spec = await claude.prepare(ctx({ extraArgs: ["-p", "hi"] }));
    expect(spec.env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://next.elitea.ai/llm",
      ANTHROPIC_AUTH_TOKEN: "pat-secret-token",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_CUSTOM_HEADERS: "X-Project-Id: 4",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "eu.anthropic.claude-sonnet-5",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "eu.anthropic.claude-sonnet-5",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
      CLAUDE_CODE_SUBAGENT_MODEL: "eu.anthropic.claude-sonnet-5",
      CLAUDE_CODE_AUTO_MODE_SERVER: "0",
    });
    expect(spec.args).toEqual(["--model", "eu.anthropic.claude-sonnet-5", "--settings", expect.any(String), "-p", "hi"]);
  });

  it("replaces the /model picker with the EliteA catalog", async () => {
    const spec = await claude.prepare(ctx());
    const settings = JSON.parse(spec.args[spec.args.indexOf("--settings") + 1]!);
    expect(settings.modelPicker.replaceBuiltInOptions).toBe(true);
    expect(settings.modelPicker.options).toHaveLength(catalog.items.length);
    expect(settings.modelPicker.options[2]).toEqual({
      model: "eu.anthropic.claude-sonnet-5",
      label: "Anthropic Claude 5 Sonnet",
      description: "EliteA · eu.anthropic.claude-sonnet-5 · 400k context",
    });
  });

  it("only overrides the compaction window for models smaller than Claude's default", async () => {
    expect((await claude.prepare(ctx())).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    const small = { ...modelNamed("eu.anthropic.claude-sonnet-5"), context_window: 128_000 };
    expect((await claude.prepare(ctx({ model: small }))).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("128000");
  });

  it("tells Claude Code the model's real context window; a user-set value wins", async () => {
    const saved = process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
    delete process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
    expect((await claude.prepare(ctx())).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("400000");
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = "123";
    expect((await claude.prepare(ctx())).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
    if (saved === undefined) delete process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
    else process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = saved;
  });

  it("adds no EliteA context without generated tools", async () => {
    const spec = await claude.prepare(ctx());
    expect(spec.args).not.toContain("--plugin-dir");
    expect(spec.args).not.toContain("--append-system-prompt");
    expect(spec.env.PATH).toBeUndefined();
  });

  it("adds the session context, plugin, permissions and elitea-cli shim on PATH", async () => {
    const spec = await claude.prepare(
      ctx({ userName: "Jo", projectName: "Personal", tools: { shimDir: "/h/bin", pluginDir: "/h/claude-plugin" }, extraArgs: ["-p", "hi"] }),
    );
    const at = (flag: string) => spec.args[spec.args.indexOf(flag) + 1]!;
    expect(spec.args).toEqual([
      "--model",
      "eu.anthropic.claude-sonnet-5",
      "--append-system-prompt",
      expect.stringContaining("Active EliteA project: Personal (id 4)."),
      "--plugin-dir",
      "/h/claude-plugin",
      "--settings",
      expect.any(String),
      "-p",
      "hi",
    ]);
    expect(at("--append-system-prompt")).toContain("User: Jo.");
    const settings = JSON.parse(at("--settings"));
    expect(settings.modelPicker.replaceBuiltInOptions).toBe(true);
    expect(settings.permissions).toEqual(ELITEA_PERMISSIONS);
    expect(settings.permissions.allow).not.toContain("Bash(elitea-cli agents:*)");
    expect(settings.permissions.ask).toContain("Bash(elitea-cli agents delete:*)");
    expect(spec.env.PATH!.split(":")[0]).toBe("/h/bin");
    expect(JSON.stringify(spec)).not.toContain("ELITEA_CLI_TOKEN");
  });

  it("tells the elitea-cli shim which environment to use, never the token", async () => {
    const tools = { shimDir: "/h/bin", pluginDir: "/h/claude-plugin" };
    const spec = await claude.prepare(ctx({ tools, environment: "dev" }));
    expect(spec.env.ELITEA_CLI_ENV).toBe("dev");
    expect(spec.env.ELITEA_CLI_TOKEN).toBeUndefined();
    expect((await claude.prepare(ctx({ tools }))).env.ELITEA_CLI_ENV).toBeUndefined();
  });

  it("respects a user-set auto mode server", async () => {
    process.env.CLAUDE_CODE_AUTO_MODE_SERVER = "1";
    expect((await claude.prepare(ctx())).env.CLAUDE_CODE_AUTO_MODE_SERVER).toBeUndefined();
  });
});

describe("codex", () => {
  const template = {
    slug: "gpt-5.4",
    display_name: "GPT-5.4",
    supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
    default_reasoning_level: "medium",
    context_window: 272_000,
    max_context_window: 272_000,
    base_instructions: "You are Codex",
    availability_nux: { message: "new!" },
    some_future_field: { keep: true },
  };

  it("uses a regular GPT template, never auto-review", () => {
    expect(pickTemplate([{ slug: "codex-auto-review" }, { slug: "gpt-5.5" }, { slug: "gpt-5.4" }]).slug).toBe("gpt-5.4");
    expect(pickTemplate([{ slug: "codex-auto-review" }, { slug: "gpt-5.5" }]).slug).toBe("gpt-5.5");
    expect(() => pickTemplate([{ slug: "codex-auto-review" }])).toThrow();
  });

  it("clones the template per EliteA model, keeping unknown fields", () => {
    const { models } = buildCodexCatalog(template, catalog.items);
    expect(models.map((m) => m.slug)).toEqual(catalog.items.map((m) => m.name));

    const terra = models.find((m) => m.slug === "global.openai.gpt-5.6-terra")!;
    expect(terra).toMatchObject({
      display_name: "GPT-5.6-Terra",
      context_window: 400_000,
      input_modalities: ["text", "image"],
      supported_reasoning_levels: template.supported_reasoning_levels,
      default_reasoning_level: "medium",
      supports_reasoning_summaries: true,
      default_reasoning_summary: "auto",
      base_instructions: "You are Codex",
      availability_nux: null,
      some_future_field: { keep: true },
    });

    const haiku = models.find((m) => m.slug.includes("haiku"))!;
    expect(haiku).toMatchObject({
      input_modalities: ["text"],
      supported_reasoning_levels: [],
      default_reasoning_level: null,
      supports_reasoning_summaries: false,
    });
  });

  it("does not mutate the template", () => {
    buildCodexCatalog(template, catalog.items);
    expect(template.availability_nux).toEqual({ message: "new!" });
  });

  it("configures the provider and EliteA workarounds purely via -c overrides", () => {
    const args = codexArgs({ url: "https://next.elitea.ai", projectId: 4, model: "gpt-5.4", catalogPath: "/h/.elitea-cli/codex-models.json" });
    const overrides = args.filter((_, i) => args[i - 1] === "-c");
    expect(overrides).toEqual([
      'model_provider="elitea-cli"',
      'model_providers.elitea-cli.name="EliteA"',
      'model_providers.elitea-cli.base_url="https://next.elitea.ai/llm/v1"',
      'model_providers.elitea-cli.wire_api="responses"',
      'model_providers.elitea-cli.env_key="ELITEA_CLI_CODEX_TOKEN"',
      'model_providers.elitea-cli.http_headers={ "X-Project-Id" = "4" }',
      'model_catalog_json="/h/.elitea-cli/codex-models.json"',
      "features.image_generation=false",
      'model_reasoning_summary="auto"',
    ]);
    expect(args.slice(-2)).toEqual(["-m", "gpt-5.4"]);
  });

  it("probes in the responses format and says it has the EliteA context (#7928 AC-1, AC-21)", () => {
    expect(codex.probe.path).toBe("/llm/v1/responses");
    expect(codex.probe.body("m")).toEqual({ model: "m", input: "ping", max_output_tokens: 16 });
    expect(codex.launchNote).toBe("Codex gets EliteA models and the EliteA context: agents, pipelines, chats, toolkits and credentials.");
    expect(codex.versionPattern.exec("codex-cli 0.169.0")?.[1]).toBe("0.169.0");
    expect(codex.minVersion).toBe("0.150.0");
  });

  describe("EliteA context (#7928)", () => {
    let codexHome: string;
    const savedHome = process.env.CODEX_HOME;
    const savedPath = process.env.PATH;
    beforeEach(async () => {
      codexHome = await mkdtemp(join(tmpdir(), "elitea-cli-codex-home-"));
      process.env.CODEX_HOME = codexHome;
      process.env.PATH = "/usr/bin:/bin";
    });
    afterEach(async () => {
      if (savedHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = savedHome;
      process.env.PATH = savedPath;
      await rm(codexHome, { recursive: true, force: true });
    });

    const withTools = (o: Partial<LaunchContext> = {}) =>
      ctx({ tools: { shimDir: "/h/.elitea-cli/bin", pluginDir: "/h/.elitea-cli/claude-plugin" }, environment: "dev", projectName: "Team", userName: "Ada", ...o });

    it("adds the context, the network profile and the token exclusion as -c overrides only", () => {
      const args = codexContextArgs({ url: "https://dev.elitea.ai", developerInstructions: "DI" });
      expect(args.slice(0, 2)).toEqual(["--enable", "network_proxy"]);
      expect(args.filter((_, i) => args[i - 1] === "-c")).toEqual([
        'developer_instructions="DI"',
        'default_permissions="elitea-cli"',
        'permissions.elitea-cli.extends=":workspace"',
        "permissions.elitea-cli.network.enabled=true",
        'permissions.elitea-cli.network.domains={ "dev.elitea.ai" = "allow" }',
        'permissions.elitea-cli.network.mode="full"',
        'permissions.elitea-cli.network.mitm.actions={ keep = { strip_request_headers = ["x-elitea-cli-unused"] } }',
        'permissions.elitea-cli.network.mitm.hooks={ ' +
          'read = { host = "dev.elitea.ai", methods = ["GET", "HEAD", "OPTIONS"], path_prefixes = ["/"], action = ["keep"] }, ' +
          'read_post = { host = "dev.elitea.ai", methods = ["POST"], path_prefixes = ["/api/v2/elitea_core/validate_pipeline/prompt_lib/", "/api/v2/elitea_core/test_toolkit_tool/prompt_lib/"], action = ["keep"] } }',
        'shell_environment_policy.exclude=["ELITEA_CLI_CODEX_TOKEN"]',
      ]);
    });

    it("allows only the EliteA host, with its port", () => {
      const args = codexContextArgs({ url: "https://elitea.example.com:8443", developerInstructions: "" });
      expect(args).toContain('permissions.elitea-cli.network.domains={ "elitea.example.com:8443" = "allow" }');
    });

    it("an http server gets no hooks: Codex's proxy would refuse GET there too (#8023)", () => {
      const args = codexContextArgs({ url: "http://elitea.local:8080", developerInstructions: "" });
      expect(args).toContain('permissions.elitea-cli.network.mode="full"');
      expect(args).toContain('permissions.elitea-cli.network.domains={ "elitea.local:8080" = "allow" }');
      expect(args.join(" ")).not.toContain("mitm");
    });

    it("the POST calls of read commands are on the sandbox's allow-list (#8023)", async () => {
      const sent: string[] = [];
      const client = new EliteaClient("https://x", "t", (async (url: string, init: RequestInit) => {
        sent.push(`${init.method} ${new URL(url).pathname}`);
        return new Response("{}");
      }) as unknown as typeof fetch);
      await client.validatePipeline(7, "nodes: []");
      await client.testToolkitTool(7, { id: 1, type: "github", toolkit_name: "t", settings: {} }, "search_index", {}, 5);
      expect(sent).toHaveLength(2);
      for (const call of sent) expect(CODEX_READ_POST_PATHS.some((p) => call.startsWith(`POST ${p}`)), call).toBe(true);
    });

    it("prepare: shim on PATH, ELITEA_CLI_ENV, the skill inline, the user's args last; the token only for /llm", async () => {
      const spec = await codexPrepareWithoutCatalog(withTools({ extraArgs: ["exec", "hi"] }));
      expect(spec.env).toEqual({ ELITEA_CLI_CODEX_TOKEN: "pat-secret-token", PATH: "/h/.elitea-cli/bin:/usr/bin:/bin", ELITEA_CLI_ENV: "dev" });
      expect(spec.args.slice(-2)).toEqual(["exec", "hi"]);
      const di = spec.args.find((a) => a.startsWith("developer_instructions="))!;
      const text = JSON.parse(di.slice("developer_instructions=".length)) as string;
      expect(text).toMatch(/^You are running inside elitea-cli, connected to EliteA \(https:\/\/next\.elitea\.ai\)\.\nUser: Ada\. Active EliteA project: Team \(id 4\)\./);
      expect(text).toContain("<elitea_skill>\n# EliteA via elitea-cli");
      expect(text).toContain("## Approvals");
      expect(text).not.toContain("pat-secret-token");
      expect(spec.args.join(" ")).not.toContain("pat-secret-token");
    });

    it("keeps the user's own developer_instructions first (AC-3b)", async () => {
      await writeFile(join(codexHome, "config.toml"), 'model = "x"\ndeveloper_instructions = "Always answer in uppercase."\n');
      expect(await userDeveloperInstructions()).toBe("Always answer in uppercase.");
      const spec = await codexPrepareWithoutCatalog(withTools());
      const di = spec.args.find((a) => a.startsWith("developer_instructions="))!;
      expect(JSON.parse(di.slice("developer_instructions=".length))).toMatch(/^Always answer in uppercase\.\n\nYou are running inside elitea-cli/);
    });

    it("ignores a missing or broken config.toml", async () => {
      expect(await userDeveloperInstructions()).toBeUndefined();
      await writeFile(join(codexHome, "config.toml"), "not = [toml");
      expect(await userDeveloperInstructions()).toBeUndefined();
    });

    it("without tools (--check) adds no context (AC-17)", async () => {
      const spec = await codexPrepareWithoutCatalog(ctx());
      expect(spec.env).toEqual({ ELITEA_CLI_CODEX_TOKEN: "pat-secret-token" });
      expect(spec.args.some((a) => a.startsWith("developer_instructions=") || a === "--enable")).toBe(false);
    });

    it("the developer instructions are the session context plus the Codex skill", () => {
      const text = codexDeveloperInstructions({ url: "https://x", projectId: 7 });
      expect(text.startsWith(sessionContext({ url: "https://x", projectId: 7 }))).toBe(true);
      expect(text.endsWith("</elitea_skill>")).toBe(true);
    });
  });
});

/** codex.prepare() without running the real `codex debug models --bundled`. */
async function codexPrepareWithoutCatalog(c: LaunchContext) {
  const dir = await mkdtemp(join(tmpdir(), "elitea-cli-fake-codex-"));
  const bin = join(dir, "codex");
  await writeFile(bin, `#!/bin/sh\necho '{"models":[{"slug":"gpt-5.4","context_window":1}]}'\n`, { mode: 0o755 });
  const savedEliteaHome = process.env.ELITEA_CLI_HOME;
  process.env.ELITEA_CLI_HOME = dir;
  try {
    return await codex.prepare({ ...c, bin });
  } finally {
    if (savedEliteaHome === undefined) delete process.env.ELITEA_CLI_HOME;
    else process.env.ELITEA_CLI_HOME = savedEliteaHome;
    await rm(dir, { recursive: true, force: true });
  }
}

describe("claude metadata", () => {
  it("probes in the messages format with one output token", () => {
    expect(claude.probe.path).toBe("/llm/v1/messages");
    expect(claude.probe.body("m")).toEqual({ model: "m", max_tokens: 1, messages: [{ role: "user", content: "ping" }] });
    expect(claude.versionPattern.exec("2.1.285 (Claude Code)")?.[1]).toBe("2.1.285");
    expect(claude.launchNote).toBeUndefined();
  });
});
