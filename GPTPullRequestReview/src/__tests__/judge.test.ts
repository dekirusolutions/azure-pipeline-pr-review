import test from "node:test";
import assert from "node:assert";
import { TaskConfig } from "../config";
import { CommentStore } from "../harness/comments";
import { runVerificationJudge } from "../agent/judge";

function makeConfig(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return {
    provider: "OpenAI",
    openaiModel: "gpt-4o-mini",
    azureApiVersion: "2024-08-01-preview",
    ollamaEndpoint: "http://localhost:11434",
    ollamaModel: "qwen2.5-coder:latest",
    customApiHeader: "Authorization",
    maxIterations: 15,
    maxFileReadLines: 500,
    failOnIssues: false,
    instructions: "Review carefully",
    fileIgnorePatterns: [],
    reviewMode: "incremental",
    cleanCommentsMode: "outdated",
    reasoningEffort: "default",
    apiMode: "chat_completions",
    reviewStrategy: "single",
    enableVerificationPass: true,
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

test("runVerificationJudge - drops false positives/low-confidence comments and refines kept findings", async () => {
  const store = new CommentStore();
  store.addLineComment("package.json", 1, "Confirmed bug", "right", "critical", undefined, 0.9);
  store.addLineComment("package.json", 2, "Nitpick formatting", "right", "suggestion", undefined, 0.9);
  store.addFileComment("package.json", "Uncertain guess", "warning", 0.5);
  store.markFinished("Draft summary", "reject", true);

  const ids = store.getAllComments().map((c) => c.id);

  const fakeClient = {
    chat: {
      completions: {
        create: async () => ({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "j1",
                    type: "function",
                    function: {
                      name: "finalize_verified_review",
                      arguments: JSON.stringify({
                        decisions: [
                          {
                            id: ids[0],
                            action: "keep",
                            updatedContent: "Verified bug with exact impact",
                            updatedSeverity: "warning",
                            confidence: 0.85,
                          },
                          {
                            id: ids[1],
                            action: "drop",
                            reason: "Trivial nitpick",
                          },
                          {
                            id: ids[2],
                            action: "keep",
                            confidence: 0.55, // below minCommentConfidence 0.7 -> should be dropped deterministically
                          },
                        ],
                        updatedSummary: "Verified 1 non-critical warning.",
                        updatedVerdict: "needs_work",
                        hasCriticalIssues: false,
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      },
    },
  } as any;

  await runVerificationJudge(
    { client: fakeClient, model: "gpt-4o-mini" },
    makeConfig(),
    store,
    {}
  );

  const remaining = store.getAllComments();
  assert.strictEqual(remaining.length, 1);
  assert.strictEqual(remaining[0].id, ids[0]);
  assert.strictEqual(remaining[0].content, "Verified bug with exact impact");
  assert.strictEqual(remaining[0].severity, "warning");
  assert.strictEqual(store.getSummary(), "Verified 1 non-critical warning.");
  assert.strictEqual(store.getVerdict(), "needs_work");
  assert.strictEqual(store.hasCriticalIssues(), false);
});

test("runVerificationJudge - fails open on API error while still enforcing minCommentConfidence", async () => {
  const store = new CommentStore();
  store.addFileComment("package.json", "High confidence issue", "warning", 0.9);
  store.addFileComment("package.json", "Low confidence guess", "suggestion", 0.4);
  store.markFinished("Summary", "needs_work", false);

  const fakeClient = {
    chat: {
      completions: {
        create: async () => {
          throw new Error("Simulated outage");
        },
      },
    },
  } as any;

  await runVerificationJudge(
    { client: fakeClient, model: "gpt-4o-mini" },
    makeConfig({ minCommentConfidence: 0.7 }),
    store,
    {}
  );

  const remaining = store.getAllComments();
  assert.strictEqual(remaining.length, 1);
  assert.strictEqual(remaining[0].content, "High confidence issue");
});
