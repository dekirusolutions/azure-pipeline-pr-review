import test from "node:test";
import assert from "node:assert";
import { CommentStore } from "../harness/comments";

test("CommentStore - stages line, file, and PR comments with severity", () => {
  const store = new CommentStore();

  store.addLineComment("src/index.ts", 42, "Missing error boundary", "right", "critical");
  store.addFileComment("src/utils.ts", "Consider adding unit tests", "suggestion");
  store.addPrComment("Overall PR looks clean with minor suggestions", "info");

  const comments = store.getAllComments();
  assert.strictEqual(comments.length, 3);

  const lineComment = store.getLineComments()[0];
  assert.strictEqual(lineComment.filePath, "src/index.ts");
  assert.strictEqual(lineComment.lineNumber, 42);
  assert.strictEqual(lineComment.severity, "critical");

  const fileComment = store.getFileComments()[0];
  assert.strictEqual(fileComment.filePath, "src/utils.ts");
  assert.strictEqual(fileComment.severity, "suggestion");

  const prComment = store.getPrComments()[0];
  assert.strictEqual(prComment.severity, "info");
});

test("CommentStore - detects critical issues based on structured severity", () => {
  const store = new CommentStore();
  store.addLineComment("src/index.ts", 10, "Null pointer crash", "right", "critical");
  assert.strictEqual(store.hasCriticalIssues(), true);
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
