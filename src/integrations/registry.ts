import { claude } from "./claude.js";
import { codex } from "./codex.js";
import type { Integration } from "./types.js";

/**
 * Integrations offered by `launch`. Both get EliteA models and the EliteA context (session context,
 * the elitea skill, the elitea-cli shim); only Claude Code has slash commands (#7928).
 */
export const integrations: Integration[] = [claude, codex];

export function findIntegration(name: string): Integration | undefined {
  const n = name.toLowerCase();
  return integrations.find((i) => i.name === n || i.aliases.includes(n));
}
