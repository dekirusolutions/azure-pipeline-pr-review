import { ChangedFile } from "./types";
import { CommentStore } from "./comments";
import log from "../log";

export type FileReviewStatus = "pending" | "reviewed" | "skipped";

export interface FileProgress {
  path: string;
  status: FileReviewStatus;
  notes?: string;
  reviewedAt?: Date;
}

export const DEFAULT_IGNORE_PATTERNS = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "*.min.js",
  "*.min.css",
  "*.designer.cs",
  "*.g.cs",
  "*.generated.*",
];

export function matchesIgnorePattern(filePath: string, pattern: string): boolean {
  const cleanPattern = pattern.trim().toLowerCase();
  if (!cleanPattern) return false;
  const cleanPath = filePath.toLowerCase().replace(/\\/g, "/");
  const fileName = cleanPath.split("/").pop() || cleanPath;

  if (cleanPath === cleanPattern || fileName === cleanPattern) {
    return true;
  }

  const regexStr = cleanPattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*");
  const regex = new RegExp(`(^|/)${regexStr}$`, "i");
  const baseRegex = new RegExp(`^${regexStr}$`, "i");

  return regex.test(cleanPath) || baseRegex.test(fileName);
}

export class ReviewProgressTracker {
  private files: Map<string, FileProgress> = new Map();
  private commentStore: CommentStore;

  constructor(
    changedFiles: ChangedFile[],
    commentStore: CommentStore,
    customIgnorePatterns: string[] = [],
    unchangedFiles: string[] = []
  ) {
    this.commentStore = commentStore;
    const patterns = [
      ...DEFAULT_IGNORE_PATTERNS,
      ...customIgnorePatterns.map((p) => p.trim()).filter((p) => p.length > 0),
    ];

    // Pre-populate unchanged files from previous review
    for (const filePath of unchangedFiles) {
      const cleanPath = filePath.replace(/^[\\/]+/, "");
      this.files.set(cleanPath, {
        path: cleanPath,
        status: "reviewed",
        notes: "Unchanged since previous review",
        reviewedAt: new Date(),
      });
    }

    for (const f of changedFiles) {
      const cleanPath = f.path.replace(/^[\\/]+/, "");

      
      // Auto-skip binary files
      if (f.binary) {
        log.info(`Auto-skipped binary file '${cleanPath}' from in-depth review.`);
        this.files.set(cleanPath, {
          path: cleanPath,
          status: "skipped",
          notes: "Auto-skipped: binary file",
          reviewedAt: new Date(),
        });
        continue;
      }

      // Check against ignore patterns
      const matchedPattern = patterns.find((pat) => matchesIgnorePattern(cleanPath, pat));
      if (matchedPattern) {
        log.info(`Auto-skipped '${cleanPath}' (matches ignore pattern '${matchedPattern}').`);
        this.files.set(cleanPath, {
          path: cleanPath,
          status: "skipped",
          notes: `Auto-skipped: matches ignore pattern '${matchedPattern}'`,
          reviewedAt: new Date(),
        });
        continue;
      }

      this.files.set(cleanPath, {
        path: cleanPath,
        status: "pending",
      });
    }
  }


  markReviewed(filePath: string, notes?: string): string {
    const cleanPath = filePath.replace(/^[\\/]+/, "");
    const existing = this.files.get(cleanPath);
    if (!existing) {
      // Find case-insensitive match
      const matchedKey = Array.from(this.files.keys()).find(
        (k) => k.toLowerCase() === cleanPath.toLowerCase()
      );
      if (matchedKey) {
        return this.markReviewed(matchedKey, notes);
      }
      return `Warning: '${filePath}' is not recognized as a changed file in this Pull Request.`;
    }

    existing.status = "reviewed";
    existing.notes = notes?.trim();
    existing.reviewedAt = new Date();

    const pendingCount = this.getPendingFiles().length;
    log.info(
      `Marked '${cleanPath}' as reviewed. Notes: "${notes || "none"}". Remaining pending files: ${pendingCount}`
    );
    return `Marked '${cleanPath}' as reviewed. ${pendingCount} file(s) remaining to be reviewed.`;
  }

  markSkipped(filePath: string, reason?: string): string {
    const cleanPath = filePath.replace(/^[\\/]+/, "");
    const existing = this.files.get(cleanPath);
    if (!existing) {
      const matchedKey = Array.from(this.files.keys()).find(
        (k) => k.toLowerCase() === cleanPath.toLowerCase()
      );
      if (matchedKey) {
        return this.markSkipped(matchedKey, reason);
      }
      return `Warning: '${filePath}' is not recognized as a changed file in this Pull Request.`;
    }

    existing.status = "skipped";
    existing.notes = reason ? `Skipped: ${reason}` : "Skipped";
    existing.reviewedAt = new Date();

    const pendingCount = this.getPendingFiles().length;
    log.info(`Marked '${cleanPath}' as skipped (${reason || "no reason"}). Remaining: ${pendingCount}`);
    return `Skipped review of '${cleanPath}'. ${pendingCount} file(s) remaining to be reviewed.`;
  }

  getPendingFiles(): FileProgress[] {
    return Array.from(this.files.values()).filter((f) => f.status === "pending");
  }

  getReviewedFiles(): FileProgress[] {
    return Array.from(this.files.values()).filter((f) => f.status === "reviewed");
  }

  getSkippedFiles(): FileProgress[] {
    return Array.from(this.files.values()).filter((f) => f.status === "skipped");
  }

  isAllReviewed(): boolean {
    return this.getPendingFiles().length === 0;
  }

  getFileStatus(filePath: string): FileProgress | undefined {
    const cleanPath = filePath.replace(/^[\\/]+/, "");
    return (
      this.files.get(cleanPath) ||
      this.files.get(
        Array.from(this.files.keys()).find((k) => k.toLowerCase() === cleanPath.toLowerCase()) || ""
      )
    );
  }

  getStatusReport(): string {
    const total = this.files.size;
    const reviewed = this.getReviewedFiles();
    const skipped = this.getSkippedFiles();
    const pending = this.getPendingFiles();

    const lines: string[] = [];
    lines.push(`### PR Review Progress (${reviewed.length + skipped.length}/${total} files evaluated)`);
    lines.push(`- **Reviewed**: ${reviewed.length}`);
    lines.push(`- **Skipped**: ${skipped.length}`);
    lines.push(`- **Pending**: ${pending.length}`);
    lines.push("");

    if (pending.length > 0) {
      lines.push("#### Pending Files to Review:");
      for (const p of pending) {
        lines.push(`- [PENDING] ${p.path}`);
      }
      lines.push("");
    }

    if (reviewed.length > 0) {
      lines.push("#### Reviewed Files & Notes:");
      for (const r of reviewed) {
        const comments = this.commentStore
          .getAllComments()
          .filter((c) => c.filePath?.toLowerCase() === r.path.toLowerCase());
        const commentNote =
          comments.length > 0 ? `(${comments.length} comment(s) staged)` : "(no defects found)";
        lines.push(`- [REVIEWED] **${r.path}** ${commentNote}: ${r.notes || "Clean change"}`);
      }
      lines.push("");
    }

    if (skipped.length > 0) {
      lines.push("#### Skipped Files:");
      for (const s of skipped) {
        lines.push(`- [SKIPPED] ${s.path}: ${s.notes}`);
      }
    }

    return lines.join("\n");
  }
}
