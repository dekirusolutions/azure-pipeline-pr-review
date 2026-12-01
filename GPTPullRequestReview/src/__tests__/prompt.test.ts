import test from "node:test";
import assert from "node:assert";
import { buildInitialUserMessage, buildSystemPrompt } from "../agent/prompt";
import { TaskConfig } from "../config";
import { ChangedFile, ReviewContext } from "../harness/types";

test("buildSystemPrompt - enforces high-signal rules and supports specialist lenses", () => {
  const mockConfig = {
    instructions: "Follow strict TypeScript guidelines.",
  } as TaskConfig;

  const standard = buildSystemPrompt(mockConfig);
  assert.ok(standard.includes("Zero comments is the ideal output for a clean PR"));
  assert.ok(standard.includes("Follow strict TypeScript guidelines."));
  assert.ok(standard.includes("list_staged_comments"));

  const correctness = buildSystemPrompt(mockConfig, "correctness");
  assert.ok(correctness.includes("SPECIALIST LENS: LOGIC, CORRECTNESS & CROSS-FILE CONTRACTS"));

  const security = buildSystemPrompt(mockConfig, "security_robustness");
  assert.ok(security.includes("SPECIALIST LENS: SECURITY, ROBUSTNESS & PERFORMANCE"));
});

test("buildInitialUserMessage - includes incremental review context when supplied (legacy shape)", () => {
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

test("buildInitialUserMessage - renders full ReviewContext metadata, threads, guidelines, and preloaded diffs", () => {
  const mockConfig: Partial<TaskConfig> = {
    targetBranch: "origin/main",
    sourceBranch: "refs/heads/feat/auth",
    pullRequestId: "99",
    repoName: "app-core",
  };

  const changedFiles: ChangedFile[] = [
    { path: "src/auth.ts", status: "modified", additions: 12, deletions: 4, binary: false },
    { path: "src/huge.ts", status: "modified", additions: 300, deletions: 50, binary: false },
  ];

  const reviewContext: ReviewContext = {
    prMetadata: {
      title: "Enforce JWT audience validation",
      description: "Fixes missing aud claim check in middleware.",
      createdBy: "Jane Doe",
      isDraft: false,
      labels: ["security"],
      workItems: [{ id: "421" }],
    },
    existingThreads: [
      {
        id: 7,
        status: "active",
        filePath: "src/auth.ts",
        lineNumber: 18,
        comments: [{ author: "Jane Doe", content: "Intentional fallback for local dev.", isBot: false }],
      },
    ],
    commitLog: "abc1234 | Jane Doe | 2026-11-30 | Validate aud claim",
    repoGuidelines: [{ path: "AGENTS.md", content: "Always check tenant isolation." }],
    preloadedDiffs: "#### Diff: src/auth.ts\n```diff\n   18 |   18 |  const ok = true;\n```",
    preloadedFilePaths: ["src/auth.ts"],
    omittedDiffFilePaths: ["src/huge.ts"],
  };

  const msg = buildInitialUserMessage(mockConfig as TaskConfig, changedFiles, reviewContext);

  assert.ok(msg.includes("Enforce JWT audience validation"));
  assert.ok(msg.includes("Fixes missing aud claim check in middleware."));
  assert.ok(msg.includes("Jane Doe"));
  assert.ok(msg.includes("#421"));
  assert.ok(msg.includes("Existing PR Discussion Threads (1)"));
  assert.ok(msg.includes("Intentional fallback for local dev."));
  assert.ok(msg.includes("Validate aud claim"));
  assert.ok(msg.includes("Always check tenant isolation."));
  assert.ok(msg.includes("Preloaded Annotated Diffs"));
  assert.ok(msg.includes("src/huge.ts"));
});

test("buildInitialUserMessage - builds standard prompt when context omitted", () => {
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
