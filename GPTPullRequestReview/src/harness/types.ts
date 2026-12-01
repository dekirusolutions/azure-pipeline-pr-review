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
export type ReasoningEffort =
  | "auto"
  | "default"
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh";
export type ApiMode = "auto" | "chat_completions" | "responses";
export type ReviewStrategy = "auto" | "single" | "multi_perspective";

export interface PullRequestMetadata {
  title?: string;
  description?: string;
  createdBy?: string;
  isDraft?: boolean;
  labels?: string[];
  workItems?: { id: string; title?: string; url?: string }[];
}

export interface ExistingPRThread {
  id: number;
  status: string;
  filePath?: string;
  lineNumber?: number;
  comments: {
    author: string;
    content: string;
    isBot: boolean;
    publishedDate?: string;
  }[];
}

export interface IterationContext {
  firstComparingIteration: number;
  secondComparingIteration: number;
}

export interface RepoContextFile {
  path: string;
  content: string;
}

export interface ReviewContext {
  prMetadata?: PullRequestMetadata;
  existingThreads?: ExistingPRThread[];
  commitLog?: string;
  repoGuidelines?: RepoContextFile[];
  preloadedDiffs?: string;
  preloadedFilePaths?: string[];
  omittedDiffFilePaths?: string[];
  incremental?: {
    previousCommit: string;
    untouchedCount: number;
  };
}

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
  endLineNumber?: number;
  side?: "right" | "left";
  severity?: CommentSeverity;
  confidence?: number;
  content: string;
  createdAt: Date;
}


