import { describe, expect, it } from "vitest";
import { EXIT, exitCodeOf } from "../src/errors.js";
import {
  applyChanges,
  checkExit,
  checkLines,
  checkName,
  checkReport,
  findIndex,
  historyOf,
  indexingBlocker,
  itemsLabel,
  noHits,
  parseSets,
  quoteArg,
  runParams,
  savedSettings,
  searchHit,
  searchList,
  settingKeys,
  settingsFromDoc,
  statusLines,
  toolNotSelected,
  unknownKey,
  withoutNulls,
  type IndexRow,
} from "../src/indexesCore.js";
import type { Toolkit, ToolkitType } from "../src/elitea.js";

const TYPE: ToolkitType = {
  title: "confluence",
  properties: {
    selected_tools: {
      type: "array",
      items: { enum: ["index_data", "search_index", "check_for_changes"], type: "string" },
      args_schemas: { index_data: { properties: { index_name: {}, clean_index: {}, progress_step: {}, chunking_config: {}, space_key: {} } } },
    },
  },
};

const toolkit = (settings: Record<string, unknown>): Toolkit => ({ id: 115, type: "confluence", name: "Confluence EL", settings });
const row = (metadata: IndexRow["metadata"], extra: Partial<IndexRow> = {}): IndexRow => ({ id: "r1", metadata: { collection: "docs", ...metadata }, ...extra });

function thrown(f: () => unknown): { code: number; message: string } {
  try {
    f();
  } catch (err) {
    return { code: exitCodeOf(err), message: (err as Error).message };
  }
  throw new Error("expected a throw");
}

describe("rows", () => {
  it("finds an index by its exact name; an unknown one names the others (exit 5)", () => {
    const rows = [row({ collection: "docs" }), row({ collection: "Docs" })];
    expect(findIndex(rows, "Docs", "Confluence EL").metadata.collection).toBe("Docs");
    expect(thrown(() => findIndex(rows, "doc", "Confluence EL"))).toEqual({ code: EXIT.notFound, message: "No index 'doc' in Confluence EL. Indexes: docs, Docs" });
    expect(thrown(() => findIndex([], "x", "T")).message).toBe("No index 'x' in T. Indexes: none");
  });

  it("counts from the run's report; skipped as the SDK's JSON text (live dev, 0.13.9)", () => {
    const m = { indexed: 0, total: 33, skipped: JSON.stringify({ items_processed: 0, total_skipped: 33 }), report: { totals: { indexed: 0, skipped: 33, not_indexed: 2, failed: 1, total: 33 } } };
    expect(statusLines(row(m), "T")[2]).toBe("Items:    0 indexed, 33 skipped, 2 not indexed, 1 failed, 33 total");
    expect(statusLines(row({ indexed: 1, skipped: JSON.stringify({ total_skipped: 4 }) }), "T")[2]).toBe("Items:    1 indexed, 4 skipped, ? total");
    expect(itemsLabel({ indexed: 5, report: JSON.stringify({ totals: { total: 9 } }) })).toBe("5/9");
    expect(itemsLabel({ state: "in_progress", indexed: 0, report: { totals: { total: 9 } } })).toBe("0/?");
  });

  it("items: indexed/total, ? while the total is unknown", () => {
    expect(itemsLabel({ indexed: 412, total: 412 })).toBe("412/412");
    expect(itemsLabel({ indexed: 3 })).toBe("3/?");
    expect(itemsLabel({})).toBe("0/?");
  });

  it("status block: counts, chunks, error; a stale run says how to stop it (AC-3, AC-3b)", () => {
    const done = statusLines(row({ state: "completed", indexed: 10, skipped: 2, total: 12, indexed_chunks: 40, updated_on: 0 }), "Confluence EL");
    expect(done).toEqual(["Index:    docs (Confluence EL)", "State:    completed", "Items:    10 indexed, 2 skipped, 12 total", "Chunks:   40"]);
    const failed = statusLines(row({ state: "failed", error: "401 Bad credentials\nsecond" }), "T");
    expect(failed.slice(-2)).toEqual(["Error:    401 Bad credentials", "          second"]);
    expect(statusLines(row({ state: "partly_indexed", error: "2 skipped" }), "T").at(-1)).toBe("Report:   2 skipped");
    const stale = statusLines(row({ state: "in_progress" }, { stale: true }), "Confluence EL", "Confluence EL");
    expect(stale[1]).toBe('State:    in_progress (stale: no progress for 5 minutes or more; stop it with elitea-cli indexes stop "Confluence EL" docs)');
  });

  it("status --check exits by state (AC-3a)", () => {
    expect(checkExit(row({ state: "completed" }))).toBe(EXIT.ok);
    expect(checkExit(row({ state: "partly_indexed" }))).toBe(EXIT.ok);
    expect(checkExit(row({ state: "in_progress" }))).toBe(EXIT.timeout);
    expect(checkExit(row({ state: "in_progress" }, { stale: true }))).toBe(EXIT.general);
    expect(checkExit(row({ state: "failed" }))).toBe(EXIT.general);
    expect(checkExit(row({ state: "cancelled" }))).toBe(EXIT.general);
  });

  it("history newest first, also when stored as JSON text", () => {
    expect(historyOf({ history: [{ state: "created" }, { state: "failed" }] }).map((h) => h.state)).toEqual(["failed", "created"]);
    expect(historyOf({ history: JSON.stringify([{ state: "a" }, { state: "b" }]) }).map((h) => h.state)).toEqual(["b", "a"]);
    expect(historyOf({ history: "not json" })).toEqual([]);
  });

  it("saved settings: an object, JSON text, or none", () => {
    expect(savedSettings({ index_configuration: { a: 1 } })).toEqual({ a: 1 });
    expect(savedSettings({ index_configuration: '{"a": 2}' })).toEqual({ a: 2 });
    expect(savedSettings({ index_configuration: {} })).toBeUndefined();
    expect(savedSettings({})).toBeUndefined();
  });

  it("quotes arguments only when a shell needs it", () => {
    expect(quoteArg("docs")).toBe("docs");
    expect(quoteArg("Confluence EL")).toBe('"Confluence EL"');
    expect(quoteArg('a"b')).toBe('"a\\"b"');
  });
});

describe("toolkits that can index", () => {
  it("a type without index tools, then missing PGVector or embedding settings", () => {
    expect(indexingBlocker(toolkit({ pgvector_configuration: { elitea_title: "pg" }, embedding_model: "e" }), TYPE)).toBeUndefined();
    expect(indexingBlocker(toolkit({}), { properties: { selected_tools: { items: { enum: ["post"] } } } })).toBe("Confluence EL has no indexing: its type has no index tools");
    expect(indexingBlocker(toolkit({ embedding_model: "e" }), TYPE)).toBe(
      "Confluence EL has no indexing: set pgvector_configuration and embedding_model first (elitea-cli toolkits update)",
    );
  });

  it("a tool not selected (an empty selection means all)", () => {
    expect(toolNotSelected(toolkit({ selected_tools: ["search_index"] }), "index_data")).toContain("does not have the index_data tool selected");
    expect(toolNotSelected(toolkit({ selected_tools: [] }), "index_data")).toBeUndefined();
    expect(toolNotSelected(toolkit({ selected_tools: ["index_data"] }), "index_data")).toBeUndefined();
  });

  it("setting keys are index_data's parameters but the name and clean", () => {
    expect(settingKeys(TYPE)).toEqual(["progress_step", "chunking_config", "space_key"]);
    expect(settingKeys({ properties: {} })).toBeUndefined();
  });
});

describe("settings", () => {
  it("--set reads values as YAML", () => {
    expect(parseSets(["progress_step=20", "space_key=EL", "flag=true", "list=[a, b]", "gone=null", "empty="])).toEqual({
      progress_step: 20,
      space_key: "EL",
      flag: true,
      list: ["a", "b"],
      gone: null,
      empty: "",
    });
    expect(thrown(() => parseSets(["nokey"]))).toEqual({ code: EXIT.usage, message: '--set takes key=value, got "nokey"' });
    expect(parseSets("one=1")).toEqual({ one: 1 });
  });

  it("files: plain settings, the get -o yaml shape, or {index_configuration}", () => {
    expect(settingsFromDoc({ space_key: "EL" })).toEqual({ settings: { space_key: "EL" }, name: undefined });
    expect(settingsFromDoc({ id: "r", metadata: { collection: "docs", state: "completed", index_configuration: { space_key: "EL", index_name: "docs" } } })).toEqual({
      settings: { space_key: "EL", index_name: "docs" },
      name: "docs",
    });
    expect(settingsFromDoc({ index_configuration: { index_name: "x", a: 1 } })).toEqual({ settings: { index_name: "x", a: 1 }, name: "x" });
  });

  it("unknown keys; name, clean and platform keys are not checked", () => {
    const keys = ["space_key"];
    expect(unknownKey({ space_key: 1, index_name: "x", clean_index: true, _initiator: "u" }, keys)).toBeUndefined();
    expect(unknownKey({ space_ky: 1 }, keys)).toBe("space_ky");
    expect(unknownKey({ anything: 1 }, undefined)).toBeUndefined();
  });

  it("index names are 1–32 characters (AC-6)", () => {
    expect(thrown(() => checkName(""))).toEqual({ code: EXIT.usage, message: "Index names are 1–32 characters" });
    expect(thrown(() => checkName("x".repeat(33))).code).toBe(EXIT.usage);
    expect(() => checkName("x".repeat(32))).not.toThrow();
  });

  it("changes: null removes a key; nulls never count", () => {
    expect(applyChanges({ a: 1, b: 2 }, { b: null, c: 3 })).toEqual({ a: 1, c: 3 });
    expect(withoutNulls({ a: null, b: 0 })).toEqual({ b: 0 });
  });

  it("run parameters: this index's name, clean only when given, no nulls", () => {
    expect(runParams("docs", { index_name: "old", space_key: "EL", branch: null })).toEqual({ space_key: "EL", index_name: "docs" });
    expect(runParams("docs", { clean_index: true }, false)).toEqual({ clean_index: false, index_name: "docs" });
  });
});

describe("search and check answers", () => {
  const hits = [{ page_content: "Release\nprocess", metadata: { source: "Release page", id: 7 }, score: 0.81234 }];

  it("reads the tool's 'Found N documents' text as a list (AC-18)", () => {
    expect(searchList(`Found 1 documents matching the query\n${JSON.stringify(hits, null, 4)}`)).toEqual(hits);
    expect(searchList(hits)).toEqual(hits);
    expect(searchList("something else")).toBeUndefined();
    expect(searchList("Found 2 documents matching the query\n[not json")).toBeUndefined();
    expect(noHits("No documents found matching the query.")).toBe(true);
    expect(noHits("No documents found by query 'x' and filter '{}'")).toBe(true);
  });

  it("a hit: SOURCE is source_info.location, else metadata.source, else the id; TEXT on one line", () => {
    // Live dev (artifact toolkit): metadata.source is the worker's temp file.
    expect(searchHit({ page_content: "x", metadata: { source: "/tmp/tmp73dh6yr3.md", source_info: { location: "attach/CLAUDE.md" } } }).source).toBe("attach/CLAUDE.md");
    expect(searchHit(hits[0])).toMatchObject({ score: 0.81234, source: "Release page", text: "Release process" });
    expect(searchHit({ page_content: "x", metadata: { source_info: { location: "EL / Page" }, id: 3 } }).source).toBe("EL / Page");
    expect(searchHit({ page_content: "x", metadata: { id: 3 } }).source).toBe("3");
  });

  it("check report lines (AC-21)", () => {
    const report = checkReport(JSON.stringify({ status: "add_only", counts: { added: 3, changed: 0, removed: 0, unchanged: 40 }, warnings: ["w1"], reason: "new pages" }))!;
    expect(checkLines(report, "Confluence EL", "docs")).toEqual([
      'New items only: run elitea-cli indexes run "Confluence EL" docs',
      "Items: 3 added, 0 changed, 0 removed, 40 unchanged",
      "Reason: new pages",
      "Warning: w1",
    ]);
    expect(checkLines({ status: "up_to_date" }, "T", "i")[0]).toBe("Up to date");
    expect(checkLines({ status: "needs_clean_reindex" }, "T", "i")[0]).toBe("Items changed or removed: run elitea-cli indexes run T i --clean");
    expect(checkLines({ status: "incomplete", counts: { not_indexed: 2 } }, "T", "i")).toEqual(["Could not check every item", "Items: 0 added, 0 changed, 0 removed, 0 unchanged, 2 not indexed"]);
    expect(checkReport("plain text")).toBeUndefined();
  });
});
