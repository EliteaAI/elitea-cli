import type { EliteaModel, ModelCatalog } from "../elitea.js";

export interface LaunchContext {
  /** Resolved path of the agent executable. */
  bin: string;
  /** EliteA base URL of the selected environment, e.g. https://elitea.example.com */
  url: string;
  /** Saved environment name; elitea-cli inside the agent uses it (ELITEA_CLI_ENV). Unset for a temporary one. */
  environment?: string;
  token: string;
  projectId: number;
  catalog: ModelCatalog;
  model: EliteaModel;
  fastModel: EliteaModel;
  /** Args after `--`, passed through to the agent unchanged. */
  extraArgs: string[];
  /** For the session context text; from the saved login. */
  userName?: string;
  projectName?: string;
  /**
   * The EliteA context (claudePlugin.ts writes the files): the elitea-cli shim dir, prepended to the
   * agent's PATH, and the Claude Code plugin dir (Codex gets the skill inline). Unset for --check.
   */
  tools?: { shimDir: string; pluginDir: string };
}

export interface LaunchSpec {
  args: string[];
  /** Merged over process.env; an empty string means "set to empty", undefined means "unset". */
  env: Record<string, string | undefined>;
}

export interface Integration {
  name: string;
  aliases: string[];
  displayName: string;
  /** How `launch` lists it, when not just the name (e.g. "copilot (github-copilot)"). */
  listLabel?: string;
  /** Which model family the agent is built around; drives default model choice. */
  family: "anthropic" | "openai";
  /** Whether the agent uses a separate small model (Claude Code's haiku slot). */
  usesFastModel: boolean;
  /** Executable name plus well-known install locations outside PATH. */
  binary: { name: string; fallbacks: string[] };
  installHint: string;
  /** Oldest agent version tested with elitea-cli (AC-14); an older one is refused before launching. */
  minVersion: string;
  /** Reads the version from `<bin> --version` output, e.g. "2.1.285 (Claude Code)" or "codex-cli 0.169.0". */
  versionPattern: RegExp;
  /** One line printed before the agent starts: what it gets from EliteA and what not (AC-2). */
  launchNote?: string;
  /** `launch --check`: the smallest call the agent's own API format makes through /llm (AC-12). */
  probe: { path: string; body: (model: string) => Record<string, unknown>; headers?: Record<string, string> };
  prepare(ctx: LaunchContext): Promise<LaunchSpec>;
}
