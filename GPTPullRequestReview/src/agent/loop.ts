import OpenAI from "openai";
import { AIClientSession } from "../provider";
import { TaskConfig } from "../config";
import { CommentStore } from "../harness/comments";
import { ChangedFile } from "../harness/types";
import { AGENT_TOOLS, executeToolCall } from "./tools";
import { buildSystemPrompt, buildInitialUserMessage } from "./prompt";
import log from "../log";

export async function runAgentLoop(
  session: AIClientSession,
  config: TaskConfig,
  changedFiles: ChangedFile[],
  commentStore: CommentStore
): Promise<void> {
  const { client, model } = session;

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    {
      role: "system",
      content: buildSystemPrompt(config),
    },
    {
      role: "user",
      content: buildInitialUserMessage(config, changedFiles),
    },
  ];

  log.info(
    `Starting AI Review Agent loop (Provider: ${config.provider}, Model: ${model}, Max Iterations: ${config.maxIterations})...`
  );

  for (let iteration = 1; iteration <= config.maxIterations; iteration++) {
    log.info(`Agent Turn ${iteration} of ${config.maxIterations}...`);

    let response: OpenAI.Chat.Completions.ChatCompletion;
    try {
      response = await client.chat.completions.create({
        model,
        messages,
        tools: AGENT_TOOLS,
        tool_choice: "auto",
      });
    } catch (err: any) {
      log.error(`API Error during agent turn ${iteration}: ${err.message}`);
      throw err;
    }

    const choice = response.choices[0];
    if (!choice || !choice.message) {
      log.warn(`No completion choice returned by model on turn ${iteration}.`);
      break;
    }

    const assistantMsg = choice.message;
    messages.push(assistantMsg);

    if (assistantMsg.content) {
      log.info(`Agent Output:\n${assistantMsg.content}`);
    }

    // Handle tool invocations
    if (assistantMsg.tool_calls && assistantMsg.tool_calls.length > 0) {
      for (const toolCall of assistantMsg.tool_calls) {
        if (toolCall.type === "function") {
          const toolName = toolCall.function.name;
          const toolArgs = toolCall.function.arguments;

          log.info(`Executing tool: ${toolName}`);
          const toolResult = await executeToolCall(toolName, toolArgs, {
            targetBranch: config.targetBranch,
            commentStore,
            maxFileReadLines: config.maxFileReadLines,
          });

          messages.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: toolResult,
          });
        }
      }
    }

    // Check if the agent called finish_review
    if (commentStore.isFinished()) {
      log.info(`Agent signaled completion on turn ${iteration}.`);
      return;
    }

    // If the model did not call any tools and provided text, treat as final completion
    if (!assistantMsg.tool_calls || assistantMsg.tool_calls.length === 0) {
      log.info(`Agent provided response with no further tool calls. Concluding review.`);
      if (!commentStore.getSummary() && assistantMsg.content) {
        commentStore.setSummary(assistantMsg.content);
      }
      commentStore.markFinished();
      return;
    }
  }

  // If we exit the loop because max_iterations was reached
  if (!commentStore.isFinished()) {
    log.warn(
      `Agent reached the maximum iteration limit (${config.maxIterations}) without explicit finish. Publishing all staged comments.`
    );
    if (!commentStore.getSummary()) {
      commentStore.setSummary(
        `### Pull Request Review Summary\n\n*Review completed upon reaching the maximum allowed agent iterations (${config.maxIterations}). Please inspect individual comments below for findings.*`
      );
    }
    commentStore.markFinished();
  }
}
