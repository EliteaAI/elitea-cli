import { CliError, EXIT } from "./errors.js";
import { READ_COMMANDS } from "./integrations/eliteaContext.js";

/**
 * Codex sandbox gate (#7928 AC-12, AC-13): inside Codex's sandbox only read commands run. Every
 * other command exits 10, and the model runs it again with `sandbox_permissions:
 * "require_escalated"`, which Codex shows to the user as an approval prompt; an approved command runs
 * outside the sandbox, where the gate lets it through. In `codex exec` that approval is refused, so
 * runs and changes never happen there (AC-13a).
 *
 * The sandbox is recognised by what Codex sets for sandboxed commands only (codex-rs 0.177
 * `core/src/sandboxing/mod.rs`, `network-proxy/src/proxy.rs`): `CODEX_SANDBOX=seatbelt` (macOS),
 * `CODEX_NETWORK_PROXY_ACTIVE=1` (the network profile launch sets, macOS and Linux) and
 * `CODEX_SANDBOX_NETWORK_DISABLED=1` (a sandbox without network). An escalated command gets none of
 * them. `CODEX_PERMISSION_PROFILE` is set in both cases, so it is not used.
 *
 * This keeps a model that follows its instructions from changing EliteA unasked, like Claude
 * Code's permission rules. It is not a security boundary: a command can unset the variables.
 */
export const CODEX_SANDBOX_MARKERS = ["CODEX_SANDBOX", "CODEX_NETWORK_PROXY_ACTIVE", "CODEX_SANDBOX_NETWORK_DISABLED"] as const;

/** For debugging the gate itself; not documented for users. */
export const GATE_OFF_ENV = "ELITEA_CLI_CODEX_GATE";

const READ = new Set<string>(READ_COMMANDS);

export function inCodexSandbox(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[GATE_OFF_ENV] === "off") return false;
  return CODEX_SANDBOX_MARKERS.some((name) => Boolean(env[name]));
}

/**
 * Whether `path` (the commander path of the command that runs, e.g. "agents delete" or "agents"
 * for the bare group) may run in the sandbox. Commands with no path (the root: --help, --version)
 * and `completion` print text only.
 */
export function readOnlyCommand(path: string): boolean {
  return path === "" || path === "completion" || READ.has(path);
}

export function needsApprovalMessage(path: string): string {
  return (
    `\`elitea-cli ${path}\` changes EliteA, runs a remote agent or writes local files, so it needs the user's approval. ` +
    `Run the same command again with sandbox_permissions="require_escalated" and a justification that names it.`
  );
}

/** Throws exit 10 for a command that must not run in Codex's sandbox. */
export function checkCodexSandbox(path: string, env: NodeJS.ProcessEnv = process.env): void {
  if (inCodexSandbox(env) && !readOnlyCommand(path)) throw new CliError(needsApprovalMessage(path), EXIT.needsApproval);
}
