import test from "node:test";
import assert from "node:assert";
import { buildInitialUserMessage } from "../agent/prompt";
import { TaskConfig } from "../config";
import { ChangedFile } from "../harness/types";

test("buildInitialUserMessage - includes incremental review context when supplied", () => {
  const mockConfig: Partial<TaskConfig> = {
    targetBranch: "main",
    sourceBranch: "feature/smart-review",
    pullRequestId: "1234",
    repoName: "my-repo",
  };

  const changedFiles: ChangedFile[] = [
    { path: "src/new.ts", status: "modified", additions: 5, deletions: 1, binary: false },
  ];

  const msg = buildInitialUserMessage(mockConfig as TaskConfig, changedFiles, {
    previousCommit: "deadbeef12345678",
    untouchedCount: 4,
  });

  assert.ok(msg.includes("Incremental (since commit `deadbeef`)"));
  assert.ok(msg.includes("4 file(s)"));
  assert.ok(msg.includes("Newly Modified Files to Review"));
  assert.ok(msg.includes("src/new.ts"));
});

test("buildInitialUserMessage - builds standard prompt when incremental context omitted", () => {
  const mockConfig: Partial<TaskConfig> = {
    targetBranch: "main",
    pullRequestId: "1234",
  };

  const changedFiles: ChangedFile[] = [
    { path: "src/new.ts", status: "added", additions: 10, deletions: 0, binary: false },
  ];

  const msg = buildInitialUserMessage(mockConfig as TaskConfig, changedFiles);

  assert.ok(!msg.includes("Incremental"));
  assert.ok(msg.includes("Changed Files (1 files):"));
});
