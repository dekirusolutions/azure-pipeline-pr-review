import fetch from "node-fetch";
import https from "https";
import { TaskConfig } from "../config";
import { StagedComment } from "../harness/types";
import { CommentStore } from "../harness/comments";
import log from "../log";

function formatFilePath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  return `/${normalized}`;
}

function getCollectionName(collectionUri: string): string {
  const clean = collectionUri.replace("https://", "").replace("http://", "");
  if (clean.includes(".visualstudio.")) {
    return clean.split(".visualstudio.")[0];
  } else {
    return clean.split("/")[1] || "";
  }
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
    this.baseThreadsUrl = `${collectionUri}${teamProjectId}/_apis/git/repositories/${repoName}/pullRequests/${pullRequestId}/threads?api-version=${adoApiVersion}`;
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

      const collectionName = getCollectionName(this.config.collectionUri || "");
      const buildServiceName = `${this.config.teamProject} Build Service (${collectionName})`;
      const projectCollectionBuildServiceName = `Project Collection Build Service (${collectionName})`;

      log.verbose(`Matching author service identities: '${buildServiceName}' or '${projectCollectionBuildServiceName}'`);

      let deletedCount = 0;
      for (const thread of threads) {
        if (!thread.comments || !Array.isArray(thread.comments)) continue;

        for (const comment of thread.comments) {
          const authorName = comment.author?.displayName || "";
          const isBotAuthor =
            authorName === buildServiceName ||
            authorName === projectCollectionBuildServiceName ||
            authorName.includes("Build Service");

          if (isBotAuthor && comment.id) {
            const deleteUrl = `${this.config.collectionUri}${this.config.teamProjectId}/_apis/git/repositories/${this.config.repoName}/pullRequests/${this.config.pullRequestId}/threads/${thread.id}/comments/${comment.id}?api-version=${this.config.adoApiVersion}`;
            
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

      log.info(`Deleted ${deletedCount} previous review comments.`);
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
      await this.postPrComment(prComment.content);
    }

    // 3. Publish File-Level Comments
    for (const fileComment of commentStore.getFileComments()) {
      if (fileComment.filePath) {
        await this.postFileComment(fileComment.filePath, fileComment.content);
      }
    }

    // 4. Publish Line-Level Comments
    for (const lineComment of commentStore.getLineComments()) {
      if (lineComment.filePath && lineComment.lineNumber) {
        await this.postLineComment(
          lineComment.filePath,
          lineComment.lineNumber,
          lineComment.content,
          lineComment.side ?? "right"
        );
      }
    }

    log.info("All review feedback successfully published to Azure DevOps.");
  }

  private async postPrComment(content: string): Promise<void> {
    const body = {
      comments: [
        {
          parentCommentId: 0,
          content,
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

  private async postFileComment(filePath: string, content: string): Promise<void> {
    const formattedPath = formatFilePath(filePath);
    const body = {
      comments: [
        {
          parentCommentId: 0,
          content,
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
        await this.postPrComment(`**[File: ${filePath}]**\n\n${content}`);
      }
    } catch (err: any) {
      log.warn(`Error posting file comment: ${err.message}`);
    }
  }

  private async postLineComment(
    filePath: string,
    lineNumber: number,
    content: string,
    side: "right" | "left"
  ): Promise<void> {
    const formattedPath = formatFilePath(filePath);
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
          content,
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
        await this.postFileComment(filePath, `**Line ${lineNumber}:** ${content}`);
      }
    } catch (err: any) {
      log.warn(`Error posting line comment on ${filePath}:${lineNumber}: ${err.message}. Falling back to file comment.`);
      await this.postFileComment(filePath, `**Line ${lineNumber}:** ${content}`);
    }
  }
}
