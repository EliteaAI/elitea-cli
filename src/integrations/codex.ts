import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { parse as parseToml } from "smol-toml";
import { eliteaCliHome } from "../config.js";
import type { EliteaModel } from "../elitea.js";
import { writeFileAtomic } from "../fsutil.js";
import { sessionContext, skillBody } from "./eliteaContext.js";
import type { Integration, LaunchContext } from "./types.js";

const execFileAsync = promisify(execFile);

export const CODEX_PROVIDER_ID = "elitea-cli";
/** Env var Codex reads the bearer token from (via model_providers.<id>.env_key). */
export const CODEX_TOKEN_ENV = "ELITEA_CLI_CODEX_TOKEN";

type CatalogEntry = Record<string, unknown> & { slug: string };

/** Serialize a string as a TOML basic string, for `codex -c key=<value>`. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Codex validates model_catalog_json strictly and its schema changes between
 * releases, so entries are cloned from the installed Codex's own bundled catalog
 * and only the model-specific fields are replaced.
 */
export function buildCodexCatalog(template: CatalogEntry, models: EliteaModel[]): { models: CatalogEntry[] } {
  const reasoningLevels = Array.isArray(template.supported_reasoning_levels) ? template.supported_reasoning_levels : [];
  return {
    models: models.map((m, i) => ({
      ...structuredClone(template),
      slug: m.name,
      display_name: m.display_name || m.name,
      description: `EliteA model (${m.name})`,
      context_window: m.context_window || template.context_window,
      max_context_window: m.context_window || template.max_context_window,
      input_modalities: m.supports_vision ? ["text", "image"] : ["text"],
      supported_reasoning_levels: m.supports_reasoning ? reasoningLevels : [],
      default_reasoning_level: m.supports_reasoning ? template.default_reasoning_level : null,
      supports_reasoning_summaries: m.supports_reasoning,
      default_reasoning_summary: m.supports_reasoning ? "auto" : "none",
      priority: i,
      visibility: "list",
      supported_in_api: true,
      availability_nux: null,
      upgrade: null,
    })),
  };
}

/** Pick the template entry: a regular GPT model, never the internal auto-review one. */
export function pickTemplate(bundled: CatalogEntry[]): CatalogEntry {
  const usable = bundled.filter((m) => !/auto-review/.test(m.slug));
  const template = usable.find((m) => m.slug === "gpt-5.4") ?? usable[0];
  if (!template) throw new Error("Codex returned an empty bundled model catalog");
  return template;
}

/** Ask the installed Codex for its bundled catalog, isolated from the user's ~/.codex config. */
async function bundledCatalog(codexBin: string): Promise<CatalogEntry[]> {
  const home = await mkdtemp(join(tmpdir(), "elitea-cli-codex-"));
  try {
    const { stdout } = await execFileAsync(codexBin, ["debug", "models", "--bundled"], {
      env: { ...process.env, CODEX_HOME: home },
      maxBuffer: 64 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as { models?: CatalogEntry[] } | CatalogEntry[];
    return Array.isArray(parsed) ? parsed : (parsed.models ?? []);
  } catch (err) {
    throw new Error(
      `Could not read Codex's bundled model catalog (\`codex debug models --bundled\`): ${(err as Error).message}. ` +
        "Update Codex to a recent version.",
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

export function codexCatalogPath(): string {
  return join(eliteaCliHome(), "codex-models.json");
}

/** `-c` overrides only: the user's ~/.codex/config.toml is never modified. */
export function codexArgs(opts: { url: string; projectId: number; model: string; catalogPath: string }): string[] {
  const p = `model_providers.${CODEX_PROVIDER_ID}`;
  const overrides = [
    `model_provider=${tomlString(CODEX_PROVIDER_ID)}`,
    `${p}.name=${tomlString("EliteA")}`,
    `${p}.base_url=${tomlString(`${opts.url}/llm/v1`)}`,
    `${p}.wire_api=${tomlString("responses")}`,
    `${p}.env_key=${tomlString(CODEX_TOKEN_ENV)}`,
    `${p}.http_headers={ "X-Project-Id" = ${tomlString(String(opts.projectId))} }`,
    // Our catalog replaces whatever the user's config points at (e.g. a stale one from another tool).
    `model_catalog_json=${tomlString(opts.catalogPath)}`,
    // EliteA's Azure deployments reject the built-in image_generation tool.
    "features.image_generation=false",
    // gpt-5.6-* on EliteA fails ("Unknown parameter: thinking") when reasoning is sent without a summary.
    `model_reasoning_summary=${tomlString("auto")}`,
  ];
  return [...overrides.flatMap((o) => ["-c", o]), "-m", opts.model];
}

/** Codex's permissions profile for the session (#7928 AC-14). */
export const CODEX_PERMISSION_PROFILE = "elitea-cli";

/**
 * Reads that EliteA serves over POST (#8023): `pipelines validate`, and `indexes search|check`, which
 * run a toolkit tool. A read command that sends anything but GET needs its path here, or Codex's
 * proxy refuses it. `toolkits test` and `indexes run` use the second path too; the proxy can't tell
 * them apart, so only the gate (codexGate.ts) stops those.
 */
export const CODEX_READ_POST_PATHS = [
  "/api/v2/elitea_core/validate_pipeline/prompt_lib/",
  "/api/v2/elitea_core/test_toolkit_tool/prompt_lib/",
] as const;

/**
 * What the sandbox may send to the EliteA host (#8023). Mode `limited` refuses every POST, also the
 * ones above, and wins over the hooks; so the mode is `full` and the hooks are the allow-list: GET
 * anywhere, POST to the read paths, the rest is refused by the proxy. Hooks need at least one
 * action, so `keep` strips a header nobody sends. They work on HTTPS only: on a plain http server
 * they would refuse GET as well, so there the gate alone keeps changes out.
 */
function codexNetworkRules(url: URL): string[] {
  const network = `permissions.${CODEX_PERMISSION_PROFILE}.network`;
  const mode = `${network}.mode=${tomlString("full")}`;
  if (url.protocol !== "https:") return [mode];
  const hook = (methods: readonly string[], paths: readonly string[]) =>
    `{ host = ${tomlString(url.host)}, methods = [${methods.map(tomlString).join(", ")}], path_prefixes = [${paths.map(tomlString).join(", ")}], action = ["keep"] }`;
  return [
    mode,
    `${network}.mitm.actions={ keep = { strip_request_headers = ["x-elitea-cli-unused"] } }`,
    `${network}.mitm.hooks={ read = ${hook(["GET", "HEAD", "OPTIONS"], ["/"])}, read_post = ${hook(["POST"], CODEX_READ_POST_PATHS)} }`,
  ];
}

/**
 * The EliteA context, also as `-c` overrides only (#7928, AC-16: nothing in ~/.codex):
 * - the session context and the elitea skill as developer instructions (open question 2: Codex
 *   loads skills only from folders in CODEX_HOME, ~/.agents or the repo, so the skill is inline);
 * - a permissions profile: Codex's workspace sandbox plus network to the EliteA host only, through
 *   Codex's network proxy. elitea-cli read commands reach EliteA from the sandbox; other commands
 *   keep the plain sandbox treatment (`curl https://example.com` → 403 from the proxy). Without
 *   `--enable network_proxy` Codex ignores the domain list and opens all network access;
 * - the token Codex sends to /llm stays out of every shell command (AC-15a): the shim reads its
 *   own token from the store.
 */
export function codexContextArgs(opts: { url: string; developerInstructions: string }): string[] {
  const p = `permissions.${CODEX_PERMISSION_PROFILE}`;
  const url = new URL(opts.url);
  const overrides = [
    `developer_instructions=${tomlString(opts.developerInstructions)}`,
    `default_permissions=${tomlString(CODEX_PERMISSION_PROFILE)}`,
    `${p}.extends=${tomlString(":workspace")}`,
    `${p}.network.enabled=true`,
    `${p}.network.domains={ ${tomlString(url.host)} = "allow" }`,
    ...codexNetworkRules(url),
    `shell_environment_policy.exclude=[${tomlString(CODEX_TOKEN_ENV)}]`,
  ];
  return ["--enable", "network_proxy", ...overrides.flatMap((o) => ["-c", o])];
}

/** Codex's home: CODEX_HOME, else ~/.codex. */
function codexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), ".codex");
}

/**
 * The user's own `developer_instructions` from Codex's config.toml (read only). A `-c` override
 * replaces it, so launch puts it before the EliteA context instead of dropping it (#7928 AC-3b).
 */
export async function userDeveloperInstructions(home = codexHome()): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(join(home, "config.toml"), "utf8");
  } catch {
    return undefined;
  }
  try {
    const value = (parseToml(text) as { developer_instructions?: unknown }).developer_instructions;
    return typeof value === "string" && value.trim() ? value : undefined;
  } catch {
    // Codex reports a broken config itself.
    return undefined;
  }
}

/** Developer instructions for the session: the user's own first, then the EliteA context and skill. */
export function codexDeveloperInstructions(ctx: Pick<LaunchContext, "url" | "projectId" | "projectName" | "userName">, own?: string): string {
  return [
    own,
    `${sessionContext(ctx)}\n\n<elitea_skill>\n${skillBody("codex").trim()}\n</elitea_skill>`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export const codex: Integration = {
  name: "codex",
  aliases: ["codex-cli"],
  displayName: "Codex CLI",
  family: "openai",
  usesFastModel: false,
  binary: { name: "codex", fallbacks: [join(homedir(), ".local", "bin", "codex")] },
  installHint: "npm install -g @openai/codex",
  // Tested with 0.150.0–0.177.0 (#7928 AC-21). The session permissions profile with Codex's network
  // proxy hangs the sandbox on 0.139.0 and 0.145.0; 0.139 also was the first with model_catalog_json.
  minVersion: "0.150.0",
  versionPattern: /(\d+\.\d+\.\d+)/,
  launchNote: "Codex gets EliteA models and the EliteA context: agents, pipelines, chats, toolkits and credentials.",
  probe: {
    path: "/llm/v1/responses",
    // The responses API's smallest allowed output.
    body: (model) => ({ model, input: "ping", max_output_tokens: 16 }),
  },

  async prepare(ctx) {
    const catalog = buildCodexCatalog(pickTemplate(await bundledCatalog(ctx.bin)), ctx.catalog.items);
    const catalogPath = codexCatalogPath();
    await writeFileAtomic(catalogPath, JSON.stringify(catalog, null, 2) + "\n");
    const args = codexArgs({ url: ctx.url, projectId: ctx.projectId, model: ctx.model.name, catalogPath });
    const env: Record<string, string | undefined> = { [CODEX_TOKEN_ENV]: ctx.token };
    if (ctx.tools) {
      const developerInstructions = codexDeveloperInstructions(ctx, await userDeveloperInstructions());
      args.push(...codexContextArgs({ url: ctx.url, developerInstructions }));
      env.PATH = [ctx.tools.shimDir, process.env.PATH].filter(Boolean).join(delimiter);
      // The shim reads the token from the store itself; it only needs to know which environment.
      if (ctx.environment) env.ELITEA_CLI_ENV = ctx.environment;
    }
    // The user's args come last, so their own -c / -s / -a win over ours.
    return { args: [...args, ...ctx.extraArgs], env };
  },
};
