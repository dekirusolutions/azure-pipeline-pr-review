import * as fs from "fs";
import * as path from "path";
import * as tl from "azure-pipelines-task-lib/task";
import binaryExtensions from "binary-extensions";
import { getFileExtension } from "../utils";
import { FileMetadata, RepoContextFile } from "./types";

function getWorkspaceRoot(): string {
  return tl.getVariable("System.DefaultWorkingDirectory") || process.cwd();
}

function resolveSafePath(userPath: string): string {
  const root = path.resolve(getWorkspaceRoot());
  const cleanRelative = userPath.replace(/^[\\/]+/, "");
  const resolved = path.resolve(root, cleanRelative || ".");
  const rel = path.relative(root, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Access denied: path '${userPath}' is outside the workspace root.`);
  }
  return resolved;
}

export function isBinaryFile(fullPath: string): boolean {
  const ext = getFileExtension(fullPath).toLowerCase();
  if (binaryExtensions.includes(ext)) {
    return true;
  }
  try {
    const buffer = Buffer.alloc(1024);
    const fd = fs.openSync(fullPath, "r");
    const bytesRead = fs.readSync(fd, buffer, 0, 1024, 0);
    fs.closeSync(fd);
    for (let i = 0; i < bytesRead; i++) {
      if (buffer[i] === 0) {
        return true;
      }
    }
  } catch {
    // If unable to read, assume false and let read attempt proceed
  }
  return false;
}

export async function readFileLines(
  filePath: string,
  startLine?: number,
  endLine?: number,
  maxLines: number = 500
): Promise<string> {
  const fullPath = resolveSafePath(filePath);

  if (!fs.existsSync(fullPath)) {
    return `Error: File '${filePath}' does not exist in the repository.`;
  }

  const stat = fs.statSync(fullPath);
  if (stat.isDirectory()) {
    return `Error: '${filePath}' is a directory, not a file. Use list_directory to view its contents.`;
  }

  if (isBinaryFile(fullPath)) {
    return `Note: File '${filePath}' is a binary file (${stat.size} bytes). Raw text cannot be displayed.`;
  }

  const rawContent = fs.readFileSync(fullPath, "utf-8");
  const allLines = rawContent.split(/\r?\n/);
  const totalLines = allLines.length;

  const start = Math.max(1, startLine ?? 1);
  const requestedEnd = endLine ?? totalLines;
  const end = Math.min(requestedEnd, start + maxLines - 1, totalLines);

  if (start > totalLines) {
    return `Error: startLine (${start}) exceeds total line count (${totalLines}) for file '${filePath}'.`;
  }

  const output: string[] = [];
  output.push(`--- ${filePath} (lines ${start}-${end} of ${totalLines}, size ${stat.size} bytes) ---`);

  const maxPad = String(end).length;
  for (let i = start; i <= end; i++) {
    const lineContent = allLines[i - 1];
    output.push(`${String(i).padStart(maxPad, " ")} | ${lineContent}`);
  }

  if (end < totalLines) {
    output.push(
      `\n[Pagination notice: Showing lines ${start}-${end} of ${totalLines}. Use startLine=${end + 1} to read subsequent lines.]`
    );
  }

  return output.join("\n");
}

/**
 * Returns the character length of a 1-indexed line in a workspace file,
 * or undefined if the file is unavailable, binary, or the line is out of range.
 */
export function getFileLineLength(filePath: string, lineNumber: number): number | undefined {
  try {
    if (!Number.isInteger(lineNumber) || lineNumber < 1) return undefined;
    const fullPath = resolveSafePath(filePath);
    if (!fs.existsSync(fullPath)) return undefined;
    const stat = fs.statSync(fullPath);
    if (!stat.isFile() || isBinaryFile(fullPath)) return undefined;

    const lines = fs.readFileSync(fullPath, "utf-8").split(/\r?\n/);
    if (lineNumber > lines.length) return undefined;
    return lines[lineNumber - 1].length;
  } catch {
    return undefined;
  }
}

export async function getFileMetadata(filePath: string): Promise<FileMetadata | string> {
  try {
    const fullPath = resolveSafePath(filePath);
    if (!fs.existsSync(fullPath)) {
      return `Error: File '${filePath}' does not exist.`;
    }

    const stat = fs.statSync(fullPath);
    const isBinary = isBinaryFile(fullPath);
    let lineCount = 0;

    if (!isBinary && stat.isFile()) {
      const content = fs.readFileSync(fullPath, "utf-8");
      lineCount = content.split(/\r?\n/).length;
    }

    return {
      path: filePath,
      sizeBytes: stat.size,
      lineCount,
      isBinary,
      extension: getFileExtension(filePath),
    };
  } catch (err: any) {
    return `Error getting metadata for '${filePath}': ${err.message}`;
  }
}

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "bin",
  "obj",
  ".vs",
  ".next",
  "coverage",
]);

export async function listDirectory(
  dirPath: string = ".",
  maxDepth: number = 3,
  maxEntries: number = 200
): Promise<string> {
  try {
    const fullPath = resolveSafePath(dirPath);
    if (!fs.existsSync(fullPath)) {
      return `Error: Directory '${dirPath}' does not exist.`;
    }

    const stat = fs.statSync(fullPath);
    if (!stat.isDirectory()) {
      return `Error: '${dirPath}' is a file, not a directory.`;
    }

    const clampedDepth = Math.min(Math.max(Math.floor(maxDepth), 1), 5);
    const clampedEntries = Math.min(Math.max(Math.floor(maxEntries), 10), 1000);
    const entries: string[] = [];
    let truncated = false;

    function walk(currentDir: string, currentRelative: string, depth: number) {
      if (depth > clampedDepth || truncated) return;
      const items = fs.readdirSync(currentDir, { withFileTypes: true });
      items.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) {
          return a.isDirectory() ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      });

      for (const item of items) {
        if (IGNORED_DIRS.has(item.name)) continue;
        if (entries.length >= clampedEntries) {
          truncated = true;
          return;
        }

        const rel = currentRelative ? `${currentRelative}/${item.name}` : item.name;
        const itemFullPath = path.join(currentDir, item.name);
        if (item.isDirectory()) {
          entries.push(`[DIR]  ${rel}`);
          walk(itemFullPath, rel, depth + 1);
        } else {
          try {
            const fileStat = fs.statSync(itemFullPath);
            entries.push(`[FILE] ${rel} (${fileStat.size} bytes)`);
          } catch {
            entries.push(`[FILE] ${rel}`);
          }
        }
      }
    }

    const cleanRoot = dirPath === "." ? "" : dirPath.replace(/^[\\/]+|[\\/]+$/g, "");
    walk(fullPath, cleanRoot, 1);

    if (entries.length === 0) {
      return "Directory is empty.";
    }

    if (truncated) {
      entries.push(`\n[Directory listing truncated at ${clampedEntries} entries. Pass a deeper directoryPath or use find_files.]`);
    }

    return entries.join("\n");
  } catch (err: any) {
    return `Error listing directory '${dirPath}': ${err.message}`;
  }
}

const GUIDELINE_CANDIDATES: { path: string; maxChars: number }[] = [
  { path: "AGENTS.md", maxChars: 4000 },
  { path: "CLAUDE.md", maxChars: 4000 },
  { path: ".github/copilot-instructions.md", maxChars: 4000 },
  { path: ".cursorrules", maxChars: 4000 },
  { path: "CONTRIBUTING.md", maxChars: 3000 },
  { path: "README.md", maxChars: 2500 },
];

/**
 * Discovers repository-level AI/coding guidelines and documentation to ground the review
 * in local conventions.
 */
export async function discoverRepoGuidelines(
  maxTotalChars: number = 8000
): Promise<RepoContextFile[]> {
  const results: RepoContextFile[] = [];
  let remaining = maxTotalChars;

  for (const candidate of GUIDELINE_CANDIDATES) {
    if (remaining <= 200) break;
    try {
      const fullPath = resolveSafePath(candidate.path);
      if (!fs.existsSync(fullPath)) continue;
      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || isBinaryFile(fullPath)) continue;

      const raw = fs.readFileSync(fullPath, "utf-8").trim();
      if (!raw) continue;

      const limit = Math.min(candidate.maxChars, remaining);
      const content =
        raw.length > limit
          ? `${raw.substring(0, limit)}\n...[truncated]`
          : raw;

      results.push({ path: candidate.path, content });
      remaining -= content.length;
    } catch {
      // Ignore unreadable files
    }
  }

  return results;
}
