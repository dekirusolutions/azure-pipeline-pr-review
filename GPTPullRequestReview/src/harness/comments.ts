import { StagedComment } from "./types";
import log from "../log";

export class CommentStore {
  private comments: StagedComment[] = [];
  private summary?: string;
  private finished = false;

  addPrComment(content: string): string {
    const id = `pr-${this.comments.length + 1}`;
    this.comments.push({
      id,
      type: "pr",
      content: content.trim(),
      createdAt: new Date(),
    });
    log.info(`Staged PR-level comment (${id})`);
    return `Successfully staged PR-level comment (${id}).`;
  }

  addFileComment(filePath: string, content: string): string {
    const cleanPath = filePath.replace(/^[\\/]+/, "");
    const id = `file-${cleanPath}-${this.comments.length + 1}`;
    this.comments.push({
      id,
      type: "file",
      filePath: cleanPath,
      content: content.trim(),
      createdAt: new Date(),
    });
    log.info(`Staged file comment for '${cleanPath}' (${id})`);
    return `Successfully staged file-level comment on '${cleanPath}'.`;
  }

  addLineComment(
    filePath: string,
    lineNumber: number,
    content: string,
    side: "right" | "left" = "right"
  ): string {
    const cleanPath = filePath.replace(/^[\\/]+/, "");
    const id = `line-${cleanPath}-${lineNumber}-${this.comments.length + 1}`;
    this.comments.push({
      id,
      type: "line",
      filePath: cleanPath,
      lineNumber,
      side,
      content: content.trim(),
      createdAt: new Date(),
    });
    log.info(`Staged line comment on '${cleanPath}:${lineNumber}' (${id})`);
    return `Successfully staged line comment on '${cleanPath}' at line ${lineNumber}.`;
  }

  setSummary(summary: string): void {
    this.summary = summary.trim();
  }

  getSummary(): string | undefined {
    return this.summary;
  }

  markFinished(summary?: string): void {
    this.finished = true;
    if (summary) {
      this.summary = summary.trim();
    }
  }

  isFinished(): boolean {
    return this.finished;
  }

  getAllComments(): StagedComment[] {
    return [...this.comments];
  }

  getPrComments(): StagedComment[] {
    return this.comments.filter((c) => c.type === "pr");
  }

  getFileComments(): StagedComment[] {
    return this.comments.filter((c) => c.type === "file");
  }

  getLineComments(): StagedComment[] {
    return this.comments.filter((c) => c.type === "line");
  }

  hasCriticalIssues(): boolean {
    const criticalPattern = /\b(critical|vulnerability|security risk|severe bug|fatal|crashes|memory leak|sql injection|xss|rce)\b/i;
    if (this.summary && criticalPattern.test(this.summary)) {
      return true;
    }
    return this.comments.some((c) => criticalPattern.test(c.content));
  }
}
