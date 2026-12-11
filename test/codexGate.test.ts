import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { CODEX_SANDBOX_MARKERS, checkCodexSandbox, inCodexSandbox, readOnlyCommand } from "../src/codexGate.js";
import { CliError, EXIT } from "../src/errors.js";
import { ASK_COMMANDS, READ_COMMANDS } from "../src/integrations/eliteaContext.js";

const run = promisify(execFile);
// The built CLI, as the shim runs it (`npm test` runs after `npm run build` in prepublishOnly; CI builds first).
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

describe("Codex sandbox gate (#7928 AC-12, AC-13)", () => {
  it("knows the sandbox only by the variables Codex sets for sandboxed commands", () => {
    expect(inCodexSandbox({})).toBe(false);
    for (const name of CODEX_SANDBOX_MARKERS) expect(inCodexSandbox({ [name]: "1" })).toBe(true);
    // Codex also sets this for escalated (approved) commands, so it must not count.
    expect(inCodexSandbox({ CODEX_PERMISSION_PROFILE: "elitea-cli" })).toBe(false);
    expect(inCodexSandbox({ CODEX_SANDBOX: "seatbelt", ELITEA_CLI_CODEX_GATE: "off" })).toBe(false);
  });

  it("lets every read command run in the sandbox", () => {
    for (const c of READ_COMMANDS) expect(readOnlyCommand(c), c).toBe(true);
    expect(readOnlyCommand("")).toBe(true);
    expect(readOnlyCommand("completion")).toBe(true);
  });

  it("refuses every ask command in the sandbox with exit 10 and the way to get approval", () => {
    const sandbox = { CODEX_NETWORK_PROXY_ACTIVE: "1" };
    for (const c of ASK_COMMANDS) {
      expect(readOnlyCommand(c), c).toBe(false);
      let err: unknown;
      try {
        checkCodexSandbox(c, sandbox);
      } catch (e) {
        err = e;
      }
      expect(err, c).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(EXIT.needsApproval);
      expect((err as CliError).message).toContain(`\`elitea-cli ${c}\``);
      expect((err as CliError).message).toContain('sandbox_permissions="require_escalated"');
    }
    // Commands nobody listed (a future subcommand) ask too: the list of reads is the allow-list.
    expect(readOnlyCommand("agents frobnicate")).toBe(false);
  });

  it("runs anything outside the sandbox (an approved, escalated command)", () => {
    for (const c of ASK_COMMANDS) expect(() => checkCodexSandbox(c, {})).not.toThrow();
  });

  // Needs `npm run build` (dist/cli.js): skipped on a fresh checkout.
  it.skipIf(!existsSync(CLI))("the CLI classifies by the command that runs, not by the argv text", async () => {
    const env = { ...process.env, CODEX_SANDBOX: "seatbelt", ELITEA_CLI_HOME: "/nonexistent-elitea-cli-home", ELITEA_CLI_NO_KEYCHAIN: "1" };
    // Flags before the subcommand still reach `agents delete`.
    const refused = await run(process.execPath, [CLI, "agents", "--json", "delete", "1", "--yes"], { env }).then(
      () => undefined,
      (e: { code: number; stderr: string }) => e,
    );
    expect(refused?.code).toBe(EXIT.needsApproval);
    expect(refused?.stderr).toContain("`elitea-cli agents delete`");
    // A read command passes the gate (and then fails for lack of a login, exit 3).
    const read = await run(process.execPath, [CLI, "agents", "list", "--json"], { env }).then(
      () => 0,
      (e: { code: number }) => e.code,
    );
    expect(read).toBe(EXIT.auth);
  }, 30_000);
});
