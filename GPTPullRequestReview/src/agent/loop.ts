import "../polyfill";
import OpenAI from "openai";
import { AIClientSession } from "../provider";
import { TaskConfig } from "../config";
import { CommentStore } from "../harness/comments";
import { ReviewProgressTracker } from "../harness/tracker";
import { ChangedFile, ReviewContext } from "../harness/types";
import {
  AGENT_TOOLS,
  READ_ONLY_TOOL_NAMES,
  SPECIALIST_TOOLS,
  ToolExecutionContext,
  executeToolCall,
} from "./tools";
import {
  SpecialistLens,
  buildSystemPrompt,
  buildInitialUserMessage,
} from "./prompt";
import { LlmConversation, LlmToolCall } from "./llm";
import { runVerificationJudge } from "./judge";
import log from "../log";

export interface AgentLoopOptions {
  specialistLens?: SpecialistLens;
  maxIterations?: number;
  tools?: OpenAI.Chat.Completions.ChatCompletionTool[];
  allowPartialFinish?: boolean;
}

type LegacyIncrementalContext = {
  previousCommit: string;
  untouchedCount: number;
};

function normalizeReviewContext(
  ctx?: ReviewContext | LegacyIncrementalContext
): ReviewContext {
  if (!ctx) return {};
  if ("previousCommit" in ctx && "untouchedCount" in ctx) {
    return { incremental: ctx };
  }
  return ctx;
}

/**
 * Executes tool calls while running contiguous batches of read-only tools concurrently
 * and preserving sequential ordering for stateful/write tools.
 */
async function executeToolCallsBatched(
  toolCalls: LlmToolCall[],
  toolContext: ToolExecutionContext
): Promise<{ id: string; name: string; content: string }[]> {
  const results: { id: string; name: string; content: string }[] = [];
  let idx = 0;

  while (idx < toolCalls.length) {
    const call = toolCalls[idx];
    if (READ_ONLY_TOOL_NAMES.has(call.name)) {
      const batch: LlmToolCall[] = [];
      while (idx < toolCalls.length && READ_ONLY_TOOL_NAMES.has(toolCalls[idx].name)) {
        batch.push(toolCalls[idx]);
        idx++;
      }

      if (batch.length > 1) {
        log.info(`Executing ${batch.length} read-only tool calls concurrently...`);
        const batchResults = await Promise.all(
          batch.map(async (c) => ({
            id: c.id,
            name: c.name,
            content: await executeToolCall(c.name, c.arguments, toolContext),
          }))
        );
        results.push(...batchResults);
      } else {
        const single = batch[0];
        log.info(`Executing tool: ${single.name}`);
        results.push({
          id: single.id,
          name: single.name,
          content: await executeToolCall(single.name, single.arguments, toolContext),
        });
      }
    } else {
      log.info(`Executing tool: ${call.name}`);
      const content = await executeToolCall(call.name, call.arguments, toolContext);
      results.push({ id: call.id, name: call.name, content });
      idx++;
    }
  }

  return results;
}

export async function runAgentLoop(
  session: AIClientSession,
  config: TaskConfig,
  changedFiles: ChangedFile[],
  commentStore: CommentStore,
  tracker: ReviewProgressTracker,
  contextOrIncremental?: ReviewContext | LegacyIncrementalContext,
  options: AgentLoopOptions = {}
): Promise<void> {
  const reviewContext = normalizeReviewContext(contextOrIncremental);
  const maxIterations = options.maxIterations ?? config.maxIterations;
  const tools = options.tools ?? AGENT_TOOLS;
  const label = options.specialistLens ? `Specialist[${options.specialistLens}]` : "AI Review Agent";

  const conversation = new LlmConversation({
    session,
    config,
    systemPrompt: buildSystemPrompt(config, options.specialistLens),
    initialUserMessage: buildInitialUserMessage(config, changedFiles, reviewContext),
    tools,
  });

  log.info(
    `Starting ${label} loop (Provider: ${config.provider}, Model: ${session.model}, API: ${conversation.getApiMode()}, Max Iterations: ${maxIterations})...`
  );

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    log.info(`${label} Turn ${iteration} of ${maxIterations}...`);

    let turnResult;
    try {
      turnResult = await conversation.step();
    } catch (err: any) {
      const details = err.error ? ` - Details: ${JSON.stringify(err.error)}` : "";
      log.error(`API Error during ${label} turn ${iteration}: ${err.message}${details}`);
      throw err;
    }

    if (turnResult.truncated) {
      log.warn(
        `${label} Turn ${iteration}: Model response hit maximum token limit (finish_reason='${turnResult.finishReason}'). Content may be truncated.`
      );
    }

    if (turnResult.text) {
      log.info(`${label} Output:\n${turnResult.text}`);
    }

    if (turnResult.toolCalls.length > 0) {
      const toolContext: ToolExecutionContext = {
        targetBranch: config.targetBranch,
        commentStore,
        tracker,
        maxFileReadLines: config.maxFileReadLines,
        previousCommit: reviewContext.incremental?.previousCommit,
        diffContextLines: config.diffContextLines,
        allowPartialFinish: options.allowPartialFinish,
      };

      const toolResults = await executeToolCallsBatched(turnResult.toolCalls, toolContext);
      conversation.addToolResults(toolResults);
    }

    if (commentStore.isFinished()) {
      log.info(`${label} signaled completion on turn ${iteration}.`);
      return;
    }

    // Graceful wrap-up reminder before hitting the hard iteration limit
    if (
      maxIterations >= 3 &&
      iteration === maxIterations - 1 &&
      !commentStore.isFinished()
    ) {
      log.info(`${label} approaching iteration limit; requesting finalization on next turn.`);
      conversation.addUserMessage(
        `You have 1 turn remaining before the iteration limit. Do not start new file explorations. Review any remaining staged comments if needed and call \`finish_review\` immediately.`
      );
      continue;
    }

    if (turnResult.toolCalls.length === 0) {
      if (turnResult.truncated) {
        conversation.addUserMessage(
          "Your previous output was truncated before finishing tool calls. Please continue and call `finish_review` when ready."
        );
        continue;
      }

      if (options.allowPartialFinish || tracker.isAllReviewed()) {
        log.info(`${label} provided final response. Concluding.`);
        if (!commentStore.getSummary() && turnResult.text) {
          commentStore.setSummary(turnResult.text);
        }
        commentStore.markFinished();
        return;
      } else {
        const pendingCount = tracker.getPendingFiles().length;
        log.info(
          `${label} provided text without tools, but ${pendingCount} file(s) remain pending. Prompting to continue.`
        );
        conversation.addUserMessage(
          `There are still ${pendingCount} unreviewed file(s) remaining in this Pull Request. Please inspect them or call \`skip_file_review\` (or \`finish_review\` with \`force: true\`) before finishing.\n\n${tracker.getStatusReport()}`
        );
      }
    }
  }

  if (!commentStore.isFinished()) {
    const pending = tracker.getPendingFiles().length;
    log.warn(
      `${label} reached the maximum iteration limit (${maxIterations}) with ${pending} file(s) pending. Finalizing review.`
    );
    if (!commentStore.getSummary()) {
      commentStore.setSummary(
        `### Pull Request Review Summary\n\n*Review completed upon reaching the maximum allowed agent iterations (${maxIterations}). ${pending} file(s) were pending at timeout.*\n\n${tracker.getStatusReport()}`
      );
    }
    commentStore.markFinished();
  }
}

export function shouldUseMultiPerspective(
  config: TaskConfig,
  tracker: ReviewProgressTracker,
  changedFiles: ChangedFile[]
): boolean {
  if (config.reviewStrategy === "multi_perspective") {
    return true;
  }
  if (config.reviewStrategy === "single") {
    return false;
  }

  // Auto threshold: >= 6 pending files OR >= 400 total changed lines across pending files
  const pendingPaths = new Set(
    tracker.getPendingFiles().map((f) => f.path.toLowerCase())
  );
  if (pendingPaths.size >= 6) {
    return true;
  }

  let totalChangedLines = 0;
  for (const file of changedFiles) {
    const clean = file.path.replace(/^[\\/]+/, "").toLowerCase();
    if (pendingPaths.has(clean)) {
      totalChangedLines += (file.additions || 0) + (file.deletions || 0);
    }
  }
  return totalChangedLines >= 400;
}

/**
 * Orchestrates either single-agent or parallel multi-perspective specialist review,
 * followed by the Verification Judge pass.
 */
export async function runReviewOrchestrator(
  session: AIClientSession,
  config: TaskConfig,
  changedFiles: ChangedFile[],
  commentStore: CommentStore,
  tracker: ReviewProgressTracker,
  reviewContext: ReviewContext
): Promise<void> {
  const useMulti = shouldUseMultiPerspective(config, tracker, changedFiles);

  if (!useMulti) {
    await runAgentLoop(session, config, changedFiles, commentStore, tracker, reviewContext);
    await runVerificationJudge(session, config, commentStore, reviewContext);
    return;
  }

  const lenses: SpecialistLens[] = ["correctness", "security_robustness"];
  const specialistMaxIterations = Math.max(10, Math.floor(config.maxIterations * 0.65));
  log.info(
    `Multi-perspective review active: launching ${lenses.length} specialist reviewers in parallel (${specialistMaxIterations} max turns each)...`
  );

  const pendingSet = new Set(
    tracker.getPendingFiles().map((p) => p.path.toLowerCase())
  );
  const filesForSpecialists = changedFiles.filter((f) =>
    pendingSet.has(f.path.replace(/^[\\/]+/, "").toLowerCase())
  );
  const activeFiles = filesForSpecialists.length > 0 ? filesForSpecialists : changedFiles;

  const specialistResults = await Promise.all(
    lenses.map(async (lens) => {
      const subStore = new CommentStore();
      const subTracker = new ReviewProgressTracker(
        activeFiles,
        subStore,
        config.fileIgnorePatterns
      );
      await runAgentLoop(session, config, activeFiles, subStore, subTracker, reviewContext, {
        specialistLens: lens,
        maxIterations: specialistMaxIterations,
        tools: SPECIALIST_TOOLS,
        allowPartialFinish: true,
      });
      return { lens, store: subStore };
    })
  );

  const specialistSummaries: string[] = [];
  for (const { lens, store } of specialistResults) {
    const summary = store.getSummary();
    if (summary) {
      specialistSummaries.push(`[${lens}] ${summary}`);
    }
    for (const c of store.getAllComments()) {
      if (c.type === "line" && c.filePath && c.lineNumber) {
        commentStore.addLineComment(
          c.filePath,
          c.lineNumber,
          c.content,
          c.side ?? "right",
          c.severity,
          c.endLineNumber,
          c.confidence
        );
      } else if (c.type === "file" && c.filePath) {
        commentStore.addFileComment(c.filePath, c.content, c.severity, c.confidence);
      } else if (c.type === "pr") {
        commentStore.addPrComment(c.content, c.severity, c.confidence);
      }
    }
  }

  // Mark remaining pending files as reviewed after specialist passes
  for (const pending of tracker.getPendingFiles()) {
    tracker.markReviewed(pending.path, "Evaluated by multi-perspective specialists");
  }

  const anyReject = specialistResults.some((r) => r.store.getVerdict() === "reject");
  const anyNeedsWork = specialistResults.some((r) => r.store.getVerdict() === "needs_work");
  const provisionalVerdict = anyReject ? "reject" : anyNeedsWork ? "needs_work" : "approve";
  const combinedSummary =
    specialistSummaries.length > 0
      ? specialistSummaries.join("\n\n")
      : "### Pull Request Review Summary\n\nNo defects identified across multi-perspective review.";

  commentStore.markFinished(
    combinedSummary,
    provisionalVerdict,
    anyReject || commentStore.getAllComments().some((c) => c.severity === "critical")
  );

  await runVerificationJudge(
    session,
    config,
    commentStore,
    reviewContext,
    specialistSummaries
  );
}
