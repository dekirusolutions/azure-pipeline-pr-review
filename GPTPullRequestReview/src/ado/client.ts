import fetch from "node-fetch";
import https from "https";
import { TaskConfig } from "../config";
import { StagedComment, CommentSeverity } from "../harness/types";
import { CommentStore } from "../harness/comments";
import log from "../log";

export const AI_COMMENT_MARKER = "<!-- ai-pr-reviewer-comment -->";

function formatFilePath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  return `/${normalized}`;
}

export function formatCommentContent(content: string, severity?: CommentSeverity): string {
  let alertHeader = "";
  if (severity === "critical") {
    alertHeader = "> [!CAUTION]\n> **Critical Issue Identified**\n\n";
  } else if (severity === "warning") {
    alertHeader = "> [!WARNING]\n> **Warning**\n\n";
  } else if (severity === "suggestion") {
    alertHeader = "> [!TIP]\n> **Recommendation**\n\n";
  }
  return `${AI_COMMENT_MARKER}\n${alertHeader}${content}`;
}

export class AzureDevOpsClient {
  private config: TaskConfig;
  private httpsAgent: https.Agent;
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
    this.baseThreadsUrl = `${baseUri}${encProject}/_apis/git/repositories/${encRepo}/pullRequests/${encPr}/threads?api-version=${adoApiVersion}`;
  }


  private getHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.accessToken}`,
      "Content-Type": "application/json",
    };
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
      const { collectionUri, teamProjectId, repoName, pullRequestId, adoApiVersion } = this.config;
      const baseUri = (collectionUri || "").replace(/\/?$/, "/");
      const encProject = encodeURIComponent(teamProjectId || "");
      const encRepo = encodeURIComponent(repoName || "");
      const encPr = encodeURIComponent(pullRequestId || "");

      for (const thread of threads) {
        if (!thread.comments || !Array.isArray(thread.comments)) continue;

        for (const comment of thread.comments) {
          const commentContent = comment.content || "";
          const isBotComment = commentContent.includes(AI_COMMENT_MARKER);

          if (isBotComment && comment.id) {
            const deleteUrl = `${baseUri}${encProject}/_apis/git/repositories/${encRepo}/pullRequests/${encPr}/threads/${thread.id}/comments/${comment.id}?api-version=${adoApiVersion}`;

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

  async publishReview(commentStore: CommentStore): Promise<void> {
    log.info("Publishing AI review to Azure DevOps...");

    // 1. Publish PR-Level Summary Comment
    const summary = commentStore.getSummary() || "### Pull Request Review Completed\n\nNo issues found. LGTM!";
    await this.postPrComment(`## 🤖 AI Pull Request Review\n\n${summary}`);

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
          lineComment.severity
        );
      }
    }

    log.info("All review feedback successfully published to Azure DevOps.");
  }

  async postStatus(state: "succeeded" | "failed", description: string): Promise<void> {
    const { collectionUri, teamProjectId, repoName, pullRequestId, adoApiVersion } = this.config;
    if (!collectionUri || !teamProjectId || !repoName || !pullRequestId) {
      log.verbose("Missing pull request context for posting status check. Skipping.");
      return;
    }

    log.info(`Updating Azure DevOps Pull Request status check (${state})...`);
    const baseUri = collectionUri.replace(/\/?$/, "/");
    const encProject = encodeURIComponent(teamProjectId);
    const encRepo = encodeURIComponent(repoName);
    const encPr = encodeURIComponent(pullRequestId);
    const statusUrl = `${baseUri}${encProject}/_apis/git/repositories/${encRepo}/pullRequests/${encPr}/statuses?api-version=${adoApiVersion}`;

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

  private async postPrComment(content: string, severity?: CommentSeverity): Promise<void> {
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
        log.warn(`Failed to post PR summary comment: ${res.status} - ${text}`);
      }
    } catch (err: any) {
      log.warn(`Error posting PR comment: ${err.message}`);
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
    severity?: CommentSeverity
  ): Promise<void> {
    const formattedPath = formatFilePath(filePath);
    const formatted = formatCommentContent(content, severity);
    const position = { line: lineNumber, offset: 1 };

    const threadContext: any = {
      filePath: formattedPath,
    };

    if (side === "left") {
      threadContext.leftFileStart = position;
      threadContext.leftFileEnd = position;
    } else {
      threadContext.rightFileStart = position;
      threadContext.rightFileEnd = position;
    }

    const body = {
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

    try {
      const res = await fetch(this.baseThreadsUrl, {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        agent: this.httpsAgent,
      });

      if (!res.ok) {
        const text = await res.text();
        log.warn(
          `Azure DevOps rejected line coordinate ${lineNumber} on '${formattedPath}': ${res.status} - ${text}. Gracefully degrading to file comment.`
        );
        // Fallback: Post as file-level comment with line number callout
        await this.postFileComment(filePath, `**Line ${lineNumber}:** ${content}`, severity);
      }
    } catch (err: any) {
      log.warn(`Error posting line comment on ${filePath}:${lineNumber}: ${err.message}. Falling back to file comment.`);
      await this.postFileComment(filePath, `**Line ${lineNumber}:** ${content}`, severity);
    }
  }
}

