import { describe, expect, it } from "vitest";
import { pluginFiles } from "../src/integrations/claudePlugin.js";
import { ASK_COMMANDS, READ_COMMANDS, SKILL_FRONTMATTER, skillBody } from "../src/integrations/eliteaContext.js";

const sections = (text: string) => [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]);

describe("one elitea skill for every agent (#7928 open question 5)", () => {
  it("Claude's SKILL.md is the frontmatter plus the Claude body (AC-18)", () => {
    expect(pluginFiles()["skills/elitea/SKILL.md"]).toBe(SKILL_FRONTMATTER + skillBody("claude"));
  });

  it("Codex has every Claude section, plus Approvals before Using the answer (AC-19)", () => {
    const claude = sections(skillBody("claude"));
    const codex = sections(skillBody("codex"));
    for (const s of ["Project", "Agents", "Running an agent", "Running a pipeline", "Creating and changing agents and pipelines", "Credentials", "Toolkits", "Chats", "Using the answer", "Errors"]) {
      expect(claude, s).toContain(s);
    }
    expect(codex.filter((s) => s !== "Approvals")).toEqual(claude);
    expect(codex.indexOf("Approvals")).toBe(codex.indexOf("Using the answer") - 1);
  });

  it("the Codex skill names every read and ask command (AC-13, AC-19)", () => {
    const text = skillBody("codex");
    for (const c of [...READ_COMMANDS, ...ASK_COMMANDS]) {
      // Bare groups (agents, skills, artifacts buckets) and short forms are named inside longer commands.
      expect(text.includes(`elitea-cli ${c}`) || text.includes(`\`${c}`) || text.includes(` ${c} `), c).toBe(true);
    }
  });

  it("Codex wording: approvals through require_escalated, no Claude-only permission prompts or Bash", () => {
    const text = skillBody("codex");
    expect(text).toContain('sandbox_permissions: "require_escalated"');
    expect(text).not.toContain("asks the user for permission");
    expect(text).not.toContain("Bash timeout");
    expect(text).not.toMatch(/\bin Bash\b/);
    // Never a secret or a token flow in the skill text.
    expect(text).toContain("never ask for, read or handle the token yourself".replace("never", "Never"));
  });

  it("no ${…} left unfilled, for either agent", () => {
    for (const agent of ["claude", "codex"] as const) expect(skillBody(agent)).not.toMatch(/\$\{/);
  });
});
