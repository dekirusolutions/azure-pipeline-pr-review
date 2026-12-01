import OpenAI from "openai";
import { AIClientSession } from "../provider";
import { TaskConfig } from "../config";
import { CommentStore, ReviewVerdict } from "../harness/comments";
import { CommentSeverity, ReviewContext, StagedComment } from "../harness/types";
import { readFileLines } from "../harness/fs";
import { getFileAtCommit } from "../harness/git";
import { LlmConversation } from "./llm";
import { JUDGE_READ_ONLY_TOOLS, executeToolCall } from "./tools";
import { ReviewProgressTracker } from "../harness/tracker";
import log from "../log";

interface JudgeDecision {
  id: string;
  action: "keep" | "drop";
  reason?: string;
  updatedContent?: string;
  updatedSeverity?: CommentSeverity;
  updatedLineNumber?: number;
  updatedEndLineNumber?: number;
  confidence?: number;
}

interface FinalizeVerifiedArgs {
  decisions?: JudgeDecision[];
  updatedSummary?: string;
  updatedVerdict?: ReviewVerdict;
  hasCriticalIssues?: boolean;
}

const FINALIZE_VERIFIED_REVIEW_TOOL: OpenAI.Chat.Completions.ChatCompletionTool = {
  type: "function",
  function: {
    name: "finalize_verified_review",
    description:
      "Submit your verification verdict for all staged review comments, dropping false positives/nitpicks/duplicates and optionally refining kept comments and the executive summary.",
    parameters: {
      type: "object",
      properties: {
        decisions: {
          type: "array",
          description: "One decision per staged comment ID.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Staged comment ID." },
              action: {
                type: "string",
                enum: ["keep", "drop"],
                description: "'keep' if verified and actionable; 'drop' if false positive, duplicate, nitpick, or speculative.",
              },
              reason: {
                type: "string",
                description: "Concise reason for keeping or dropping.",
              },
              updatedContent: {
                type: "string",
                description: "Optional tightened/corrected comment body.",
              },
              updatedSeverity: {
                type: "string",
                enum: ["critical", "warning", "suggestion", "info"],
                description: "Optional corrected severity.",
              },
              updatedLineNumber: {
                type: "integer",
                description: "Optional corrected 1-indexed start line number.",
              },
              updatedEndLineNumber: {
                type: "integer",
                description: "Optional corrected 1-indexed end line number.",
              },
              confidence: {
                type: "number",
                description: "Verified confidence score (0.0 to 1.0).",
              },
            },
            required: ["id", "action"],
          },
        },
        updatedSummary: {
          type: "string",
          description: "Updated executive review summary reflecting only verified findings.",
        },
        updatedVerdict: {
          type: "string",
          enum: ["approve", "needs_work", "reject"],
          description: "Updated overall PR verdict after filtering.",
        },
        hasCriticalIssues: {
          type: "boolean",
          description: "True ONLY if at least one verified critical defect remains.",
        },
      },
      required: ["decisions"],
    },
  },
};

function buildJudgeSystemPrompt(): string {
  return `You are a Principal Engineer acting as an adversarial Verification Judge for AI-generated Pull Request comments.
Your mission is to eliminate false positives, duplicates, speculative guesses, and nitpicks so ONLY accurate, high-signal feedback reaches the developer.

For EVERY staged comment, verify:
1. **Introduced by PR**: Is the defect actually introduced or worsened by this PR (not pre-existing untouched code)?
2. **Concrete Evidence**: Is there a real failing input/execution path (NOT "ensure X is validated" or "consider checking null" without proof)? Use \`read_file\` or \`search_in_files\` to verify callers/guards if uncertain.
3. **Accurate Coordinates**: Does the cited \`lineNumber\` (and \`endLineNumber\`) match the exact code shown in the source snippet? Fix wrong line numbers using \`updatedLineNumber\`/\`updatedEndLineNumber\`.
4. **No Duplicates / No Nitpicks**: Merge/drop overlapping comments on the same root cause. Drop formatting/style nitpicks and diff restatements.
5. **Severity Calibration**: Reserve \`critical\` strictly for crashes, security vulnerabilities, data loss, or definite production bugs. Downgrade speculative or minor issues or drop them.
6. **Confidence**: Assign an honest \`confidence\` (0.0–1.0). Anything below threshold will be filtered out.

When done verifying, call \`finalize_verified_review\` with a decision for every staged comment ID and an \`updatedSummary\`/\`updatedVerdict\`/\`hasCriticalIssues\` that matches ONLY the kept comments.`;
}

async function buildCommentDossier(
  comments: StagedComment[],
  config: TaskConfig
): Promise<string> {
  const blocks: string[] = [];

  for (const c of comments) {
    const header = [
      `### Comment ID: \`${c.id}\``,
      `- **Type**: ${c.type}`,
      `- **Severity**: ${c.severity || "unspecified"}`,
      `- **Confidence**: ${c.confidence !== undefined ? c.confidence.toFixed(2) : "unset"}`,
      c.filePath ? `- **File**: ${c.filePath}` : "",
      c.lineNumber
        ? `- **Lines**: ${c.lineNumber}${c.endLineNumber ? `-${c.endLineNumber}` : ""} (side: ${c.side || "right"})`
        : "",
      `- **Body**:\n${c.content}`,
    ]
      .filter(Boolean)
      .join("\n");

    let snippetBlock = "";
    if (c.filePath && c.lineNumber) {
      const start = Math.max(1, c.lineNumber - 12);
      const end = (c.endLineNumber ?? c.lineNumber) + 12;
      try {
        if (c.side === "left") {
          const baseContent = await getFileAtCommit(c.filePath, config.targetBranch);
          if (!baseContent.startsWith("Error ")) {
            const lines = baseContent.split(/\r?\n/);
            const slice = lines
              .slice(start - 1, Math.min(end, lines.length))
              .map((l, idx) => `${String(start + idx).padStart(4, " ")} | ${l}`)
              .join("\n");
            snippetBlock = `\n- **Base Branch Snippet (${config.targetBranch}, lines ${start}-${Math.min(end, lines.length)})**:\n\`\`\`\n${slice}\n\`\`\``;
          }
        } else {
          const excerpt = await readFileLines(c.filePath, start, end, 60);
          snippetBlock = `\n- **Current File Snippet**:\n\`\`\`\n${excerpt}\n\`\`\``;
        }
      } catch {
        // Ignore snippet lookup failures
      }
    }

    blocks.push(`${header}${snippetBlock}`);
  }

  return blocks.join("\n\n---\n\n");
}

function enforceMinConfidence(commentStore: CommentStore, minConfidence: number): void {
  const comments = commentStore.getAllComments();
  for (const c of comments) {
    if (c.confidence !== undefined && c.confidence < minConfidence) {
      commentStore.removeComment(
        c.id,
        `Confidence ${c.confidence.toFixed(2)} below minCommentConfidence (${minConfidence.toFixed(2)})`
      );
    }
  }
}

function applyJudgeDecisions(
  commentStore: CommentStore,
  args: FinalizeVerifiedArgs,
  minConfidence: number
): void {
  const decisions = Array.isArray(args.decisions) ? args.decisions : [];
  const decisionMap = new Map<string, JudgeDecision>();
  for (const d of decisions) {
    if (d && d.id) {
      decisionMap.set(d.id, d);
    }
  }

  for (const comment of commentStore.getAllComments()) {
    const decision = decisionMap.get(comment.id);
    if (!decision) {
      continue;
    }

    if (decision.action === "drop") {
      commentStore.removeComment(comment.id, decision.reason || "Filtered by verification judge");
      continue;
    }

    commentStore.updateComment(comment.id, {
      content: decision.updatedContent,
      severity: decision.updatedSeverity,
      lineNumber: decision.updatedLineNumber,
      endLineNumber: decision.updatedEndLineNumber,
      confidence: decision.confidence,
    });
  }

  enforceMinConfidence(commentStore, minConfidence);

  if (args.updatedSummary && args.updatedSummary.trim().length > 0) {
    commentStore.setSummary(args.updatedSummary);
  }
  if (args.updatedVerdict) {
    commentStore.setVerdict(args.updatedVerdict);
  }

  const remainingCritical = commentStore
    .getAllComments()
    .some((c) => c.severity === "critical");
  if (args.hasCriticalIssues !== undefined) {
    // Do not allow stale critical flag if all critical comments were dropped
    commentStore.setExplicitCriticalIssues(
      args.hasCriticalIssues && (remainingCritical || commentStore.getVerdict() === "reject")
    );
  } else if (!remainingCritical && commentStore.getVerdict() !== "reject") {
    commentStore.setExplicitCriticalIssues(false);
  }
}

export async function runVerificationJudge(
  session: AIClientSession,
  config: TaskConfig,
  commentStore: CommentStore,
  reviewContext: ReviewContext,
  specialistSummaries?: string[]
): Promise<void> {
  if (!config.enableVerificationPass) {
    enforceMinConfidence(commentStore, config.minCommentConfidence);
    return;
  }

  const staged = commentStore.getAllComments();
  if (staged.length === 0 && (!specialistSummaries || specialistSummaries.length === 0)) {
    log.info("Verification Judge skipped: no candidate comments staged.");
    return;
  }

  log.info(
    `Running Verification Judge over ${staged.length} candidate comment(s) (min confidence: ${config.minCommentConfidence})...`
  );

  try {
    const dossier =
      staged.length > 0
        ? await buildCommentDossier(staged, config)
        : "No line/file/PR comments were staged by reviewers.";

    const prTitleLine = reviewContext.prMetadata?.title
      ? `- **PR Title**: ${reviewContext.prMetadata.title}\n`
      : "";
    const prDescLine = reviewContext.prMetadata?.description
      ? `- **PR Description**: ${reviewContext.prMetadata.description.substring(0, 1000)}\n`
      : "";
    const specialistSection =
      specialistSummaries && specialistSummaries.length > 0
        ? `\n### Specialist Summaries to Synthesize\n${specialistSummaries
            .map((s, idx) => `#### Specialist ${idx + 1}\n${s}`)
            .join("\n\n")}\n`
        : "";
    const currentSummary = commentStore.getSummary()
      ? `\n### Draft Review Summary\n${commentStore.getSummary()}\n`
      : "";

    const initialMessage = `Verify the following Pull Request review findings:

- **Target Branch**: ${config.targetBranch}
- **Minimum Confidence Threshold**: ${config.minCommentConfidence}
${prTitleLine}${prDescLine}${specialistSection}${currentSummary}
### Staged Candidate Comments (${staged.length})
${dossier}

Use read-only tools if you need to check callers or surrounding code, then call \`finalize_verified_review\` with your decisions for all staged comments.`;

    const judgeTools: OpenAI.Chat.Completions.ChatCompletionTool[] = [
      ...JUDGE_READ_ONLY_TOOLS,
      FINALIZE_VERIFIED_REVIEW_TOOL,
    ];

    const conversation = new LlmConversation({
      session,
      config,
      systemPrompt: buildJudgeSystemPrompt(),
      initialUserMessage: initialMessage,
      tools: judgeTools,
    });

    const dummyTracker = new ReviewProgressTracker([], commentStore);
    const maxJudgeTurns = 6;

    for (let turn = 1; turn <= maxJudgeTurns; turn++) {
      const response = await conversation.step();

      if (response.toolCalls.length === 0) {
        if (turn < maxJudgeTurns) {
          conversation.addUserMessage(
            "Please call `finalize_verified_review` now with your decisions for the staged comments."
          );
          continue;
        }
        break;
      }

      const finalizeCall = response.toolCalls.find(
        (c) => c.name === "finalize_verified_review"
      );

      // Run any read-only inspection calls first in parallel
      const readCalls = response.toolCalls.filter(
        (c) => c.name !== "finalize_verified_review"
      );
      if (readCalls.length > 0) {
        const readResults = await Promise.all(
          readCalls.map(async (call) => ({
            id: call.id,
            name: call.name,
            content: await executeToolCall(call.name, call.arguments, {
              targetBranch: config.targetBranch,
              commentStore,
              tracker: dummyTracker,
              maxFileReadLines: config.maxFileReadLines,
              previousCommit: reviewContext.incremental?.previousCommit,
              diffContextLines: config.diffContextLines,
            }),
          }))
        );
        conversation.addToolResults(readResults);
      }

      if (finalizeCall) {
        let parsed: FinalizeVerifiedArgs = {};
        try {
          parsed = JSON.parse(finalizeCall.arguments || "{}");
        } catch (err: any) {
          log.warn(`Verification Judge returned invalid JSON arguments: ${err.message}`);
          enforceMinConfidence(commentStore, config.minCommentConfidence);
          return;
        }

        const beforeCount = commentStore.getAllComments().length;
        applyJudgeDecisions(commentStore, parsed, config.minCommentConfidence);
        const afterCount = commentStore.getAllComments().length;
        log.info(
          `Verification Judge complete: ${afterCount} of ${beforeCount} comment(s) retained.`
        );
        return;
      }

      if (turn === maxJudgeTurns - 1) {
        conversation.addUserMessage(
          "This is your final verification turn. Call `finalize_verified_review` immediately."
        );
      }
    }

    log.warn("Verification Judge reached turn limit without finalizing; keeping staged comments after confidence filter.");
    enforceMinConfidence(commentStore, config.minCommentConfidence);
  } catch (err: any) {
    log.warn(
      `Verification Judge failed (${err.message}); failing open with original staged comments after confidence filter.`
    );
    enforceMinConfidence(commentStore, config.minCommentConfidence);
  }
}
