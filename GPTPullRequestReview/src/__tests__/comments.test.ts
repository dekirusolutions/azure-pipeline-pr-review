import test from "node:test";
import assert from "node:assert";
import { CommentStore } from "../harness/comments";

test("CommentStore - stages line, file, and PR comments with severity, range, and confidence", () => {
  const store = new CommentStore();

  store.addLineComment("src/index.ts", 42, "Missing error boundary", "right", "critical", 46, 0.95);
  store.addFileComment("src/utils.ts", "Untested edge case in parser", "suggestion", 0.8);
  store.addPrComment("Cross-file contract mismatch", "warning", 1.5);

  const comments = store.getAllComments();
  assert.strictEqual(comments.length, 3);

  const lineComment = store.getLineComments()[0];
  assert.strictEqual(lineComment.filePath, "src/index.ts");
  assert.strictEqual(lineComment.lineNumber, 42);
  assert.strictEqual(lineComment.endLineNumber, 46);
  assert.strictEqual(lineComment.severity, "critical");
  assert.strictEqual(lineComment.confidence, 0.95);

  const fileComment = store.getFileComments()[0];
  assert.strictEqual(fileComment.filePath, "src/utils.ts");
  assert.strictEqual(fileComment.severity, "suggestion");
  assert.strictEqual(fileComment.confidence, 0.8);

  const prComment = store.getPrComments()[0];
  assert.strictEqual(prComment.severity, "warning");
  assert.strictEqual(prComment.confidence, 1); // clamped
});

test("CommentStore - deduplicates identical comments and supports update/remove", () => {
  const store = new CommentStore();
  const r1 = store.addLineComment("src/app.ts", 10, "Null deref", "right", "warning", undefined, 0.8);
  const r2 = store.addLineComment("src/app.ts", 10, "Null deref", "right", "warning", undefined, 0.8);
  assert.ok(r1.includes("Successfully staged"));
  assert.ok(r2.includes("Duplicate"));
  assert.strictEqual(store.getAllComments().length, 1);

  const id = store.getAllComments()[0].id;
  store.updateComment(id, {
    content: "Confirmed null dereference when req.user is undefined",
    severity: "critical",
    lineNumber: 11,
    endLineNumber: 13,
    confidence: 0.92,
  });

  const updated = store.getCommentById(id)!;
  assert.strictEqual(updated.severity, "critical");
  assert.strictEqual(updated.lineNumber, 11);
  assert.strictEqual(updated.endLineNumber, 13);
  assert.strictEqual(updated.confidence, 0.92);
  assert.ok(store.formatCommentsForReview().includes(id));

  store.removeComment(id, "Handled by caller");
  assert.strictEqual(store.getAllComments().length, 0);
});

test("CommentStore - detects critical issues based on structured severity", () => {
  const store = new CommentStore();
  store.addLineComment("src/index.ts", 10, "Null pointer crash", "right", "critical");
  assert.strictEqual(store.hasCriticalIssues(), true);
});

test("CommentStore - does NOT flag critical issues for needs_work without critical comments", () => {
  const store = new CommentStore();
  store.addLineComment("src/index.ts", 10, "Unhandled timeout edge case", "right", "warning");
  store.markFinished("Warnings found", "needs_work");
  assert.strictEqual(store.hasCriticalIssues(), false);

  const storeNoComments = new CommentStore();
  storeNoComments.markFinished("Minor improvements needed", "needs_work");
  assert.strictEqual(storeNoComments.hasCriticalIssues(), false);
});

test("CommentStore - does NOT flag critical issues when only warnings/suggestions are present", () => {
  const store = new CommentStore();
  store.addLineComment("src/index.ts", 10, "Consider optimizing this loop", "right", "suggestion");
  store.addFileComment("src/app.ts", "Missing jsdoc comments", "info");
  assert.strictEqual(store.hasCriticalIssues(), false);
});

test("CommentStore - does NOT trigger false positive on negative phrasing", () => {
  const store = new CommentStore();
  store.setSummary("### Summary\nNo critical issues, zero vulnerabilities found during review.");
  assert.strictEqual(store.hasCriticalIssues(), false);
});

test("CommentStore - honors explicit verdict in markFinished", () => {
  const store = new CommentStore();
  store.markFinished("LGTM", "approve", false);
  assert.strictEqual(store.hasCriticalIssues(), false);

  const store2 = new CommentStore();
  store2.markFinished("Needs rework", "reject", true);
  assert.strictEqual(store2.hasCriticalIssues(), true);
});
