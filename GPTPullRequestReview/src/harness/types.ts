export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed" | "unknown";
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface FileMetadata {
  path: string;
  sizeBytes: number;
  lineCount: number;
  isBinary: boolean;
  extension: string;
}

export type CommentType = "pr" | "file" | "line";
export type CommentSeverity = "critical" | "warning" | "suggestion" | "info";
export type ReviewMode = "incremental" | "full";
export type CleanCommentsMode = "outdated" | "all" | "none";

export interface PreviousReviewState {
  lastCommit: string;
  summaryThreadId?: number;
  summaryCommentId?: number;
  reviewedAt: string;
  reviewedFiles?: string[];
}

export interface StagedComment {
  id: string;
  type: CommentType;
  filePath?: string;
  lineNumber?: number;
  side?: "right" | "left";
  severity?: CommentSeverity;
  content: string;
  createdAt: Date;
}


