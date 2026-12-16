import { describe, expect, it } from "vitest";
import { EliteaError } from "../src/elitea.js";
import { CliError, EXIT, exitCodeOf } from "../src/errors.js";
import { formatTable } from "../src/output.js";
import {
  apiType,
  checkFolderName,
  chunks,
  folderError,
  foldersNamed,
  moveExit,
  nameTaken,
  parseFolderType,
  sortFolders,
  withArticle,
} from "../src/foldersCore.js";

const said = (status: number, text: string) => new EliteaError(`EliteA failed: HTTP ${status} — ${text}`, status, undefined, { text, fields: [] });

describe("foldersCore", () => {
  it("types: credential is configuration; any case; unknown → exit 2", () => {
    expect(apiType(parseFolderType("Credential"))).toBe("configuration");
    expect(apiType("mcp")).toBe("mcp");
    expect(() => parseFolderType("folder")).toThrow("Unknown type 'folder'. Use one of: agent, pipeline, skill, toolkit, mcp, credential");
    expect(withArticle("agent")).toBe("an agent");
    expect(withArticle("mcp")).toBe("an MCP");
    expect(withArticle("skill")).toBe("a skill");
  });

  it("names: trimmed; 128 Unicode characters at most", () => {
    expect(checkFolderName("  a  ")).toBe("a");
    expect(checkFolderName("é".repeat(128))).toHaveLength(128);
    expect(() => checkFolderName("😀".repeat(129))).toThrow("Folder name must be 128 characters or less");
    expect(() => checkFolderName("\t")).toThrow("Folder name is required");
  });

  it("pinned first, then by name in any case; names match exactly in any case", () => {
    const fs = [
      { id: 1, name: "beta", meta: {} },
      { id: 2, name: "Alpha", meta: {} },
      { id: 3, name: "zeta", meta: { is_pinned: true } },
    ];
    expect(sortFolders(fs).map((f) => f.id)).toEqual([3, 2, 1]);
    expect(foldersNamed(fs, "ALPHA").map((f) => f.id)).toEqual([2]);
    expect(foldersNamed(fs, "alp")).toEqual([]);
    expect(nameTaken(fs, " BETA ", 2)?.id).toBe(1);
    expect(nameTaken(fs, "beta", 1)).toBeUndefined();
  });

  it("refusals by text: read-only → 4, duplicate → 6 in the CLI's words, other 404 → 5, 400 → 6", () => {
    const ro = folderError(said(404, "You have read-only access to this folder"));
    expect(ro).toBeInstanceOf(CliError);
    expect(exitCodeOf(ro)).toBe(EXIT.denied);
    const dup = folderError(said(404, "A 'configuration' folder named 'X' already exists")) as Error;
    expect([exitCodeOf(dup), dup.message]).toEqual([EXIT.conflict, "A 'credential' folder named 'X' already exists"]);
    expect(exitCodeOf(folderError(said(404, "Folder not found")))).toBe(EXIT.notFound);
    expect(exitCodeOf(folderError(said(400, "Folder type mismatch. Folder is for 'skill' but entity is 'agent'")))).toBe(EXIT.conflict);
    const down = said(503, "busy");
    expect(folderError(down)).toBe(down);
  });

  it("multi-item exit (AC-14)", () => {
    expect(moveExit([])).toBe(EXIT.ok);
    expect(moveExit(["denied", "denied"])).toBe(EXIT.denied);
    expect(moveExit(["notFound"])).toBe(EXIT.notFound);
    expect(moveExit(["denied", "notFound"])).toBe(EXIT.conflict);
    expect(moveExit(["other"])).toBe(EXIT.conflict);
  });

  it("chunks of 100", () => {
    expect(chunks([...Array(250).keys()]).map((c) => c.length)).toEqual([100, 100, 50]);
  });

  it("formatTable: a flex column before the last is cut, the last keeps its width", () => {
    const lines = formatTable(["ID", "DESCRIPTION", "FOLDER"], [["1", "x".repeat(100), "Release tools"]], 40, 1);
    expect(lines[1]).toHaveLength(40);
    expect(lines[1]).toMatch(/^1\s+x+…\s+Release tools$/);
    // Without flex: the old behaviour (the last column cut).
    expect(formatTable(["A", "B"], [["1", "y".repeat(50)]], 20)[1]).toBe(`1  ${"y".repeat(16)}…`);
  });
});
