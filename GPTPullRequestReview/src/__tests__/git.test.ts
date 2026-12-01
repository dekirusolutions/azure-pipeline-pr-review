import test from "node:test";
import assert from "node:assert";
import {
  annotateUnifiedDiff,
  parseNameStatusOutput,
  parseNumstatOutput,
  findFiles,
  searchInFiles,
} from "../harness/git";

test("annotateUnifiedDiff - annotates context, additions, deletions across hunks", () => {
  const raw = [
    "diff --git a/src/math.ts b/src/math.ts",
    "index 1111111..2222222 100644",
    "--- a/src/math.ts",
    "+++ b/src/math.ts",
    "@@ -10,4 +10,5 @@ export function add(a: number, b: number) {",
    "   const x = a;",
    "-  return x + b;",
    "+  const y = b;",
    "+  return x + y;",
    " }",
    "\\ No newline at end of file",
  ].join("\n");

  const annotated = annotateUnifiedDiff(raw);
  assert.ok(annotated.includes('[OLD | NEW] Line numbers: use NEW for side="right", OLD for side="left".'));
  assert.ok(annotated.includes("  10 |   10 |    const x = a;"));
  assert.ok(annotated.includes("  11 |      | -  return x + b;"));
  assert.ok(annotated.includes("     |   11 | +  const y = b;"));
  assert.ok(annotated.includes("     |   12 | +  return x + y;"));
  assert.ok(annotated.includes("  12 |   13 |  }"));
  assert.ok(annotated.includes("\\ No newline at end of file"));
});

test("parseNameStatusOutput - handles spaces in filenames and renames cleanly", () => {
  const raw = [
    "A\tsrc/new file with spaces.ts",
    "M\tsrc/config.ts",
    "D\told path/removed.ts",
    "R100\tsrc/old name.ts\tsrc/new name.ts",
  ].join("\n");

  const map = parseNameStatusOutput(raw);
  assert.deepStrictEqual(map.get("src/new file with spaces.ts"), {
    status: "added",
    oldPath: undefined,
  });
  assert.deepStrictEqual(map.get("src/config.ts"), {
    status: "modified",
    oldPath: undefined,
  });
  assert.deepStrictEqual(map.get("old path/removed.ts"), {
    status: "deleted",
    oldPath: undefined,
  });
  assert.deepStrictEqual(map.get("src/new name.ts"), {
    status: "renamed",
    oldPath: "src/old name.ts",
  });
});

test("parseNumstatOutput - parses additions, deletions, binary files, and renames", () => {
  const raw = [
    "15\t3\tsrc/my file.ts",
    "-\t-\tassets/icon.png",
    "4\t2\tsrc/{old => new}/handler.ts",
  ].join("\n");

  const stats = parseNumstatOutput(raw);
  assert.deepStrictEqual(stats.get("src/my file.ts"), {
    additions: 15,
    deletions: 3,
    binary: false,
  });
  assert.deepStrictEqual(stats.get("assets/icon.png"), {
    additions: 0,
    deletions: 0,
    binary: true,
  });
  assert.deepStrictEqual(stats.get("src/new/handler.ts"), {
    additions: 4,
    deletions: 2,
    binary: false,
  });
});

test("findFiles & searchInFiles - locates tracked files and literal matches", async () => {
  const files = await findFiles("harness/*.ts", 50);
  assert.ok(files.includes("src/harness/git.ts") || files.includes("GPTPullRequestReview/src/harness/git.ts"));

  const searchRes = await searchInFiles("annotateUnifiedDiff", "*.ts", 10, {
    caseSensitive: true,
    literal: true,
    contextLines: 1,
  });
  assert.ok(searchRes.includes("annotateUnifiedDiff"));
});
