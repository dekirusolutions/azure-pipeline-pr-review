import "../polyfill";
import OpenAI from "openai";
import { AIClientSession } from "../provider";
import { TaskConfig } from "../config";
import { CommentStore } from "../harness/comments";
import { ReviewProgressTracker } from "../harness/tracker";
import { ChangedFile } from "../harness/types";
import { AGENT_TOOLS, executeToolCall } from "./tools";
import { buildSystemPrompt, buildInitialUserMessage } from "./prompt";
import log from "../log";

/**
 * Compacts older bulky diff or file-reading tool messages for files that have now been marked as reviewed.
 * Preserves message structure and tool_call_id to maintain OpenAI API schema requirements while drastically
 * shrinking context token usage.
 */
function compactToolHistory(
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  filePath: string,
  notes?: string
): number {
  let prunedCount = 0;
  const cleanTarget = filePath.replace(/^[\\/]+/, "").toLowerCase();

  // Find all tool call IDs associated with this file path
  const targetToolCallIds = new Set<string>();

  for (const msg of messages) {
    if (msg.role === "assistant" && msg.tool_calls) {
      for (const call of msg.tool_calls) {
        if (call.type === "function" && (call.function.name === "get_diff" || call.function.name === "read_file")) {
          try {
            const args = JSON.parse(call.function.arguments || "{}");
            const argPath = (args.filePath || "").replace(/^[\\/]+/, "").toLowerCase();
            if (argPath === cleanTarget) {
              targetToolCallIds.add(call.id);
            }
          } catch {
            // Ignore parse errors
          }
        }
      }
    }
  }

  // Replace tool outputs with compact receipt
  for (const msg of messages) {
    if (msg.role === "tool" && targetToolCallIds.has(msg.tool_call_id)) {
      if (typeof msg.content === "string" && msg.content.length > 250) {
        const originalLength = msg.content.length;
        msg.content = `[Context compacted: '${filePath}' has been evaluated. Notes: "${notes || "verified"}". (${originalLength} chars pruned)]`;
        prunedCount++;
      }
    }
  }

  return prunedCount;
}

export async function runAgentLoop(
  session: AIClientSession,
  config: TaskConfig,
  changedFiles: ChangedFile[],
  commentStore: CommentStore,
  tracker: ReviewProgressTracker,
  incrementalContext?: {
    previousCommit: string;
    untouchedCount: number;
  }
): Promise<void> {
  const { client, model } = session;

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    {
      role: "system",
      content: buildSystemPrompt(config),
    },
    {
      role: "user",
      content: buildInitialUserMessage(config, changedFiles, incrementalContext),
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
      const details = err.error ? ` - Details: ${JSON.stringify(err.error)}` : "";
      log.error(`API Error during agent turn ${iteration}: ${err.message}${details}`);
      throw err;
    }

    const choice = response.choices[0];
    if (!choice || !choice.message) {
      log.warn(`No completion choice returned by model on turn ${iteration}.`);
      break;
    }

    if (choice.finish_reason === "length") {
      log.warn(
        `Turn ${iteration}: Model response hit maximum token limit (finish_reason='length'). Content may be truncated.`
      );
    }

    const assistantMsg = choice.message;
    messages.push(assistantMsg);

    if (assistantMsg.content) {
      log.info(`Agent Output:\n${assistantMsg.content}`);
    }

    // Handle tool invocations
    if (assistantMsg.tool_calls && assistantMsg.tool_calls.length > 0) {
      const readOnlyTools = new Set([
        "search_in_files",
        "list_changed_files",
        "get_diff",
        "read_file",
        "get_file_metadata",
        "list_directory",
        "get_commit_log",
        "get_file_at_commit",
        "get_review_status",
      ]);

      const toolContext = {
        targetBranch: config.targetBranch,
        commentStore,
        tracker,
        maxFileReadLines: config.maxFileReadLines,
      };

      const toolResults: { id: string; name: string; args: string; result: string }[] = [];

      const canRunParallel =
        assistantMsg.tool_calls.length > 1 &&
        assistantMsg.tool_calls.every(
          (c) => c.type === "function" && readOnlyTools.has(c.function.name)
        );

      if (canRunParallel) {
        log.info(`Executing ${assistantMsg.tool_calls.length} read-only tool calls concurrently...`);
        const executed = await Promise.all(
          assistantMsg.tool_calls.map(async (call) => {
            if (call.type === "function") {
              const toolName = call.function.name;
              const toolArgs = call.function.arguments;
              const result = await executeToolCall(toolName, toolArgs, toolContext);
              return { id: call.id, name: toolName, args: toolArgs, result };
            }
            return { id: call.id, name: "unknown", args: "{}", result: "Unsupported tool call type." };
          })
        );
        toolResults.push(...executed);
      } else {

        for (const toolCall of assistantMsg.tool_calls) {
          if (toolCall.type === "function") {
            const toolName = toolCall.function.name;
            const toolArgs = toolCall.function.arguments;
            log.info(`Executing tool: ${toolName}`);
            const result = await executeToolCall(toolName, toolArgs, toolContext);
            toolResults.push({ id: toolCall.id, name: toolName, args: toolArgs, result });
          }
        }
      }

      for (const res of toolResults) {
        messages.push({
          role: "tool",
          tool_call_id: res.id,
          content: res.result,
        });

        // If a file was marked reviewed or skipped, compact past tool outputs for this file
        if (res.name === "mark_file_reviewed" || res.name === "skip_file_review") {
          try {
            const parsed = JSON.parse(res.args || "{}");
            if (parsed.filePath) {
              const pruned = compactToolHistory(
                messages,
                parsed.filePath,
                parsed.notes || parsed.reason
              );
              if (pruned > 0) {
                log.info(`Compacted ${pruned} bulky context message(s) for '${parsed.filePath}'.`);
              }
            }
          } catch {
            // Ignore parse errors
          }
        }
      }
    }


    // Check if the agent called finish_review
    if (commentStore.isFinished()) {
      log.info(`Agent signaled completion on turn ${iteration}.`);
      return;
    }

    // If the model did not call any tools and provided text, check if all files are reviewed
    if (!assistantMsg.tool_calls || assistantMsg.tool_calls.length === 0) {
      if (tracker.isAllReviewed()) {
        log.info(`Agent provided final response and all files are reviewed. Concluding.`);
        if (!commentStore.getSummary() && assistantMsg.content) {
          commentStore.setSummary(assistantMsg.content);
        }
        commentStore.markFinished();
        return;
      } else {
        const pendingCount = tracker.getPendingFiles().length;
        log.info(`Agent provided text without tools, but ${pendingCount} file(s) remain pending. Prompting to continue.`);
        messages.push({
          role: "user",
          content: `There are still ${pendingCount} unreviewed file(s) remaining in this Pull Request. Please inspect them or call skip_file_review before finishing.\n\n${tracker.getStatusReport()}`,
        });
      }
    }
  }

  // If loop exits because max_iterations was reached
  if (!commentStore.isFinished()) {
    const pending = tracker.getPendingFiles().length;
    log.warn(
      `Agent reached the maximum iteration limit (${config.maxIterations}) with ${pending} file(s) pending. Finalizing review.`
    );
    if (!commentStore.getSummary()) {
      commentStore.setSummary(
        `### Pull Request Review Summary\n\n*Review completed upon reaching the maximum allowed agent iterations (${config.maxIterations}). ${pending} file(s) were pending at timeout.*\n\n${tracker.getStatusReport()}`
      );
    }
    commentStore.markFinished();
  }
}
