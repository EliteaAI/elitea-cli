import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  NotAnExport,
  bundleCounts,
  classifyAnswer,
  dryRunLines,
  exportKind,
  failureLines,
  forkPayload,
  mdNamesCredentials,
  mdToApplicationJson,
  newApplicationIds,
  parseMdExport,
  parseMdFrontmatter,
  parseZipExport,
  prepareImport,
  prepareSubagentLinks,
  readExport,
  resultLines,
} from "../src/exportImportCore.js";
import type { Credential, ModelCatalog, Toolkit } from "../src/elitea.js";
import { writeZip } from "../src/zip.js";

const enc = (s: string) => Buffer.from(s, "utf8");
const catalog = (names: string[], def?: string): ModelCatalog => ({
  items: names.map((name) => ({ name, display_name: name, project_id: 1, shared: true, context_window: 0, max_output_tokens: 0, supports_reasoning: false, supports_vision: false })),
  default_model_name: def,
});

// ---------------------------------------------------------------------------------------------
// Ported from EliteaUI importWizardParser.skillFrontmatter.test.js
// ---------------------------------------------------------------------------------------------

const SKILL_AGENT_MD = `---
name: release-agent
description: Writes release notes
skills:
- name: release-notes
  description: Drafts notes
  version: v2
  instructions: Collect the PRs.
  frontmatter:
    license: MIT
    metadata:
      author: me
      elitea-tags: '["release"]'
      elitea-temperature: '0.3'
- name: plain-skill
  description: No extra keys
  version: base
  instructions: Do it.
---

Agent instructions.`;

const importSkills = (content: string) => {
  const { frontmatter, body } = parseMdFrontmatter(content);
  return mdToApplicationJson(frontmatter, body).skills as Array<{ versions: unknown[] }>;
};

describe("mdToApplicationJson embedded skill frontmatter (UI test, ported)", () => {
  it("passes each embedded skill frontmatter to the server as the version meta", () => {
    const [skill] = importSkills(SKILL_AGENT_MD);
    expect(skill!.versions).toEqual([
      {
        name: "v2",
        instructions: "Collect the PRs.",
        meta: { frontmatter: { license: "MIT", metadata: { author: "me", "elitea-tags": '["release"]', "elitea-temperature": "0.3" } } },
      },
    ]);
  });

  it("sends no meta for a skill without frontmatter", () => {
    const [, plain] = importSkills(SKILL_AGENT_MD);
    expect(plain!.versions).toEqual([{ name: "base", instructions: "Do it." }]);
  });
});

// ---------------------------------------------------------------------------------------------
// Ported from EliteaUI useImport.hooks.test.js
// ---------------------------------------------------------------------------------------------

const GUIDE = "# Guide\n\nRead the forms first.\n";
const GUIDE_SHA = "a".repeat(64);
const PDF_AGENT_MD = `---
name: pdf-agent
description: Fills PDF forms
skills:
- name: pdf-tools
  description: PDF helpers
  version: base
  instructions: Use the guide.
  files_folder: skills/pdf-tools
  files:
  - path: references/guide.md
    size: ${GUIDE.length}
    sha256: ${GUIDE_SHA}
    content_type: text/markdown
    is_text: true
---

Agent instructions.`;
const SKILL_REFERENCE_WITH_FRONTMATTER = `---
name: not-an-agent
---

A skill reference that happens to have frontmatter.`;

const agentZip = (members: Record<string, string> = {}, prefix = "", drop: string[] = []) =>
  writeZip(
    Object.entries({
      "pdf-agent.agent.md": PDF_AGENT_MD,
      "skills/pdf-tools/references/guide.md": GUIDE,
      "skills/pdf-tools/references/notes.md": SKILL_REFERENCE_WITH_FRONTMATTER,
      ...members,
    })
      .filter(([path]) => !drop.includes(path))
      .map(([path, data]) => ({ path: path.startsWith("__MACOSX/") ? path : `${prefix}${path}`, data: enc(data) })),
  );

type Bundle = { applications: Array<{ name: string; versions: Array<Record<string, unknown>> }>; skills: Array<{ versions: Array<Record<string, unknown>> }> };

describe("agent Markdown ZIP import with skill files (UI test, ported)", () => {
  it("imports only the agent and gives its skill version the bundled file", () => {
    const { bundle, skipped } = parseZipExport(agentZip());
    const data = bundle as unknown as Bundle;
    expect(skipped).toEqual([]);
    expect(data.applications.map((a) => a.name)).toEqual(["pdf-agent"]);
    expect(data.skills).toHaveLength(1);
    expect(data.skills[0]!.versions[0]!.files).toEqual([{ path: "references/guide.md", sha256: GUIDE_SHA, content_base64: Buffer.from(GUIDE).toString("base64") }]);
    expect(data.skills[0]!.versions[0]).not.toHaveProperty("files_folder");
  });

  it("imports an export that Finder re-zipped inside a top-level folder", () => {
    const zip = agentZip({ "__MACOSX/pdf-agent/._pdf-agent.agent.md": "AppleDouble", "__MACOSX/pdf-agent/skills/pdf-tools/references/._guide.md": "AppleDouble" }, "pdf-agent/");
    const data = parseZipExport(zip).bundle as unknown as Bundle;
    expect(data.applications.map((a) => a.name)).toEqual(["pdf-agent"]);
    expect(data.skills[0]!.versions[0]!.files).toEqual([{ path: "references/guide.md", sha256: GUIDE_SHA, content_base64: Buffer.from(GUIDE).toString("base64") }]);
  });

  it("refuses an archive whose listed skill file is missing", () => {
    expect(() => parseZipExport(agentZip({}, "", ["skills/pdf-tools/references/guide.md"]))).toThrow(/skills\/pdf-tools\/references\/guide\.md is missing from the archive/);
  });

  it("imports a lone agent Markdown file without the skill files it can not carry", () => {
    const data = parseMdExport(PDF_AGENT_MD) as unknown as Bundle;
    expect(data.skills[0]!.versions[0]!.instructions).toBe("Use the guide.");
    expect(data.skills[0]!.versions[0]).not.toHaveProperty("files");
    expect(data.skills[0]!.versions[0]).not.toHaveProperty("files_folder");
  });
});

// ---------------------------------------------------------------------------------------------
// The rest of the UI parser
// ---------------------------------------------------------------------------------------------

const PIPELINE_MD = `---
name: Release flow
agent_type: pipeline
version: v3
model: gpt-x
entry_point: start
state:
  messages: []
nodes:
- id: start
  type: llm
toolkits:
- toolkit: Jira EL
  type: jira
  settings:
    jira_configuration:
      elitea_title: jira-cred
      private: true
    selected_tools: [search]
nested_agents:
- name: Helper
  version: base
tags: [release, ops]
---
`;

describe("the .md parser (as the UI)", () => {
  it("builds a pipeline's YAML from the front matter, toolkits and nested agents as tools", () => {
    const { frontmatter, body } = parseMdFrontmatter(PIPELINE_MD);
    const bundle = mdToApplicationJson(frontmatter, body) as unknown as Bundle;
    const v = bundle.applications[0]!.versions[0]!;
    expect(v.name).toBe("v3");
    expect(v.agent_type).toBe("pipeline");
    expect(String(v.instructions)).toContain("entry_point: start");
    expect(v.pipeline_settings).toEqual({});
    expect(v.llm_settings).toEqual({ model_name: "gpt-x", temperature: 0.7, max_tokens: 4096, top_p: undefined });
    expect(v.tags).toEqual([{ name: "release" }, { name: "ops" }]);
    expect(v.tools).toEqual([
      { type: "jira", name: "Jira EL", toolkit_name: "Jira EL", settings: { jira_configuration: { elitea_title: "jira-cred", private: true } }, selected_tools: ["search"] },
      { type: "application", name: "Helper", toolkit_name: "Helper", settings: {}, selected_tools: [], application_version: "base" },
    ]);
  });

  it("defaults: react, base, gpt-4o, 'Imported Application'", () => {
    const { frontmatter, body } = parseMdFrontmatter("﻿  ---\nfoo: 1\n---\n\n  Hello  \n");
    const app = (mdToApplicationJson(frontmatter, body) as unknown as Bundle).applications[0]!;
    expect(app.name).toBe("Imported Application");
    expect(app.versions[0]).toMatchObject({ name: "base", agent_type: "react", instructions: "Hello", llm_settings: { model_name: "gpt-4o" } });
  });

  it("refuses a file without front matter, as the UI does", () => {
    expect(() => parseMdExport("# Just a doc")).toThrow(NotAnExport);
    expect(() => parseMdExport("---\nname: x\n")).toThrow(/missing closing ---/);
  });

  it("merges versions of one agent across files and links nested agents by name", () => {
    const zip = writeZip([
      { path: "helper.agent.md", data: enc("---\nname: Helper\n---\nHelp.") },
      { path: "helper.v2.agent.md", data: enc("---\nname: Helper\nversion: v2\n---\nHelp more.") },
      { path: "flow.pipeline.md", data: enc(PIPELINE_MD) },
      { path: "broken.agent.md", data: enc("no front matter") },
    ]);
    const { bundle, skipped } = parseZipExport(zip);
    const apps = (bundle as unknown as Bundle).applications;
    expect(apps.map((a) => a.name)).toEqual(["Helper", "Release flow"]);
    expect(apps[0]!.versions.map((v) => v.name)).toEqual(["base", "v2"]);
    const helperUuid = (apps[0] as unknown as { import_uuid: string }).import_uuid;
    const link = (apps[1]!.versions[0]!.tools as Array<Record<string, unknown>>).find((t) => t.type === "application");
    expect(link!.application_import_uuid).toBe(helperUuid);
    expect(skipped).toEqual([{ member: "broken.agent.md", why: expect.stringContaining("missing required metadata") }]);
  });

  it("a ZIP without agent .md files is not an export", () => {
    expect(() => parseZipExport(writeZip([{ path: "readme.txt", data: enc("x") }]))).toThrow("No valid .md files found in the ZIP archive.");
    expect(() => parseZipExport(enc("not a zip"))).toThrow(NotAnExport);
  });

  it("knows which .md exports name credentials", () => {
    expect(mdNamesCredentials("md", enc(PIPELINE_MD))).toBe(true);
    expect(mdNamesCredentials("md", enc(PDF_AGENT_MD))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// JSON files
// ---------------------------------------------------------------------------------------------

describe("readExport (AC-7, AC-11b, AC-12)", () => {
  it("takes the extension: .json, .md, .zip; anything else is refused by the caller", () => {
    expect(["a.json", "a.agent.md", "A.ZIP", "a.txt", "a.json.enc"].map(exportKind)).toEqual(["json", "md", "zip", undefined, undefined]);
  });

  it("a bundle, a list, no _metadata: all fine", () => {
    expect(readExport("json", enc('{"applications": []}')).newerFormat).toBeUndefined();
    expect(readExport("json", enc('[{"entity": "toolkits", "type": "jira"}]')).data).toEqual([{ entity: "toolkits", type: "jira" }]);
  });

  it("a newer format warns; a non-number version, bad JSON or no entities is not an export", () => {
    expect(readExport("json", enc('{"toolkits": [], "_metadata": {"version": 3}}')).newerFormat).toBe(3);
    expect(() => readExport("json", enc('{"toolkits": [], "_metadata": {"version": "x"}}'))).toThrow(/_metadata.version is not a number/);
    expect(() => readExport("json", enc("{"))).toThrow(/not valid JSON/);
    expect(() => readExport("json", enc('{"name": "x"}'))).toThrow(/no applications, toolkits or skills/);
  });
});

// ---------------------------------------------------------------------------------------------
// Flattening and models (prepareImportWizardData, setDefaultModelsForImportedAgents, AC-11c)
// ---------------------------------------------------------------------------------------------

describe("prepareImport", () => {
  const bundle = {
    _metadata: { version: 2 },
    applications: [
      {
        name: "Reviewer",
        versions: [
          { name: "latest", agent_type: "agent", llm_settings: { model_name: "gone", temperature: 0.2 } },
          { name: "base", llm_settings: { model_name: "kept" } },
          { name: "v2", llm_settings: { model_name: "kept" } },
        ],
      },
    ],
    toolkits: [{ type: "jira", name: "Jira EL", settings: {} }],
    skills: [{ name: "notes", versions: [{ name: "base", instructions: "x" }] }],
  };

  it("flattens as the UI: applications → agents, others by key, _metadata dropped", () => {
    const prep = prepareImport(bundle, catalog(["kept", "default-m"], "default-m"));
    expect(prep.items.map((i) => i.entity)).toEqual(["agents", "toolkits", "skills"]);
  });

  it("latest → base, the duplicate base dropped, agent → openai, a missing model → the project's default", () => {
    const prep = prepareImport(bundle, catalog(["kept", "default-m"], "default-m"));
    const versions = prep.items[0]!.versions as Array<Record<string, unknown>>;
    expect(versions.map((v) => v.name)).toEqual(["base", "v2"]);
    expect(versions[0]).toMatchObject({ agent_type: "openai", llm_settings: { model_name: "default-m", temperature: 0.2 } });
    expect(versions[1]!.llm_settings).toEqual({ model_name: "kept" });
    expect(prep.renamed).toEqual([{ agent: "Reviewer", from: "latest" }]);
    expect(prep.models).toEqual([{ agent: "Reviewer", version: "base", from: "gone", to: "default-m" }]);
  });

  it("no default → the first model; no models → a warning, nothing changed; models unread → nothing changed", () => {
    expect(prepareImport(bundle, catalog(["first", "kept"])).models[0]!.to).toBe("first");
    const none = prepareImport(bundle, catalog([]));
    expect(none.noModels).toBe(true);
    expect(none.models).toEqual([]);
    expect((none.items[0]!.versions as Array<{ llm_settings: unknown }>)[0]!.llm_settings).toEqual({ model_name: "gone", temperature: 0.2 });
    expect(prepareImport(bundle, undefined).noModels).toBe(false);
  });

  it("leaves the input alone", () => {
    const copy = structuredClone(bundle);
    prepareImport(bundle, catalog(["x"]));
    expect(bundle).toEqual(copy);
  });
});

describe("dryRunLines (AC-11, AC-11a)", () => {
  it("names agents, pipelines, reused, new and credential-less toolkits, skills, renames and models", () => {
    const prep = prepareImport(
      {
        applications: [
          { name: "Bot", versions: [{ name: "latest", llm_settings: { model_name: "gone" } }] },
          { name: "Flow", versions: [{ name: "base", agent_type: "pipeline" }, { name: "v2", agent_type: "pipeline" }] },
        ],
        toolkits: [
          { type: "jira", name: "Jira EL", settings: { jira_configuration: { elitea_title: "jira" } } },
          { type: "github", name: "GH", settings: { github_configuration: { elitea_title: "missing-cred" } } },
          { type: "slack", name: "Slack", settings: { slack_configuration: { elitea_title: "slack" } } },
          { type: "application", name: "Flow", settings: { import_uuid: "u" } },
        ],
        skills: [{ name: "notes", versions: [] }],
      },
      catalog(["m"], "m"),
    );
    const toolkits = [{ id: 41, type: "jira", name: "Jira EL", settings: {} }] as Toolkit[];
    const credentials = [{ elitea_title: "slack" }] as Credential[];
    expect(dryRunLines(prep, { toolkits, credentials })).toEqual([
      "Agent: Bot (1 version)",
      "Pipeline: Flow (2 versions)",
      "Toolkit: Jira EL — reuse 41",
      "Toolkit: GH — needs credential 'missing-cred'",
      "Toolkit: Slack — new",
      "Toolkit: Flow — new (linked at import)",
      "Skill: notes",
      "Version 'latest' of Bot will be named base",
      "Model: 'gone' is not in the project; version 'base' of Bot will use 'm'",
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// The answer (AC-8, AC-9, AC-9a)
// ---------------------------------------------------------------------------------------------

describe("classifyAnswer", () => {
  const sent = [
    { entity: "agents", name: "Bot", versions: [{ agent_type: "openai" }] },
    { entity: "agents", name: "Flow", versions: [{ agent_type: "pipeline" }] },
    { entity: "toolkits", name: "Jira EL", type: "jira" },
    { entity: "toolkits", name: "GH", type: "github" },
    { entity: "skills", name: "notes" },
  ];

  it("imported, reused (not a failure), needs configuration", () => {
    const report = classifyAnswer(
      {
        result: {
          agents: [{ index: 0, id: 88, name: "Bot", versions: [] }, { index: 1, id: 89, name: "Flow", version_details: { agent_type: "pipeline" } }],
          toolkits: [{ index: 2, id: 41, name: "Jira EL" }, { index: 3, id: 90, name: "GH", meta: { import_incomplete: true } }],
          skills: [{ index: 4, id: 7, name: "notes" }],
        },
        errors: { toolkits: [{ index: 2, msg: 'Toolkit "Jira EL" already exists in project and was reused (existing toolkit ID: 41) instead of creating a new one' }], agents: [], skills: [] },
      },
      sent,
    );
    expect(report.failures).toEqual([]);
    expect(resultLines(report)).toEqual([
      "Imported: agent 'Bot' (88)",
      "Imported: pipeline 'Flow' (89)",
      "Imported: toolkit 'GH' (90)",
      "Imported: skill 'notes' (7)",
      "Reused: toolkit 'Jira EL' (41) already in the project",
      "Needs configuration: toolkit 'GH' (90) — missing credentials",
    ]);
    expect(newApplicationIds(report)).toEqual([88, 89]);
  });

  it("an embedded toolkit reused is a Reused line too", () => {
    const report = classifyAnswer({ errors: { toolkits: [{ index: 0, msg: 'Embedded toolkit "GH" already exists in project and was reused (existing toolkit ID: 5) instead of creating a new one' }] } }, sent);
    expect(resultLines(report)).toEqual(["Reused: toolkit 'GH' (5) already in the project"]);
    expect(report.failures).toEqual([]);
  });

  it("partial: Not imported lines and Imported k of n", () => {
    const report = classifyAnswer(
      { result: { agents: [{ index: 0, id: 88, name: "Bot" }] }, errors: { toolkits: [{ index: 3, msg: "Toolkit github is deprecated and was not imported" }], agents: [{ index: 1, msg: "Validation error: bad" }] } },
      sent,
    );
    expect(failureLines(report)).toEqual([
      "Not imported: toolkit 'GH': Toolkit github is deprecated and was not imported",
      "Not imported: pipeline 'Flow': Validation error: bad",
      "Imported 1 of 5 items",
    ]);
  });

  it("conversation starters block the whole list (AC-9a): every item gets its reason", () => {
    const block = "Not imported: another item in this import failed the conversation starter checks.";
    const report = classifyAnswer({ result: { agents: [] }, errors: { agents: [{ index: 0, msg: "Conversation starter 1 is too long" }, { index: 1, msg: block }] } }, sent.slice(0, 2));
    expect(failureLines(report)).toEqual([`Not imported: agent 'Bot': Conversation starter 1 is too long`, `Not imported: pipeline 'Flow': ${block}`, "Imported 0 of 2 items"]);
  });

  it("fork_toolkit: already_exists and the plain-string validation error", () => {
    const report = classifyAnswer({ result: { toolkits: [] }, already_exists: { toolkits: [{ index: 0, id: 12, name: "Jira EL" }] }, errors: { toolkits: ["Validation error on item: x"] } }, [{ name: "Jira EL" }]);
    expect(resultLines(report, { project: "Team QA" })).toEqual(["Already in Team QA: toolkit 'Jira EL' (12)"]);
    expect(report.failures).toEqual([{ kind: "toolkit", name: "", reason: "Validation error on item: x" }]);
  });
});

// ---------------------------------------------------------------------------------------------
// Links to nested agents (#8029)
// ---------------------------------------------------------------------------------------------

describe("prepareSubagentLinks", () => {
  const link = (uuid: string, agent: string, version: string) => ({ import_uuid: uuid, type: "application", name: "Flow", settings: { import_uuid: agent, import_version_uuid: version } });
  const flow = { name: "Flow", import_uuid: "f", versions: [{ name: "latest", import_version_uuid: "f1" }, { name: "v2", import_version_uuid: "f2" }] };
  const bot = { name: "Bot", import_uuid: "b", versions: [{ name: "base", tools: [{ import_uuid: "t1" }, { import_uuid: "l1" }] }, { name: "v2", tools: [{ import_uuid: "l2" }] }] };
  const jira = { import_uuid: "t1", type: "jira", name: "Jira EL", settings: {} };
  const links = (data: Record<string, unknown>) => prepareSubagentLinks(prepareImport(data, undefined).items);

  it("adds the variables the platform requires and its export leaves out; keeps the ones in the file", () => {
    const withVars = { ...link("l9", "g", "g1"), settings: { import_uuid: "g", import_version_uuid: "g1", variables: [{ name: "x" }] } };
    const items = links({ applications: [bot, flow], toolkits: [jira, link("l1", "f", "f1"), withVars] });
    expect(items.map((i) => i.settings)).toEqual([
      undefined,
      undefined,
      {},
      { import_uuid: "f", import_version_uuid: "f1", variables: [] },
      { import_uuid: "g", import_version_uuid: "g1", variables: [{ name: "x" }] },
    ]);
    expect((items[0]!.versions as Array<{ tools: unknown }>)[0]!.tools).toEqual([{ import_uuid: "t1" }, { import_uuid: "l1" }]);
  });

  it("an agent linked at two versions goes by name and version (after the renames), not as toolkits", () => {
    const items = links({ applications: [bot, flow], toolkits: [jira, link("l1", "f", "f1"), link("l2", "f", "f2")] });
    expect(items.map((i) => `${String(i.entity)} ${String(i.name)}`)).toEqual(["agents Bot", "agents Flow", "toolkits Jira EL"]);
    const byName = (version: string) => ({ type: "application", name: "Flow", toolkit_name: "Flow", settings: {}, selected_tools: [], application_version: version });
    expect((items[0]!.versions as Array<{ tools: unknown }>).map((v) => v.tools)).toEqual([[{ import_uuid: "t1" }, byName("base")], [byName("v2")]]);
  });

  it("never by name when two agents in the file share it", () => {
    const items = links({ applications: [bot, flow, { ...flow, import_uuid: "other" }], toolkits: [link("l1", "f", "f1"), link("l2", "f", "f2")] });
    expect(items.filter((i) => i.entity === "toolkits")).toHaveLength(2);
  });
});

describe("an agent created without a link (#8029)", () => {
  const sent = [
    { entity: "agents", name: "Bot", versions: [{ name: "base", tools: [{ import_uuid: "l1" }] }] },
    { entity: "toolkits", type: "application", name: "Flow", import_uuid: "l1" },
  ];
  const unbound = "Agent version with import_uuid='b' import_version_uuid='b1' can not be bound with toolkit_import_uuid='l1' cause the later was not imported";

  it("the result line says what is missing; the reason is given once", () => {
    const report = classifyAnswer({ result: { agents: [{ index: 0, id: 88, name: "Bot" }] }, errors: { agents: [{ index: 0, msg: unbound }, { index: 0, msg: unbound }], toolkits: [{ index: 1, msg: "Validation error: x" }] } }, sent);
    expect(resultLines(report)).toEqual(["Imported without sub-agent 'Flow': agent 'Bot' (88)"]);
    expect(failureLines(report)).toEqual(["Not imported: sub-agent link 'Flow': Validation error: x", "Imported 1 of 2 items"]);
    expect(newApplicationIds(report)).toEqual([88]);
  });

  it("a link that failed by itself keeps its reason", () => {
    const msg = "Can not bind toolkit_id=90 with application_id=88 application_version_id=1";
    const report = classifyAnswer({ result: { agents: [{ index: 0, id: 88, name: "Bot" }], toolkits: [{ index: 1, id: 90, name: "Flow" }] }, errors: { agents: [{ index: 0, msg }] } }, sent);
    expect(resultLines(report)[0]).toBe("Imported without sub-agent 'Flow': agent 'Bot' (88)");
    expect(report.failures).toEqual([{ kind: "sub-agent link", name: "Flow", reason: msg }]);
  });

  it("a link by name to an agent that was not imported is reported: the platform drops it silently", () => {
    const tools = [{ type: "application", name: "Flow", settings: {} }];
    const byName = [{ entity: "agents", name: "Bot", versions: [{ name: "base", tools }, { name: "v2", tools }] }];
    const report = classifyAnswer({ result: { agents: [{ index: 0, id: 88, name: "Bot" }] }, errors: {} }, byName);
    expect(resultLines(report)).toEqual(["Imported without sub-agent 'Flow': agent 'Bot' (88)"]);
    expect(report.failures).toEqual([{ kind: "sub-agent link", name: "Flow", reason: "the sub-agent was not imported" }]);
  });
});

// ---------------------------------------------------------------------------------------------
// Export counts, fork payload
// ---------------------------------------------------------------------------------------------

describe("bundleCounts and forkPayload", () => {
  const bundle = {
    applications: [{ name: "Bot", id: 3, owner_id: 9, versions: [{ name: "base", tools: [{ import_uuid: "t1" }, { import_uuid: "nested" }, { import_uuid: "gone" }] }] }],
    toolkits: [
      { import_uuid: "t1", type: "jira", name: "Jira EL", settings: { jira_configuration: { elitea_title: "j" } }, selected_tools: ["search"] },
      { import_uuid: "nested", type: "application", name: "Helper", settings: { import_uuid: "h" } },
    ],
    skills: [{ name: "notes", import_uuid: "s1", versions: [] }],
  };

  it("counts agents, toolkits (not linked agents) and skills, and whether credentials are named", () => {
    expect(bundleCounts(bundle)).toEqual({ applications: 1, toolkits: 1, skills: 1, credentials: true });
  });

  it("puts the full toolkits in the agents' tools, as the UI fork dialog does; skills after the agents", () => {
    const { body, sent } = forkPayload(prepareImport(bundle, undefined).items, "agents");
    const app = (body.applications as Array<{ versions: Array<{ tools: unknown[] }> }>)[0]!;
    expect(app.versions[0]!.tools).toEqual([
      { type: "jira", name: "Jira EL", toolkit_name: "Jira EL", settings: { jira_configuration: { elitea_title: "j" } }, selected_tools: ["search"], meta: {} },
      { type: "application", name: "Helper", toolkit_name: "Helper", settings: { import_uuid: "h" }, selected_tools: [], meta: {} },
    ]);
    expect(body.main_entity).toBe("agents");
    expect(sent.map((s) => s.name)).toEqual(["Bot", "notes"]);
    const skills = forkPayload(prepareImport({ skills: bundle.skills }, undefined).items, "skills");
    expect(skills.body).toEqual({ main_entity: "skills", skills: [{ name: "notes", import_uuid: "s1", versions: [], entity: "skills" }] });
  });

  it("sha256 of embedded files is taken from the export as is", () => {
    // A sanity check that the ZIP reader hands back the exact bytes the UI embeds.
    const { bundle: b } = parseZipExport(agentZip());
    const file = ((b as unknown as Bundle).skills[0]!.versions[0]!.files as Array<{ content_base64: string }>)[0]!;
    expect(createHash("sha256").update(Buffer.from(file.content_base64, "base64")).digest("hex")).toBe(createHash("sha256").update(GUIDE).digest("hex"));
  });
});
