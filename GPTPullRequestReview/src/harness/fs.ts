import * as fs from "fs";
import * as path from "path";
import * as tl from "azure-pipelines-task-lib/task";
import binaryExtensions from "binary-extensions";
import { getFileExtension } from "../utils";
import { FileMetadata } from "./types";
import log from "../log";

function getWorkspaceRoot(): string {
  return tl.getVariable("System.DefaultWorkingDirectory") || process.cwd();
}

function resolveSafePath(userPath: string): string {
  const root = path.resolve(getWorkspaceRoot());
  const resolved = path.resolve(root, userPath);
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
    output.push(`\n[Pagination notice: Showing lines ${start}-${end} of ${totalLines}. Use startLine=${end + 1} to read subsequent lines.]`);
  }

  return output.join("\n");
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

export async function listDirectory(dirPath: string = ".", maxDepth: number = 2): Promise<string> {
  try {
    const fullPath = resolveSafePath(dirPath);
    if (!fs.existsSync(fullPath)) {
      return `Error: Directory '${dirPath}' does not exist.`;
    }

    const stat = fs.statSync(fullPath);
    if (!stat.isDirectory()) {
      return `Error: '${dirPath}' is a file, not a directory.`;
    }

    const entries: string[] = [];
    function walk(currentDir: string, currentRelative: string, depth: number) {
      if (depth > maxDepth) return;
      const items = fs.readdirSync(currentDir, { withFileTypes: true });
      for (const item of items) {
        if (item.name === ".git" || item.name === "node_modules") continue;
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

    walk(fullPath, dirPath === "." ? "" : dirPath, 1);
    return entries.length > 0 ? entries.join("\n") : "Directory is empty.";
  } catch (err: any) {
    return `Error listing directory '${dirPath}': ${err.message}`;
  }
}
