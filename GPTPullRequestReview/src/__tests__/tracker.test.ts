import test from "node:test";
import assert from "node:assert";
import { ReviewProgressTracker, matchesIgnorePattern } from "../harness/tracker";
import { CommentStore } from "../harness/comments";
import { ChangedFile } from "../harness/types";

test("matchesIgnorePattern - matches lockfiles and globs correctly", () => {
  assert.strictEqual(matchesIgnorePattern("package-lock.json", "package-lock.json"), true);
  assert.strictEqual(matchesIgnorePattern("sub/dir/package-lock.json", "package-lock.json"), true);
  assert.strictEqual(matchesIgnorePattern("bundle.min.js", "*.min.js"), true);
  assert.strictEqual(matchesIgnorePattern("assets/app.min.css", "*.min.css"), true);
  assert.strictEqual(matchesIgnorePattern("src/app.ts", "*.min.js"), false);
});

test("ReviewProgressTracker - auto-skips binary files and ignore patterns", () => {
  const changedFiles: ChangedFile[] = [
    { path: "src/index.ts", status: "modified", additions: 10, deletions: 2, binary: false },
    { path: "package-lock.json", status: "modified", additions: 500, deletions: 100, binary: false },
    { path: "images/logo.png", status: "added", additions: 0, deletions: 0, binary: true },
  ];

  const store = new CommentStore();
  const tracker = new ReviewProgressTracker(changedFiles, store);

  assert.strictEqual(tracker.getPendingFiles().length, 1);
  assert.strictEqual(tracker.getPendingFiles()[0].path, "src/index.ts");
  assert.strictEqual(tracker.getSkippedFiles().length, 2);

  const lockProgress = tracker.getFileStatus("package-lock.json");
  assert.strictEqual(lockProgress?.status, "skipped");

  const binaryProgress = tracker.getFileStatus("images/logo.png");
  assert.strictEqual(binaryProgress?.status, "skipped");
});

test("ReviewProgressTracker - marks reviewed and tracks completion", () => {
  const changedFiles: ChangedFile[] = [
    { path: "src/utils.ts", status: "modified", additions: 5, deletions: 0, binary: false },
  ];

  const store = new CommentStore();
  const tracker = new ReviewProgressTracker(changedFiles, store);

  assert.strictEqual(tracker.isAllReviewed(), false);

  tracker.markReviewed("src/utils.ts", "Verified logic");
  assert.strictEqual(tracker.isAllReviewed(), true);
  assert.strictEqual(tracker.getReviewedFiles().length, 1);
});

test("ReviewProgressTracker - initializes with unchangedFiles pre-populated as reviewed", () => {
  const changedFiles: ChangedFile[] = [
    { path: "src/new-feature.ts", status: "added", additions: 20, deletions: 0, binary: false },
  ];
  const unchangedFiles = ["src/existing.ts", "src/legacy.ts"];

  const store = new CommentStore();
  const tracker = new ReviewProgressTracker(changedFiles, store, [], unchangedFiles);

  assert.strictEqual(tracker.getPendingFiles().length, 1);
  assert.strictEqual(tracker.getPendingFiles()[0].path, "src/new-feature.ts");
  assert.strictEqual(tracker.getReviewedFiles().length, 2);

  const existingStatus = tracker.getFileStatus("src/existing.ts");
  assert.strictEqual(existingStatus?.status, "reviewed");
  assert.strictEqual(existingStatus?.notes, "Unchanged since previous review");

  assert.strictEqual(tracker.isAllReviewed(), false);
  tracker.markReviewed("src/new-feature.ts", "New feature verified");
  assert.strictEqual(tracker.isAllReviewed(), true);
  assert.strictEqual(tracker.getReviewedFiles().length, 3);
});
