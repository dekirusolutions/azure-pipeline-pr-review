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

export interface StagedComment {
  id: string;
  type: CommentType;
  filePath?: string;
  lineNumber?: number;
  side?: "right" | "left";
  content: string;
  createdAt: Date;
}
