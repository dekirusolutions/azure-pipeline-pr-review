import { StagedComment, CommentSeverity } from "./types";
import log from "../log";

export type ReviewVerdict = "approve" | "needs_work" | "reject";

function normalizeConfidence(confidence?: number): number | undefined {
  if (confidence === undefined || !Number.isFinite(confidence)) {
    return undefined;
  }
  return Math.min(Math.max(confidence, 0), 1);
}

function normalizeEndLine(lineNumber: number, endLineNumber?: number): number | undefined {
  if (endLineNumber === undefined || !Number.isFinite(endLineNumber)) {
    return undefined;
  }
  const rounded = Math.floor(endLineNumber);
  if (rounded <= lineNumber) {
    return undefined;
  }
  return rounded;
}

export class CommentStore {
  private comments: StagedComment[] = [];
  private nextSeq = 1;
  private summary?: string;
  private finished = false;
  private verdict?: ReviewVerdict;
  private explicitCriticalIssues?: boolean;

  private findDuplicate(
    type: StagedComment["type"],
    content: string,
    filePath?: string,
    lineNumber?: number,
    endLineNumber?: number
  ): StagedComment | undefined {
    const normContent = content.trim();
    const normPath = filePath?.toLowerCase();
    return this.comments.find(
      (c) =>
        c.type === type &&
        (c.filePath?.toLowerCase() ?? undefined) === normPath &&
        c.lineNumber === lineNumber &&
        c.endLineNumber === endLineNumber &&
        c.content === normContent
    );
  }

  addPrComment(content: string, severity?: CommentSeverity, confidence?: number): string {
    const trimmed = content.trim();
    const dup = this.findDuplicate("pr", trimmed);
    if (dup) {
      return `Duplicate PR-level comment ignored (matches existing '${dup.id}').`;
    }

    const id = `pr-${this.nextSeq++}`;
    this.comments.push({
      id,
      type: "pr",
      content: trimmed,
      severity,
      confidence: normalizeConfidence(confidence),
      createdAt: new Date(),
    });
    log.info(`Staged PR-level comment (${id})${severity ? ` [${severity}]` : ""}`);
    return `Successfully staged PR-level comment (${id}).`;
  }

  addFileComment(
    filePath: string,
    content: string,
    severity?: CommentSeverity,
    confidence?: number
  ): string {
    const cleanPath = filePath.replace(/^[\\/]+/, "");
    const trimmed = content.trim();
    const dup = this.findDuplicate("file", trimmed, cleanPath);
    if (dup) {
      return `Duplicate file-level comment ignored (matches existing '${dup.id}').`;
    }

    const id = `file-${cleanPath}-${this.nextSeq++}`;
    this.comments.push({
      id,
      type: "file",
      filePath: cleanPath,
      content: trimmed,
      severity,
      confidence: normalizeConfidence(confidence),
      createdAt: new Date(),
    });
    log.info(`Staged file comment for '${cleanPath}' (${id})${severity ? ` [${severity}]` : ""}`);
    return `Successfully staged file-level comment (${id}) on '${cleanPath}'.`;
  }

  addLineComment(
    filePath: string,
    lineNumber: number,
    content: string,
    side: "right" | "left" = "right",
    severity?: CommentSeverity,
    endLineNumber?: number,
    confidence?: number
  ): string {
    const cleanPath = filePath.replace(/^[\\/]+/, "");
    const startLine = Math.max(1, Math.floor(lineNumber));
    const normalizedEnd = normalizeEndLine(startLine, endLineNumber);
    const trimmed = content.trim();

    const dup = this.findDuplicate("line", trimmed, cleanPath, startLine, normalizedEnd);
    if (dup) {
      return `Duplicate line comment ignored (matches existing '${dup.id}').`;
    }

    const id = `line-${cleanPath}-${startLine}-${this.nextSeq++}`;
    this.comments.push({
      id,
      type: "line",
      filePath: cleanPath,
      lineNumber: startLine,
      endLineNumber: normalizedEnd,
      side,
      severity,
      confidence: normalizeConfidence(confidence),
      content: trimmed,
      createdAt: new Date(),
    });
    const rangeLabel = normalizedEnd ? `${startLine}-${normalizedEnd}` : `${startLine}`;
    log.info(`Staged line comment on '${cleanPath}:${rangeLabel}' (${id})${severity ? ` [${severity}]` : ""}`);
    return `Successfully staged line comment (${id}) on '${cleanPath}' at line ${rangeLabel}.`;
  }

  getCommentById(id: string): StagedComment | undefined {
    return this.comments.find((c) => c.id === id);
  }

  updateComment(
    id: string,
    updates: {
      content?: string;
      severity?: CommentSeverity;
      lineNumber?: number;
      endLineNumber?: number;
      confidence?: number;
    }
  ): string {
    const existing = this.getCommentById(id);
    if (!existing) {
      return `Comment '${id}' not found. Call list_staged_comments to inspect active IDs.`;
    }

    if (updates.content !== undefined && updates.content.trim().length > 0) {
      existing.content = updates.content.trim();
    }
    if (updates.severity !== undefined) {
      existing.severity = updates.severity;
    }
    if (updates.lineNumber !== undefined && existing.type === "line") {
      existing.lineNumber = Math.max(1, Math.floor(updates.lineNumber));
      if (existing.endLineNumber !== undefined && existing.endLineNumber <= existing.lineNumber) {
        existing.endLineNumber = undefined;
      }
    }
    if (updates.endLineNumber !== undefined && existing.type === "line" && existing.lineNumber !== undefined) {
      existing.endLineNumber = normalizeEndLine(existing.lineNumber, updates.endLineNumber);
    }
    if (updates.confidence !== undefined) {
      existing.confidence = normalizeConfidence(updates.confidence);
    }

    log.info(`Updated staged comment '${id}'.`);
    return `Successfully updated comment '${id}'.`;
  }

  removeComment(id: string, reason?: string): string {
    const idx = this.comments.findIndex((c) => c.id === id);
    if (idx === -1) {
      return `Comment '${id}' not found. Call list_staged_comments to inspect active IDs.`;
    }
    this.comments.splice(idx, 1);
    log.info(`Removed staged comment '${id}'${reason ? ` (reason: ${reason})` : ""}.`);
    return `Successfully removed comment '${id}'.`;
  }

  replaceAllComments(comments: StagedComment[]): void {
    this.comments = comments.map((c) => ({ ...c }));
  }

  formatCommentsForReview(): string {
    if (this.comments.length === 0) {
      return "No comments currently staged.";
    }

    return this.comments
      .map((c) => {
        const loc =
          c.type === "line"
            ? `${c.filePath}:${c.lineNumber}${c.endLineNumber ? `-${c.endLineNumber}` : ""} (${c.side || "right"})`
            : c.type === "file"
              ? `${c.filePath}`
              : "Pull Request";
        const conf = c.confidence !== undefined ? ` | confidence=${c.confidence.toFixed(2)}` : "";
        return `[${c.id}] (${c.type.toUpperCase()} | ${c.severity || "unspecified"}${conf}) ${loc}\n${c.content}`;
      })
      .join("\n\n---\n\n");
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

  setExplicitCriticalIssues(hasCritical?: boolean): void {
    this.explicitCriticalIssues = hasCritical;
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

    if (this.verdict === "reject") {
      return true;
    }
    if (this.verdict === "approve") {
      return false;
    }

    // Check structured comment severities (applies to needs_work or unspecified verdict)
    const hasCriticalComment = this.comments.some((c) => c.severity === "critical");
    if (hasCriticalComment) {
      return true;
    }

    // If structured severities were provided on comments (or verdict is needs_work with no critical comments), respect that
    const hasStructuredSeverities = this.comments.some((c) => c.severity !== undefined);
    if (hasStructuredSeverities || this.verdict === "needs_work") {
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
