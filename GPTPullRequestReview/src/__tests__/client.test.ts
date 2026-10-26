import test from "node:test";
import assert from "node:assert";
import {
  formatCommentContent,
  AI_COMMENT_MARKER,
  parseReviewState,
  serializeReviewState,
} from "../ado/client";

test("formatCommentContent - includes AI marker", () => {
  const result = formatCommentContent("This is a review comment.");
  assert.ok(result.includes(AI_COMMENT_MARKER));
  assert.ok(result.includes("This is a review comment."));
});

test("formatCommentContent - formats critical severity with caution alert", () => {
  const result = formatCommentContent("Severe memory leak detected", "critical");
  assert.ok(result.includes("> [!CAUTION]"));
  assert.ok(result.includes("Critical Issue Identified"));
  assert.ok(result.includes("Severe memory leak detected"));
});

test("formatCommentContent - formats warning severity with warning alert", () => {
  const result = formatCommentContent("Possible null pointer exception", "warning");
  assert.ok(result.includes("> [!WARNING]"));
  assert.ok(result.includes("Possible null pointer exception"));
});

test("formatCommentContent - formats suggestion severity with tip alert", () => {
  const result = formatCommentContent("Use const instead of let here", "suggestion");
  assert.ok(result.includes("> [!TIP]"));
  assert.ok(result.includes("Use const instead of let here"));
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
