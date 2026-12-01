import test from "node:test";
import assert from "node:assert";
import { TaskConfig } from "../config";
import { CommentStore } from "../harness/comments";
import { ReviewProgressTracker } from "../harness/tracker";
import { ChangedFile } from "../harness/types";
import {
  runAgentLoop,
  shouldUseMultiPerspective,
  runReviewOrchestrator,
} from "../agent/loop";

function makeConfig(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return {
    provider: "OpenAI",
    openaiModel: "gpt-4o-mini",
    azureApiVersion: "2024-08-01-preview",
    ollamaEndpoint: "http://localhost:11434",
    ollamaModel: "qwen2.5-coder:latest",
    customApiHeader: "Authorization",
    maxIterations: 4,
    maxFileReadLines: 500,
    failOnIssues: false,
    instructions: "Review carefully",
    fileIgnorePatterns: [],
    reviewMode: "incremental",
    cleanCommentsMode: "outdated",
    reasoningEffort: "default",
    apiMode: "chat_completions",
    reviewStrategy: "single",
    enableVerificationPass: false,
    minCommentConfidence: 0.7,
    diffContextLines: 8,
    maxContextTokens: 100000,
    targetBranch: "origin/main",
    adoApiVersion: "7.1",
    postPrStatus: true,
    supportSelfSignedCert: false,
    timeoutMs: 60000,
    debugLog: false,
    dryRun: true,
    ...overrides,
  };
}

test("shouldUseMultiPerspective - triggers automatically at >= 6 pending files or >= 400 changed lines", () => {
  const smallFiles: ChangedFile[] = [
    { path: "a.ts", status: "modified", additions: 10, deletions: 5, binary: false },
  ];
  const store1 = new CommentStore();
  const tracker1 = new ReviewProgressTracker(smallFiles, store1);
  assert.strictEqual(
    shouldUseMultiPerspective(makeConfig({ reviewStrategy: "auto" }), tracker1, smallFiles),
    false
  );

  const manyFiles: ChangedFile[] = Array.from({ length: 6 }, (_, i) => ({
    path: `file${i}.ts`,
    status: "modified",
    additions: 2,
    deletions: 1,
    binary: false,
  }));
  const tracker2 = new ReviewProgressTracker(manyFiles, new CommentStore());
  assert.strictEqual(
    shouldUseMultiPerspective(makeConfig({ reviewStrategy: "auto" }), tracker2, manyFiles),
    true
  );

  const largeFile: ChangedFile[] = [
    { path: "big.ts", status: "modified", additions: 350, deletions: 60, binary: false },
  ];
  const tracker3 = new ReviewProgressTracker(largeFile, new CommentStore());
  assert.strictEqual(
    shouldUseMultiPerspective(makeConfig({ reviewStrategy: "auto" }), tracker3, largeFile),
    true
  );
});

test("runAgentLoop - executes mixed read-only/write tools, supports self-correction, and injects wrap-up prompt", async () => {
  const files: ChangedFile[] = [
    { path: "package.json", status: "modified", additions: 2, deletions: 1, binary: false },
  ];
  const store = new CommentStore();
  const tracker = new ReviewProgressTracker(files, store);

  let turnCount = 0;
  const seenPrompts: any[] = [];

  const fakeClient = {
    chat: {
      completions: {
        create: async (payload: any) => {
          turnCount++;
          seenPrompts.push(payload.messages.map((m: any) => ({ role: m.role, content: m.content })));

          if (turnCount === 1) {
            // Mix read-only tools + write tool in same turn
            return {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "t1",
                        type: "function",
                        function: { name: "read_file", arguments: '{"filePath":"package.json","startLine":1,"endLine":5}' },
                      },
                      {
                        id: "t2",
                        type: "function",
                        function: { name: "get_file_metadata", arguments: '{"filePath":"package.json"}' },
                      },
                      {
                        id: "t3",
                        type: "function",
                        function: {
                          name: "add_line_comment",
                          arguments: JSON.stringify({
                            filePath: "package.json",
                            lineNumber: 2,
                            content: "Initial speculative comment",
                            severity: "warning",
                            confidence: 0.8,
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            };
          }

          if (turnCount === 2) {
            return {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "t4",
                        type: "function",
                        function: { name: "list_staged_comments", arguments: "{}" },
                      },
                    ],
                  },
                },
              ],
            };
          }

          if (turnCount === 3) {
            // Remove the speculative comment, mark reviewed (turn 3 is maxIterations-1 so wrap-up nudge fires)
            const stagedId = store.getAllComments()[0].id;
            return {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "t5",
                        type: "function",
                        function: { name: "remove_comment", arguments: JSON.stringify({ id: stagedId, reason: "False positive" }) },
                      },
                      {
                        id: "t6",
                        type: "function",
                        function: { name: "mark_file_reviewed", arguments: '{"filePath":"package.json","notes":"Verified clean"}' },
                      },
                    ],
                  },
                },
              ],
            };
          }

          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "t7",
                      type: "function",
                      function: {
                        name: "finish_review",
                        arguments: JSON.stringify({
                          summary: "Clean change after verification.",
                          verdict: "approve",
                          hasCriticalIssues: false,
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    },
  } as any;

  await runAgentLoop(
    { client: fakeClient, model: "gpt-4o-mini" },
    makeConfig({ maxIterations: 4 }),
    files,
    store,
    tracker,
    {}
  );

  assert.strictEqual(turnCount, 4);
  assert.strictEqual(store.isFinished(), true);
  assert.strictEqual(store.getAllComments().length, 0);
  assert.strictEqual(store.getSummary(), "Clean change after verification.");
  assert.strictEqual(tracker.isAllReviewed(), true);

  // Confirm turn 4 received the wrap-up reminder from turn 3
  const turn4Messages = seenPrompts[3];
  assert.ok(
    turn4Messages.some(
      (m: any) =>
        m.role === "user" &&
        typeof m.content === "string" &&
        m.content.includes("1 turn remaining")
    )
  );
});

test("runReviewOrchestrator - runs multi-perspective specialists and synthesizes via judge", async () => {
  const files: ChangedFile[] = [
    { path: "package.json", status: "modified", additions: 5, deletions: 1, binary: false },
  ];
  const store = new CommentStore();
  const tracker = new ReviewProgressTracker(files, store);

  const fakeClient = {
    chat: {
      completions: {
        create: async (payload: any) => {
          const sys = String(payload.messages[0]?.content || "");
          if (sys.includes("Verification Judge")) {
            const userMsg = String(payload.messages[1]?.content || "");
            const idMatches = Array.from(userMsg.matchAll(/Comment ID: `([^`]+)`/g)).map(
              (m) => m[1]
            );
            return {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "judge_fin",
                        type: "function",
                        function: {
                          name: "finalize_verified_review",
                          arguments: JSON.stringify({
                            decisions: idMatches.map((id) => ({
                              id,
                              action: "keep",
                              confidence: 0.9,
                            })),
                            updatedSummary: "Unified summary from both specialists.",
                            updatedVerdict: "needs_work",
                            hasCriticalIssues: false,
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            };
          }

          if (sys.includes("LOGIC, CORRECTNESS")) {
            return {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "s1_c",
                        type: "function",
                        function: {
                          name: "add_line_comment",
                          arguments: JSON.stringify({
                            filePath: "package.json",
                            lineNumber: 2,
                            content: "Correctness finding",
                            severity: "warning",
                            confidence: 0.85,
                          }),
                        },
                      },
                      {
                        id: "s1_f",
                        type: "function",
                        function: {
                          name: "finish_review",
                          arguments: JSON.stringify({
                            summary: "Found 1 logic issue.",
                            verdict: "needs_work",
                            hasCriticalIssues: false,
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            };
          }

          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "s2_f",
                      type: "function",
                      function: {
                        name: "finish_review",
                        arguments: JSON.stringify({
                          summary: "No security issues.",
                          verdict: "approve",
                          hasCriticalIssues: false,
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    },
  } as any;

  await runReviewOrchestrator(
    { client: fakeClient, model: "gpt-4o-mini" },
    makeConfig({ reviewStrategy: "multi_perspective", enableVerificationPass: true }),
    files,
    store,
    tracker,
    {}
  );

  assert.strictEqual(store.isFinished(), true);
  assert.strictEqual(tracker.isAllReviewed(), true);
  assert.strictEqual(store.getAllComments().length, 1);
  assert.strictEqual(store.getAllComments()[0].content, "Correctness finding");
  assert.strictEqual(store.getSummary(), "Unified summary from both specialists.");
  assert.strictEqual(store.hasCriticalIssues(), false);
});
