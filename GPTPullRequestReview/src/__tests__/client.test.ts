import test from "node:test";
import assert from "node:assert";
import {
  formatCommentContent,
  buildLineThreadBody,
  AI_COMMENT_MARKER,
  parseReviewState,
  serializeReviewState,
} from "../ado/client";

test("formatCommentContent - includes AI marker", () => {
  const result = formatCommentContent("This is a review comment.");
  assert.ok(result.includes(AI_COMMENT_MARKER));
  assert.ok(result.includes("This is a review comment."));
});

test("formatCommentContent - formats severities with Azure DevOps markdown (no GitHub alerts)", () => {
  const critical = formatCommentContent("Severe memory leak detected", "critical");
  assert.ok(critical.includes("🚨 **Critical**"));
  assert.ok(!critical.includes("[!CAUTION]"));
  assert.ok(critical.includes("Severe memory leak detected"));

  const warning = formatCommentContent("Possible null pointer exception", "warning");
  assert.ok(warning.includes("⚠️ **Warning**"));
  assert.ok(!warning.includes("[!WARNING]"));
  assert.ok(warning.includes("Possible null pointer exception"));

  const suggestion = formatCommentContent("Use const instead of let here", "suggestion");
  assert.ok(suggestion.includes("💡 **Suggestion**"));
  assert.ok(!suggestion.includes("[!TIP]"));
  assert.ok(suggestion.includes("Use const instead of let here"));

  const info = formatCommentContent("Informational observation", "info");
  assert.ok(info.includes("ℹ️ **Info**"));
  assert.ok(info.includes("Informational observation"));
});

test("buildLineThreadBody - supports single-line, multi-line, left/right side, and iterationContext", () => {
  const single = buildLineThreadBody({
    filePath: "src/app.ts",
    lineNumber: 12,
    endOffset: 25,
    content: "Null dereference",
    side: "right",
    severity: "critical",
    iterationContext: { firstComparingIteration: 1, secondComparingIteration: 3 },
  });

  assert.strictEqual(single.threadContext.filePath, "/src/app.ts");
  assert.deepStrictEqual(single.threadContext.rightFileStart, { line: 12, offset: 1 });
  assert.deepStrictEqual(single.threadContext.rightFileEnd, { line: 12, offset: 25 });
  assert.strictEqual(single.threadContext.leftFileStart, undefined);
  assert.deepStrictEqual(single.pullRequestThreadContext, {
    iterationContext: { firstComparingIteration: 1, secondComparingIteration: 3 },
  });

  const multiLeft = buildLineThreadBody({
    filePath: "\\src\\legacy.ts",
    lineNumber: 40,
    endLineNumber: 45,
    content: "Removed validation check",
    side: "left",
    severity: "warning",
  });

  assert.strictEqual(multiLeft.threadContext.filePath, "/src/legacy.ts");
  assert.deepStrictEqual(multiLeft.threadContext.leftFileStart, { line: 40, offset: 1 });
  assert.deepStrictEqual(multiLeft.threadContext.leftFileEnd, { line: 45, offset: 1 });
  assert.strictEqual(multiLeft.threadContext.rightFileStart, undefined);
  assert.strictEqual(multiLeft.pullRequestThreadContext, undefined);
});

test("parseReviewState & serializeReviewState - round trip state metadata correctly", () => {
  const state = {
    lastCommit: "a1b2c3d4e5f67890",
    summaryThreadId: 101,
    summaryCommentId: 202,
    reviewedAt: "2026-09-07T12:00:00.000Z",
    reviewedFiles: ["src/app.ts", "src/config.ts"],
  };

  const serialized = serializeReviewState(state);
  assert.ok(serialized.startsWith("<!-- ai-pr-reviewer-state:"));
  assert.ok(serialized.endsWith("-->"));

  const comment = `## 🤖 AI Pull Request Review\n\nAll clear!\n\n${serialized}`;
  const parsed = parseReviewState(comment);

  assert.notStrictEqual(parsed, null);
  assert.strictEqual(parsed?.lastCommit, "a1b2c3d4e5f67890");
  assert.strictEqual(parsed?.summaryThreadId, 101);
  assert.strictEqual(parsed?.summaryCommentId, 202);
  assert.strictEqual(parsed?.reviewedAt, "2026-09-07T12:00:00.000Z");
  assert.deepStrictEqual(parsed?.reviewedFiles, ["src/app.ts", "src/config.ts"]);
});

test("parseReviewState - returns null for comments without review state or malformed json", () => {
  assert.strictEqual(parseReviewState("No state here"), null);
  assert.strictEqual(parseReviewState("<!-- ai-pr-reviewer-state: not valid json -->"), null);
});
