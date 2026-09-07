import { StagedComment, CommentSeverity } from "./types";
import log from "../log";

export type ReviewVerdict = "approve" | "needs_work" | "reject";

export class CommentStore {
  private comments: StagedComment[] = [];
  private summary?: string;
  private finished = false;
  private verdict?: ReviewVerdict;
  private explicitCriticalIssues?: boolean;

  addPrComment(content: string, severity?: CommentSeverity): string {
    const id = `pr-${this.comments.length + 1}`;
    this.comments.push({
      id,
      type: "pr",
      content: content.trim(),
      severity,
      createdAt: new Date(),
    });
    log.info(`Staged PR-level comment (${id})${severity ? ` [${severity}]` : ""}`);
    return `Successfully staged PR-level comment (${id}).`;
  }

  addFileComment(filePath: string, content: string, severity?: CommentSeverity): string {
    const cleanPath = filePath.replace(/^[\\/]+/, "");
    const id = `file-${cleanPath}-${this.comments.length + 1}`;
    this.comments.push({
      id,
      type: "file",
      filePath: cleanPath,
      content: content.trim(),
      severity,
      createdAt: new Date(),
    });
    log.info(`Staged file comment for '${cleanPath}' (${id})${severity ? ` [${severity}]` : ""}`);
    return `Successfully staged file-level comment on '${cleanPath}'.`;
  }

  addLineComment(
    filePath: string,
    lineNumber: number,
    content: string,
    side: "right" | "left" = "right",
    severity?: CommentSeverity
  ): string {
    const cleanPath = filePath.replace(/^[\\/]+/, "");
    const id = `line-${cleanPath}-${lineNumber}-${this.comments.length + 1}`;
    this.comments.push({
      id,
      type: "line",
      filePath: cleanPath,
      lineNumber,
      side,
      severity,
      content: content.trim(),
      createdAt: new Date(),
    });
    log.info(`Staged line comment on '${cleanPath}:${lineNumber}' (${id})${severity ? ` [${severity}]` : ""}`);
    return `Successfully staged line comment on '${cleanPath}' at line ${lineNumber}.`;
  }

  setSummary(summary: string): void {
    this.summary = summary.trim();
  }

  getSummary(): string | undefined {
    return this.summary;
  }

  setVerdict(verdict: ReviewVerdict): void {
    this.verdict = verdict;
  }

  getVerdict(): ReviewVerdict | undefined {
    return this.verdict;
  }

  markFinished(
    summary?: string,
    verdict?: ReviewVerdict,
    hasCriticalIssues?: boolean
  ): void {
    this.finished = true;
    if (summary) {
      this.summary = summary.trim();
    }
    if (verdict) {
      this.verdict = verdict;
    }
    if (hasCriticalIssues !== undefined) {
      this.explicitCriticalIssues = hasCriticalIssues;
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
    if (this.explicitCriticalIssues !== undefined) {
      return this.explicitCriticalIssues;
    }

    if (this.verdict === "reject" || this.verdict === "needs_work") {
      return true;
    }
    if (this.verdict === "approve") {
      return false;
    }

    // Check structured comment severities
    const hasCriticalComment = this.comments.some((c) => c.severity === "critical");
    if (hasCriticalComment) {
      return true;
    }

    // If structured severities were provided on comments and none are critical, respect that
    const hasStructuredSeverities = this.comments.some((c) => c.severity !== undefined);
    if (hasStructuredSeverities) {
      return false;
    }

    // Conservative fallback regex when no structured severity was provided.
    // Avoid false positives from negations like "no critical issues", "zero vulnerabilities".
    const textToCheck = `${this.summary || ""} ${this.comments.map((c) => c.content).join(" ")}`;

    const isCleanClaim =
      /\b(no|zero|without any|0)\s+(critical|severe|blocking)\s+(issues|bugs|vulnerabilities|defects)\b/i.test(
        textToCheck
      );
    if (
      isCleanClaim &&
      !/\b(found|discovered|identified|uncovered|detected)\s+(critical|severe)\b/i.test(textToCheck)
    ) {
      return false;
    }

    const criticalPattern =
      /\b(critical defect|critical bug|critical vulnerability|security vulnerability|severe bug|fatal crash|sql injection|remote code execution|rce)\b/i;
    return criticalPattern.test(textToCheck);
  }
}

