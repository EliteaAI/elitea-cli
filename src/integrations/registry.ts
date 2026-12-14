import { claude } from "./claude.js";
import { codex } from "./codex.js";
import { copilot } from "./copilot.js";
import type { Integration } from "./types.js";

/**
 * Integrations offered by `launch`. Each gets EliteA models and the EliteA context (session context,
 * the elitea skill, the elitea-cli shim); Claude Code and Copilot also have /elitea:* commands.
 */
export const integrations: Integration[] = [claude, codex, copilot];

export function findIntegration(name: string): Integration | undefined {
  const n = name.toLowerCase();
  return integrations.find((i) => i.name === n || i.aliases.includes(n));
}
