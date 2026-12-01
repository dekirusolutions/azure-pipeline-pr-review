import test from "node:test";
import assert from "node:assert";
import OpenAI from "openai";
import { TaskConfig } from "../config";
import {
  isReasoningModel,
  resolveReasoningEffort,
  resolveApiMode,
  compactMessagesIfOverBudget,
  withRetry,
  LlmConversation,
} from "../agent/llm";

function makeConfig(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return {
    provider: "OpenAI",
    openaiModel: "gpt-6-luna",
    azureApiVersion: "2024-08-01-preview",
    ollamaEndpoint: "http://localhost:11434",
    ollamaModel: "qwen2.5-coder:latest",
    customApiHeader: "Authorization",
    maxIterations: 30,
    maxFileReadLines: 500,
    failOnIssues: false,
    instructions: "Review carefully",
    fileIgnorePatterns: [],
    reviewMode: "incremental",
    cleanCommentsMode: "outdated",
    reasoningEffort: "auto",
    apiMode: "auto",
    reviewStrategy: "auto",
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

test("isReasoningModel & resolveReasoningEffort & resolveApiMode", () => {
  assert.strictEqual(isReasoningModel("gpt-6-luna"), true);
  assert.strictEqual(isReasoningModel("gpt-5.4"), true);
  assert.strictEqual(isReasoningModel("o3-mini"), true);
  assert.strictEqual(isReasoningModel("gpt-4o-mini"), false);

  const lunaCfg = makeConfig({ provider: "OpenAI", reasoningEffort: "auto", apiMode: "auto" });
  assert.strictEqual(resolveReasoningEffort(lunaCfg, "gpt-6-luna"), "high");
  assert.strictEqual(resolveApiMode(lunaCfg, "gpt-6-luna"), "responses");

  const proxyCfg = makeConfig({
    provider: "OpenAI",
    openaiBaseUrl: "https://proxy.internal/v1",
    apiMode: "auto",
  });
  assert.strictEqual(resolveApiMode(proxyCfg, "gpt-6-luna"), "chat_completions");

  const defaultEffortCfg = makeConfig({ reasoningEffort: "default" });
  assert.strictEqual(resolveReasoningEffort(defaultEffortCfg, "gpt-6-luna"), undefined);

  const ollamaCfg = makeConfig({ provider: "Ollama", reasoningEffort: "auto" });
  assert.strictEqual(resolveReasoningEffort(ollamaCfg, "deepseek-r1"), undefined);
});

test("compactMessagesIfOverBudget - preserves messages under budget and compacts oldest read-only outputs over budget", () => {
  const bigDiff = "x".repeat(2000);
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "usr" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "c1", type: "function", function: { name: "get_diff", arguments: '{"filePath":"a.ts"}' } },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: bigDiff },
    { role: "assistant", content: "ok" },
    { role: "user", content: "next1" },
    { role: "assistant", content: "ok2" },
    { role: "user", content: "next2" },
    { role: "assistant", content: "ok3" },
    { role: "user", content: "next3" },
    { role: "assistant", content: "ok4" },
  ];

  // Under budget: zero mutations (prompt cache preserved)
  assert.strictEqual(compactMessagesIfOverBudget(messages, 50000), 0);
  assert.strictEqual((messages[3] as any).content, bigDiff);

  // Over budget: compacts oldest read-only tool message outside last 6 messages
  const pruned = compactMessagesIfOverBudget(messages, 200);
  assert.strictEqual(pruned, 1);
  assert.ok(String((messages[3] as any).content).includes("Context compacted: get_diff (a.ts)"));
});

test("withRetry - retries transient 429 errors and does not retry 400 errors", async () => {
  let attempts = 0;
  const result = await withRetry(
    async () => {
      attempts++;
      if (attempts < 2) {
        const err: any = new Error("rate limit");
        err.status = 429;
        throw err;
      }
      return "ok";
    },
    3,
    5
  );
  assert.strictEqual(result, "ok");
  assert.strictEqual(attempts, 2);

  let badAttempts = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          badAttempts++;
          const err: any = new Error("bad request");
          err.status = 400;
          throw err;
        },
        3,
        5
      ),
    /bad request/
  );
  assert.strictEqual(badAttempts, 1);
});

test("LlmConversation - strips unsupported reasoning_effort on Chat Completions 400 and retries", async () => {
  const seenPayloads: any[] = [];
  const fakeClient = {
    chat: {
      completions: {
        create: async (payload: any) => {
          seenPayloads.push({ ...payload });
          if (payload.reasoning_effort) {
            const err: any = new Error("Unsupported parameter: 'reasoning_effort' is not supported");
            err.status = 400;
            throw err;
          }
          return {
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "Done" },
              },
            ],
          };
        },
      },
    },
  } as any;

  const conv = new LlmConversation({
    session: { client: fakeClient, model: "gpt-6-luna" },
    config: makeConfig({ apiMode: "chat_completions", reasoningEffort: "high" }),
    systemPrompt: "sys",
    initialUserMessage: "review",
    tools: [],
  });

  const turn = await conv.step();
  assert.strictEqual(turn.text, "Done");
  assert.strictEqual(seenPayloads.length, 2);
  assert.strictEqual(seenPayloads[0].reasoning_effort, "high");
  assert.strictEqual(seenPayloads[1].reasoning_effort, undefined);
});

test("LlmConversation - uses Responses API with previous_response_id and falls back on 404", async () => {
  const responsePayloads: any[] = [];
  const fakeClient = {
    responses: {
      create: async (payload: any) => {
        responsePayloads.push({ ...payload });
        if (!payload.previous_response_id) {
          return {
            id: "resp_1",
            status: "completed",
            output_text: "",
            output: [
              {
                type: "function_call",
                call_id: "call_1",
                name: "read_file",
                arguments: '{"filePath":"a.ts"}',
              },
            ],
          };
        }
        return {
          id: "resp_2",
          status: "completed",
          output_text: "Verified",
          output: [],
        };
      },
    },
    chat: {
      completions: {
        create: async () => ({
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Chat fallback" } }],
        }),
      },
    },
  } as any;

  const conv = new LlmConversation({
    session: { client: fakeClient, model: "gpt-6-luna" },
    config: makeConfig({ apiMode: "auto", reasoningEffort: "high" }),
    systemPrompt: "sys",
    initialUserMessage: "review",
    tools: [],
  });

  assert.strictEqual(conv.getApiMode(), "responses");
  const t1 = await conv.step();
  assert.strictEqual(t1.toolCalls.length, 1);
  assert.strictEqual(t1.toolCalls[0].name, "read_file");
  assert.deepStrictEqual(responsePayloads[0].reasoning, { effort: "high" });

  conv.addToolResults([{ id: "call_1", name: "read_file", content: "1 | const x = 1;" }]);
  const t2 = await conv.step();
  assert.strictEqual(t2.text, "Verified");
  assert.strictEqual(responsePayloads[1].previous_response_id, "resp_1");

  // Fallback test when responses returns 404 on turn 1
  const fallbackClient = {
    responses: {
      create: async () => {
        const err: any = new Error("Not found");
        err.status = 404;
        throw err;
      },
    },
    chat: fakeClient.chat,
  } as any;

  const convFallback = new LlmConversation({
    session: { client: fallbackClient, model: "gpt-6-luna" },
    config: makeConfig({ apiMode: "auto" }),
    systemPrompt: "sys",
    initialUserMessage: "review",
    tools: [],
  });

  const fbTurn = await convFallback.step();
  assert.strictEqual(fbTurn.text, "Chat fallback");
  assert.strictEqual(convFallback.getApiMode(), "chat_completions");
});
