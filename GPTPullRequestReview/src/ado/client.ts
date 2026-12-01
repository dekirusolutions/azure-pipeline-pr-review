import fetch from "node-fetch";
import https from "https";
import { TaskConfig } from "../config";
import {
  CommentSeverity,
  PreviousReviewState,
  PullRequestMetadata,
  ExistingPRThread,
  IterationContext,
} from "../harness/types";
import { CommentStore } from "../harness/comments";
import { getFileLineLength } from "../harness/fs";
import log from "../log";

export const AI_COMMENT_MARKER = "<!-- ai-pr-reviewer-comment -->";
export const AI_STATE_PREFIX = "<!-- ai-pr-reviewer-state:";

function formatFilePath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  return `/${normalized}`;
}

export function parseReviewState(content: string): PreviousReviewState | null {
  const idx = content.indexOf(AI_STATE_PREFIX);
  if (idx === -1) return null;
  const start = idx + AI_STATE_PREFIX.length;
  const end = content.indexOf("-->", start);
  if (end === -1) return null;
  const rawJson = content.substring(start, end).trim();
  try {
    return JSON.parse(rawJson) as PreviousReviewState;
  } catch {
    return null;
  }
}

export function serializeReviewState(state: PreviousReviewState): string {
  return `${AI_STATE_PREFIX} ${JSON.stringify(state)} -->`;
}

/**
 * Formats review comments using standard Markdown supported by Azure DevOps PR threads.
 */
export function formatCommentContent(content: string, severity?: CommentSeverity): string {
  let alertHeader = "";
  if (severity === "critical") {
    alertHeader = "🚨 **Critical**\n\n";
  } else if (severity === "warning") {
    alertHeader = "⚠️ **Warning**\n\n";
  } else if (severity === "suggestion") {
    alertHeader = "💡 **Suggestion**\n\n";
  } else if (severity === "info") {
    alertHeader = "ℹ️ **Info**\n\n";
  }
  return `${AI_COMMENT_MARKER}\n${alertHeader}${content}`;
}

function normalizeThreadStatus(status: unknown): string {
  if (typeof status === "string") {
    return status;
  }
  switch (status) {
    case 1:
      return "active";
    case 2:
      return "fixed";
    case 3:
      return "wontFix";
    case 4:
      return "closed";
    case 5:
      return "byDesign";
    case 6:
      return "pending";
    default:
      return "unknown";
  }
}

export interface LineThreadBodyParams {
  filePath: string;
  lineNumber: number;
  endLineNumber?: number;
  endOffset?: number;
  content: string;
  side: "right" | "left";
  severity?: CommentSeverity;
  iterationContext?: IterationContext;
}

/**
 * Builds the Azure DevOps PR thread payload for line-level and multi-line comments.
 */
export function buildLineThreadBody(params: LineThreadBodyParams): Record<string, any> {
  const formattedPath = formatFilePath(params.filePath);
  const formatted = formatCommentContent(params.content, params.severity);
  const startLine = Math.max(1, Math.floor(params.lineNumber));
  const endLine =
    params.endLineNumber && params.endLineNumber > startLine
      ? Math.floor(params.endLineNumber)
      : startLine;

  const startPos = { line: startLine, offset: 1 };
  const endPos = { line: endLine, offset: Math.max(1, params.endOffset ?? 1) };

  const threadContext: Record<string, any> = {
    filePath: formattedPath,
  };

  if (params.side === "left") {
    threadContext.leftFileStart = startPos;
    threadContext.leftFileEnd = endPos;
  } else {
    threadContext.rightFileStart = startPos;
    threadContext.rightFileEnd = endPos;
  }

  const body: Record<string, any> = {
    comments: [
      {
        parentCommentId: 0,
        content: formatted,
        commentType: 1,
      },
    ],
    status: 1,
    threadContext,
  };

  if (params.iterationContext) {
    body.pullRequestThreadContext = {
      iterationContext: {
        firstComparingIteration: params.iterationContext.firstComparingIteration,
        secondComparingIteration: params.iterationContext.secondComparingIteration,
      },
    };
  }

  return body;
}

export class AzureDevOpsClient {
  private config: TaskConfig;
  private httpsAgent: https.Agent;
  private basePrUrl: string;
  private baseThreadsUrl: string;

  constructor(config: TaskConfig) {
    this.config = config;
    this.httpsAgent = new https.Agent({
      rejectUnauthorized: !config.supportSelfSignedCert,
    });

    const { collectionUri, teamProjectId, repoName, pullRequestId, adoApiVersion } = config;
    const baseUri = (collectionUri || "").replace(/\/?$/, "/");
    const encProject = encodeURIComponent(teamProjectId || "");
    const encRepo = encodeURIComponent(repoName || "");
    const encPr = encodeURIComponent(pullRequestId || "");
    this.basePrUrl = `${baseUri}${encProject}/_apis/git/repositories/${encRepo}/pullRequests/${encPr}`;
    this.baseThreadsUrl = `${this.basePrUrl}/threads?api-version=${adoApiVersion}`;
  }

  private getHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.accessToken}`,
      "Content-Type": "application/json",
    };
  }

  private hasPrContext(): boolean {
    return Boolean(
      this.config.collectionUri &&
        this.config.teamProjectId &&
        this.config.repoName &&
        this.config.pullRequestId &&
        this.config.accessToken
    );
  }

  async getPullRequestMetadata(): Promise<PullRequestMetadata | null> {
    if (!this.hasPrContext()) {
      return null;
    }

    const prUrl = `${this.basePrUrl}?api-version=${this.config.adoApiVersion}`;
    try {
      const res = await fetch(prUrl, {
        headers: this.getHeaders(),
        agent: this.httpsAgent,
      });
      if (!res.ok) {
        log.verbose(`Unable to fetch PR metadata: ${res.status} ${res.statusText}`);
        return null;
      }

      const data = (await res.json()) as any;
      const metadata: PullRequestMetadata = {
        title: data.title,
        description: data.description,
        createdBy: data.createdBy?.displayName,
        isDraft: Boolean(data.isDraft),
        labels: Array.isArray(data.labels)
          ? data.labels.map((l: any) => l?.name).filter(Boolean)
          : undefined,
      };

      // Best-effort fetch of linked work items
      try {
        const wiUrl = `${this.basePrUrl}/workitems?api-version=${this.config.adoApiVersion}`;
        const wiRes = await fetch(wiUrl, {
          headers: this.getHeaders(),
          agent: this.httpsAgent,
        });
        if (wiRes.ok) {
          const wiData = (await wiRes.json()) as { value?: any[] };
          if (Array.isArray(wiData.value) && wiData.value.length > 0) {
            metadata.workItems = wiData.value
              .map((w: any) => ({
                id: String(w.id || ""),
                url: w.url,
              }))
              .filter((w) => w.id.length > 0);
          }
        }
      } catch {
        // Ignore work item lookup failures
      }

      return metadata;
    } catch (err: any) {
      log.verbose(`Error fetching PR metadata: ${err.message}`);
      return null;
    }
  }

  async getExistingThreads(): Promise<ExistingPRThread[]> {
    if (!this.hasPrContext()) {
      return [];
    }

    try {
      const response = await fetch(this.baseThreadsUrl, {
        headers: this.getHeaders(),
        agent: this.httpsAgent,
      });
      if (!response.ok) {
        log.verbose(`Unable to fetch PR threads: ${response.status} ${response.statusText}`);
        return [];
      }

      const threadsData = (await response.json()) as { value?: any[] };
      const rawThreads = threadsData.value || [];
      const parsed: ExistingPRThread[] = [];

      for (const thread of rawThreads) {
        if (!Array.isArray(thread.comments) || thread.comments.length === 0) continue;

        const comments = thread.comments
          .filter((c: any) => {
            if (!c || c.isDeleted) return false;
            if (c.commentType === 2 || c.commentType === "system") return false;
            const text = String(c.content || "").trim();
            if (!text) return false;
            // Exclude pure bot summary state thread so it doesn't clutter the context
            if (text.includes(AI_STATE_PREFIX)) return false;
            return true;
          })
          .slice(0, 6)
          .map((c: any) => {
            const rawContent = String(c.content || "")
              .replace(AI_COMMENT_MARKER, "")
              .trim();
            const truncated =
              rawContent.length > 600
                ? `${rawContent.substring(0, 600)}...[truncated]`
                : rawContent;
            return {
              author: c.author?.displayName || "Unknown",
              content: truncated,
              isBot: String(c.content || "").includes(AI_COMMENT_MARKER),
              publishedDate: c.publishedDate,
            };
          });

        if (comments.length === 0) continue;

        const lineNumber =
          thread.threadContext?.rightFileStart?.line ??
          thread.threadContext?.leftFileStart?.line;

        parsed.push({
          id: thread.id,
          status: normalizeThreadStatus(thread.status),
          filePath: thread.threadContext?.filePath?.replace(/^\/+/, ""),
          lineNumber,
          comments,
        });
      }

      // Prioritize active and human-replied threads, capped at 25
      parsed.sort((a, b) => {
        const aScore = (a.status === "active" ? 2 : 0) + (a.comments.some((c) => !c.isBot) ? 1 : 0);
        const bScore = (b.status === "active" ? 2 : 0) + (b.comments.some((c) => !c.isBot) ? 1 : 0);
        if (bScore !== aScore) return bScore - aScore;
        return b.id - a.id;
      });

      return parsed.slice(0, 25);
    } catch (err: any) {
      log.verbose(`Error fetching existing PR threads: ${err.message}`);
      return [];
    }
  }

  async getLatestIterationContext(): Promise<IterationContext | undefined> {
    if (!this.hasPrContext()) {
      return undefined;
    }

    const iterationsUrl = `${this.basePrUrl}/iterations?api-version=${this.config.adoApiVersion}`;
    try {
      const res = await fetch(iterationsUrl, {
        headers: this.getHeaders(),
        agent: this.httpsAgent,
      });
      if (!res.ok) {
        return undefined;
      }
      const data = (await res.json()) as { value?: { id?: number }[] };
      const ids = (data.value || [])
        .map((it) => it.id)
        .filter((id): id is number => typeof id === "number" && id >= 1);

      if (ids.length === 0) {
        return undefined;
      }

      const maxId = Math.max(...ids);
      return {
        firstComparingIteration: 1,
        secondComparingIteration: maxId,
      };
    } catch {
      return undefined;
    }
  }

  async getPreviousReviewState(): Promise<PreviousReviewState | null> {
    log.info("Checking for previous AI review state in PR threads...");
    try {
      const response = await fetch(this.baseThreadsUrl, {
        headers: this.getHeaders(),
        agent: this.httpsAgent,
      });

      if (!response.ok) {
        log.warn(`Unable to fetch PR threads: ${response.status} ${response.statusText}`);
        return null;
      }

      const threadsData = (await response.json()) as { value?: any[] };
      const threads = threadsData.value || [];

      let latestState: PreviousReviewState | null = null;
      let latestTimestamp = 0;

      for (const thread of threads) {
        if (!thread.comments || !Array.isArray(thread.comments)) continue;

        for (const comment of thread.comments) {
          const content = comment.content || "";
          const state = parseReviewState(content);
          if (state && state.lastCommit) {
            const ts = state.reviewedAt ? new Date(state.reviewedAt).getTime() : 0;
            if (!latestState || ts >= latestTimestamp) {
              latestState = {
                ...state,
                summaryThreadId: thread.id,
                summaryCommentId: comment.id,
              };
              latestTimestamp = ts;
            }
          }
        }
      }

      if (latestState) {
        log.info(
          `Found previous review state: commit ${latestState.lastCommit} (reviewed at ${latestState.reviewedAt}) in thread ${latestState.summaryThreadId}`
        );
      } else {
        log.info("No previous AI review state found on this PR.");
      }

      return latestState;
    } catch (err: any) {
      log.warn(`Error fetching previous review state: ${err.message}`);
      return null;
    }
  }

  async deleteExistingComments(): Promise<void> {
    log.info("Checking and cleaning up previous review comments...");
    try {
      const response = await fetch(this.baseThreadsUrl, {
        headers: this.getHeaders(),
        agent: this.httpsAgent,
      });

      if (!response.ok) {
        log.warn(`Unable to fetch existing threads for cleanup: ${response.status} ${response.statusText}`);
        return;
      }

      const threadsData = (await response.json()) as { value?: any[] };
      const threads = threadsData.value || [];

      let deletedCount = 0;
      const { adoApiVersion } = this.config;

      for (const thread of threads) {
        if (!thread.comments || !Array.isArray(thread.comments)) continue;

        for (const comment of thread.comments) {
          const commentContent = comment.content || "";
          const isBotComment = commentContent.includes(AI_COMMENT_MARKER);

          if (isBotComment && comment.id) {
            const deleteUrl = `${this.basePrUrl}/threads/${thread.id}/comments/${comment.id}?api-version=${adoApiVersion}`;

            const delRes = await fetch(deleteUrl, {
              method: "DELETE",
              headers: this.getHeaders(),
              agent: this.httpsAgent,
            });

            if (delRes.ok) {
              deletedCount++;
            }
          }
        }
      }

      log.info(`Deleted ${deletedCount} previous review comment(s).`);
    } catch (err: any) {
      log.warn(`Error during comment cleanup: ${err.message}`);
    }
  }

  async deleteOutdatedComments(modifiedFiles: string[]): Promise<void> {
    log.info(`Checking for outdated comments on ${modifiedFiles.length} modified file(s)...`);
    try {
      const response = await fetch(this.baseThreadsUrl, {
        headers: this.getHeaders(),
        agent: this.httpsAgent,
      });

      if (!response.ok) {
        log.warn(`Unable to fetch existing threads for cleanup: ${response.status} ${response.statusText}`);
        return;
      }

      const threadsData = (await response.json()) as { value?: any[] };
      const threads = threadsData.value || [];

      const modifiedSet = new Set(
        modifiedFiles.map((f) => f.replace(/^[\\/]+/, "").toLowerCase())
      );

      let deletedCount = 0;
      const { adoApiVersion } = this.config;

      for (const thread of threads) {
        if (!thread.comments || !Array.isArray(thread.comments)) continue;

        const threadFilePath = thread.threadContext?.filePath;
        if (!threadFilePath) continue;

        const cleanThreadPath = threadFilePath.replace(/^[\\/]+/, "").toLowerCase();
        if (!modifiedSet.has(cleanThreadPath)) {
          // Untouched file - preserve existing review comments
          continue;
        }

        // Preserve discussion if developers have replied in the thread
        if (thread.comments.length > 1) {
          log.info(
            `Preserving comment thread on '${threadFilePath}' because it contains developer replies (${thread.comments.length} comments).`
          );
          continue;
        }

        // Preserve resolved or closed threads
        if (
          thread.status === 2 ||
          thread.status === 3 ||
          thread.status === 4 ||
          thread.status === "closed" ||
          thread.status === "byDesign" ||
          thread.status === "fixed"
        ) {
          continue;
        }

        for (const comment of thread.comments) {
          const commentContent = comment.content || "";
          const isBotComment = commentContent.includes(AI_COMMENT_MARKER);

          if (isBotComment && comment.id) {
            const deleteUrl = `${this.basePrUrl}/threads/${thread.id}/comments/${comment.id}?api-version=${adoApiVersion}`;

            const delRes = await fetch(deleteUrl, {
              method: "DELETE",
              headers: this.getHeaders(),
              agent: this.httpsAgent,
            });

            if (delRes.ok) {
              deletedCount++;
            }
          }
        }
      }

      log.info(`Deleted ${deletedCount} outdated review comment(s) on modified files.`);
    } catch (err: any) {
      log.warn(`Error during outdated comment cleanup: ${err.message}`);
    }
  }

  async publishReview(
    commentStore: CommentStore,
    reviewState?: PreviousReviewState,
    iterationContext?: IterationContext
  ): Promise<void> {
    log.info("Publishing AI review to Azure DevOps...");

    // 1. Publish or Update PR-Level Summary Comment
    const summary =
      commentStore.getSummary() || "### Pull Request Review Completed\n\nNo issues found. LGTM!";
    const stateMarker = reviewState ? `\n\n${serializeReviewState(reviewState)}` : "";
    const summaryBody = `## 🤖 AI Pull Request Review\n\n${summary}${stateMarker}`;

    let updatedExisting = false;
    if (reviewState?.summaryThreadId && reviewState?.summaryCommentId) {
      updatedExisting = await this.updatePrComment(
        reviewState.summaryThreadId,
        reviewState.summaryCommentId,
        summaryBody
      );
    }

    if (!updatedExisting) {
      const created = await this.postPrComment(summaryBody);
      if (created && reviewState) {
        reviewState.summaryThreadId = created.threadId;
        reviewState.summaryCommentId = created.commentId;
      }
    }

    // 2. Publish any additional PR comments
    for (const prComment of commentStore.getPrComments()) {
      await this.postPrComment(prComment.content, prComment.severity);
    }

    // 3. Publish File-Level Comments
    for (const fileComment of commentStore.getFileComments()) {
      if (fileComment.filePath) {
        await this.postFileComment(
          fileComment.filePath,
          fileComment.content,
          fileComment.severity
        );
      }
    }

    // 4. Publish Line-Level Comments
    for (const lineComment of commentStore.getLineComments()) {
      if (lineComment.filePath && lineComment.lineNumber) {
        await this.postLineComment(
          lineComment.filePath,
          lineComment.lineNumber,
          lineComment.content,
          lineComment.side ?? "right",
          lineComment.severity,
          lineComment.endLineNumber,
          iterationContext
        );
      }
    }

    log.info("All review feedback successfully published to Azure DevOps.");
  }

  async postStatus(state: "succeeded" | "failed", description: string): Promise<void> {
    if (!this.hasPrContext()) {
      log.verbose("Missing pull request context for posting status check. Skipping.");
      return;
    }

    log.info(`Updating Azure DevOps Pull Request status check (${state})...`);
    const statusUrl = `${this.basePrUrl}/statuses?api-version=${this.config.adoApiVersion}`;

    const body = {
      state,
      description: description.substring(0, 100),
      context: {
        name: "ai-pull-request-review",
        genre: "continuous-integration",
      },
    };

    try {
      const res = await fetch(statusUrl, {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        agent: this.httpsAgent,
      });

      if (res.ok) {
        log.info(`Successfully posted PR status '${state}': ${description}`);
      } else {
        const text = await res.text();
        log.verbose(`Note: PR status check API response ${res.status}: ${text}`);
      }
    } catch (err: any) {
      log.verbose(`Note: Unable to post PR status check: ${err.message}`);
    }
  }

  private async updatePrComment(
    threadId: number,
    commentId: number,
    content: string,
    severity?: CommentSeverity
  ): Promise<boolean> {
    const updateUrl = `${this.basePrUrl}/threads/${threadId}/comments/${commentId}?api-version=${this.config.adoApiVersion}`;

    const formatted = formatCommentContent(content, severity);
    const body = {
      content: formatted,
    };

    try {
      const res = await fetch(updateUrl, {
        method: "PATCH",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        agent: this.httpsAgent,
      });

      if (res.ok) {
        log.info(`Updated existing PR summary comment in thread ${threadId}.`);
        return true;
      }
      const text = await res.text();
      log.warn(`Failed to update summary comment in thread ${threadId}: ${res.status} - ${text}. Will post a new comment.`);
      return false;
    } catch (err: any) {
      log.warn(`Error updating summary comment: ${err.message}. Will post a new comment.`);
      return false;
    }
  }

  private async postPrComment(
    content: string,
    severity?: CommentSeverity
  ): Promise<{ threadId: number; commentId: number } | null> {
    const formatted = formatCommentContent(content, severity);
    const body = {
      comments: [
        {
          parentCommentId: 0,
          content: formatted,
          commentType: 1,
        },
      ],
      status: 1,
    };

    try {
      const res = await fetch(this.baseThreadsUrl, {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        agent: this.httpsAgent,
      });

      if (!res.ok) {
        const text = await res.text();
        log.warn(`Failed to post PR comment: ${res.status} - ${text}`);
        return null;
      }

      const data = (await res.json()) as any;
      return {
        threadId: data?.id,
        commentId: data?.comments?.[0]?.id,
      };
    } catch (err: any) {
      log.warn(`Error posting PR comment: ${err.message}`);
      return null;
    }
  }

  private async postFileComment(
    filePath: string,
    content: string,
    severity?: CommentSeverity
  ): Promise<void> {
    const formattedPath = formatFilePath(filePath);
    const formatted = formatCommentContent(content, severity);
    const body = {
      comments: [
        {
          parentCommentId: 0,
          content: formatted,
          commentType: 1,
        },
      ],
      status: 1,
      threadContext: {
        filePath: formattedPath,
      },
    };

    try {
      const res = await fetch(this.baseThreadsUrl, {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        agent: this.httpsAgent,
      });

      if (!res.ok) {
        const text = await res.text();
        log.warn(`File comment rejected on '${formattedPath}': ${res.status} - ${text}. Falling back to PR comment.`);
        await this.postPrComment(`**[File: ${filePath}]**\n\n${content}`, severity);
      }
    } catch (err: any) {
      log.warn(`Error posting file comment: ${err.message}`);
    }
  }

  private async postLineComment(
    filePath: string,
    lineNumber: number,
    content: string,
    side: "right" | "left",
    severity?: CommentSeverity,
    endLineNumber?: number,
    iterationContext?: IterationContext
  ): Promise<void> {
    const endLine = endLineNumber && endLineNumber > lineNumber ? endLineNumber : lineNumber;
    let endOffset = 1;
    if (side === "right") {
      const lineLen = getFileLineLength(filePath, endLine);
      if (lineLen !== undefined) {
        endOffset = Math.max(1, lineLen + 1);
      }
    }

    const richBody = buildLineThreadBody({
      filePath,
      lineNumber,
      endLineNumber,
      endOffset,
      content,
      side,
      severity,
      iterationContext,
    });

    const lineLabel = endLine > lineNumber ? `${lineNumber}-${endLine}` : `${lineNumber}`;

    try {
      const res = await fetch(this.baseThreadsUrl, {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(richBody),
        agent: this.httpsAgent,
      });

      if (res.ok) {
        return;
      }

      const text = await res.text();

      // Retry once with simplified single-offset coordinates if iterationContext or endOffset was used
      if (iterationContext || endOffset > 1) {
        log.verbose(
          `ADO rejected rich line coordinates (${res.status}) for '${filePath}:${lineLabel}'. Retrying with basic coordinates...`
        );
        const basicBody = buildLineThreadBody({
          filePath,
          lineNumber,
          endLineNumber,
          endOffset: 1,
          content,
          side,
          severity,
        });
        const retryRes = await fetch(this.baseThreadsUrl, {
          method: "POST",
          headers: this.getHeaders(),
          body: JSON.stringify(basicBody),
          agent: this.httpsAgent,
        });
        if (retryRes.ok) {
          return;
        }
      }

      log.warn(
        `Azure DevOps rejected line coordinate ${lineLabel} on '${formatFilePath(filePath)}': ${res.status} - ${text}. Gracefully degrading to file comment.`
      );
      await this.postFileComment(filePath, `**Line ${lineLabel}:** ${content}`, severity);
    } catch (err: any) {
      log.warn(`Error posting line comment on ${filePath}:${lineLabel}: ${err.message}. Falling back to file comment.`);
      await this.postFileComment(filePath, `**Line ${lineLabel}:** ${content}`, severity);
    }
  }
}
