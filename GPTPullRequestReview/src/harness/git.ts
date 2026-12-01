import { SimpleGitOptions, SimpleGit, simpleGit } from "simple-git";
import * as tl from "azure-pipelines-task-lib/task";
import binaryExtensions from "binary-extensions";
import { getFileExtension } from "../utils";
import { ChangedFile } from "./types";
import { matchesIgnorePattern } from "./tracker";
import log from "../log";

function getBaseDir(): string {
  return tl.getVariable("System.DefaultWorkingDirectory") || process.cwd();
}

const gitOptions: Partial<SimpleGitOptions> = {
  baseDir: getBaseDir(),
  binary: "git",
  unsafe: {
    allowUnsafePager: true,
  },
};

export const git: SimpleGit = simpleGit(gitOptions);

let isInitialized = false;
let initPromise: Promise<void> | null = null;

export async function initGit(): Promise<void> {
  if (isInitialized) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      process.env.GIT_PAGER = "cat";
      await git.addConfig("core.quotepath", "false");
      log.info("Fetching target git branches...");
      await git.fetch();
      isInitialized = true;
    } catch (err: any) {
      log.warn(`Warning during git initialization: ${err.message}`);
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

export async function getCurrentCommit(): Promise<string> {
  await initGit();
  const hash = await git.revparse(["HEAD"]);
  return hash.trim();
}

export async function isCommitReachable(commit: string): Promise<boolean> {
  await initGit();
  const trimmed = (commit || "").trim();
  if (!trimmed || trimmed.startsWith("-") || !/^[0-9a-fA-F]+$/.test(trimmed)) {
    return false;
  }
  try {
    await git.raw(["cat-file", "-e", `${trimmed}^{commit}`]);
    return true;
  } catch {
    try {
      log.info(`Attempting to fetch previous commit ${trimmed}...`);
      await git.fetch(["origin", trimmed]);
      await git.raw(["cat-file", "-e", `${trimmed}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  }
}

export async function getDiffRef(targetBranch: string): Promise<string> {
  try {
    const mergeBase = await git.raw(["merge-base", targetBranch, "HEAD"]);
    if (mergeBase.trim().length > 0) {
      return `${targetBranch}...HEAD`;
    }
  } catch {
    // Fall back to direct target branch comparison if merge-base is unavailable
  }
  return targetBranch;
}

export interface ParsedNameStatusEntry {
  status: "added" | "modified" | "deleted" | "renamed";
  oldPath?: string;
}

/**
 * Parses `git diff --name-status` output using tab splitting so filenames with spaces
 * and rename entries (`R100\told\tnew`) are preserved accurately.
 */
export function parseNameStatusOutput(rawStatus: string): Map<string, ParsedNameStatusEntry> {
  const statusMap = new Map<string, ParsedNameStatusEntry>();

  for (const rawLine of rawStatus.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;

    const parts = line.split("\t");
    if (parts.length < 2) continue;

    const code = parts[0].trim().charAt(0).toUpperCase();
    let status: "added" | "modified" | "deleted" | "renamed" = "modified";
    let filePath = parts[1];
    let oldPath: string | undefined;

    if (code === "A") {
      status = "added";
    } else if (code === "D") {
      status = "deleted";
    } else if (code === "R" || code === "C") {
      status = code === "R" ? "renamed" : "added";
      if (parts.length >= 3) {
        oldPath = parts[1];
        filePath = parts[2];
      }
    } else {
      status = "modified";
    }

    if (filePath) {
      statusMap.set(filePath, { status, oldPath });
    }
  }

  return statusMap;
}

export interface ParsedNumstatEntry {
  additions: number;
  deletions: number;
  binary: boolean;
}

function normalizeGitRenamePath(rawPath: string): string {
  // Handle git numstat rename syntax like "src/{old => new}/file.ts" or "old.ts => new.ts"
  if (!rawPath.includes(" => ")) {
    return rawPath;
  }
  const braceMatch = rawPath.match(/^(.*)\{([^{}]*?) => ([^{}]*?)\}(.*)$/);
  if (braceMatch) {
    const [, prefix, , newPart, suffix] = braceMatch;
    return `${prefix}${newPart}${suffix}`.replace(/\/+/g, "/").replace(/^\/+/, "");
  }
  const arrowIdx = rawPath.lastIndexOf(" => ");
  if (arrowIdx !== -1) {
    return rawPath.substring(arrowIdx + 4).trim();
  }
  return rawPath;
}

/**
 * Parses `git diff --numstat` output into per-file addition/deletion/binary stats.
 */
export function parseNumstatOutput(rawNumstat: string): Map<string, ParsedNumstatEntry> {
  const statsMap = new Map<string, ParsedNumstatEntry>();

  for (const rawLine of rawNumstat.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;

    const parts = line.split("\t");
    if (parts.length < 3) continue;

    const addStr = parts[0].trim();
    const delStr = parts[1].trim();
    const isBinary = addStr === "-" && delStr === "-";
    const additions = addStr === "-" ? 0 : parseInt(addStr, 10) || 0;
    const deletions = delStr === "-" ? 0 : parseInt(delStr, 10) || 0;
    const filePath = normalizeGitRenamePath(parts.slice(2).join("\t"));

    if (filePath) {
      statsMap.set(filePath, { additions, deletions, binary: isBinary });
    }
  }

  return statsMap;
}

async function listFilesForDiffRef(diffRef: string): Promise<ChangedFile[]> {
  const [rawStatus, rawNumstat] = await Promise.all([
    git.diff([diffRef, "--name-status"]),
    git.diff([diffRef, "--numstat"]),
  ]);

  const statusMap = parseNameStatusOutput(rawStatus);
  const numstatMap = parseNumstatOutput(rawNumstat);

  const allPaths = new Set<string>([...statusMap.keys(), ...numstatMap.keys()]);
  const result: ChangedFile[] = [];

  for (const filePath of allPaths) {
    const statusEntry = statusMap.get(filePath);
    const statEntry = numstatMap.get(filePath);
    const ext = getFileExtension(filePath);
    const isBinary = Boolean(statEntry?.binary) || binaryExtensions.includes(ext.toLowerCase());

    result.push({
      path: filePath,
      status: statusEntry?.status ?? "modified",
      additions: statEntry?.additions ?? 0,
      deletions: statEntry?.deletions ?? 0,
      binary: isBinary,
    });
  }

  return result;
}

export async function listIncrementalChangedFiles(
  previousCommit: string
): Promise<ChangedFile[]> {
  await initGit();
  const diffRef = `${previousCommit}..HEAD`;
  log.info(`Computing incremental diff for '${diffRef}'...`);

  const result = await listFilesForDiffRef(diffRef);
  log.verbose(`Detected ${result.length} incremental changed file(s) since ${previousCommit}.`);
  return result;
}

export async function listChangedFiles(targetBranch: string): Promise<ChangedFile[]> {
  await initGit();
  const diffRef = await getDiffRef(targetBranch);
  log.verbose(`Using diff ref '${diffRef}' to list changed files.`);

  const result = await listFilesForDiffRef(diffRef);
  log.verbose(`Detected ${result.length} changed files.`);
  return result;
}

/**
 * Annotates unified git diff hunks with explicit `[OLD | NEW]` line numbers on every line
 * so models do not have to mentally count offsets from `@@` headers.
 */
export function annotateUnifiedDiff(rawDiff: string): string {
  if (!rawDiff || !rawDiff.includes("@@ ")) {
    return rawDiff;
  }

  const lines = rawDiff.split(/\r?\n/);
  const output: string[] = [
    '[OLD | NEW] Line numbers: use NEW for side="right", OLD for side="left".',
  ];

  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;
  const padWidth = 4;

  for (const line of lines) {
    const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) {
      inHunk = true;
      oldLine = parseInt(hunkMatch[1], 10);
      newLine = parseInt(hunkMatch[2], 10);
      output.push(line);
      continue;
    }

    if (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("new file mode ") ||
      line.startsWith("deleted file mode ") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("Binary files ")
    ) {
      inHunk = false;
      output.push(line);
      continue;
    }

    if (!inHunk) {
      output.push(line);
      continue;
    }

    if (line.startsWith("\\ No newline at end of file")) {
      output.push(line);
      continue;
    }

    const prefix = line.charAt(0);
    if (prefix === "+") {
      const oldStr = " ".repeat(padWidth);
      const newStr = String(newLine).padStart(padWidth, " ");
      output.push(`${oldStr} | ${newStr} | ${line}`);
      newLine++;
    } else if (prefix === "-") {
      const oldStr = String(oldLine).padStart(padWidth, " ");
      const newStr = " ".repeat(padWidth);
      output.push(`${oldStr} | ${newStr} | ${line}`);
      oldLine++;
    } else if (prefix === " " || line === "") {
      const oldStr = String(oldLine).padStart(padWidth, " ");
      const newStr = String(newLine).padStart(padWidth, " ");
      output.push(`${oldStr} | ${newStr} | ${line === "" ? " " : line}`);
      oldLine++;
      newLine++;
    } else {
      output.push(line);
    }
  }

  return output.join("\n");
}

function isValidGitRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("..") || /\s/.test(trimmed)) {
    return false;
  }
  return /^[A-Za-z0-9._\/-]+$/.test(trimmed);
}

export interface GetDiffOptions {
  baseCommit?: string;
  contextLines?: number;
  maxLength?: number;
  annotate?: boolean;
}

export async function getDiff(
  targetBranch: string,
  filePath?: string,
  options: GetDiffOptions = {}
): Promise<string> {
  await initGit();

  let diffRef: string;
  if (options.baseCommit) {
    if (!isValidGitRef(options.baseCommit)) {
      return `Error: Invalid git commit or ref '${options.baseCommit}'.`;
    }
    diffRef = `${options.baseCommit.trim()}..HEAD`;
  } else {
    diffRef = await getDiffRef(targetBranch);
  }

  const contextLines = Math.min(Math.max(options.contextLines ?? 8, 1), 30);
  const args = [`-U${contextLines}`, diffRef];
  if (filePath) {
    args.push("--", filePath);
  }

  const rawDiff = await git.diff(args);
  if (rawDiff.length === 0) {
    return "No diff found for the specified target.";
  }

  const formatted = options.annotate === false ? rawDiff : annotateUnifiedDiff(rawDiff);

  const maxLength = options.maxLength ?? 30000;
  if (formatted.length > maxLength) {
    const truncated = formatted.substring(0, maxLength);
    return `${truncated}\n\n[Diff truncated: showing first ${maxLength} characters. Use get_diff(filePath) or read_file to inspect specific files.]`;
  }

  return formatted;
}

export interface PreloadedDiffsResult {
  diffText: string;
  includedFiles: string[];
  omittedFiles: string[];
}

export async function getPreloadedDiffs(
  targetBranch: string,
  filePaths: string[],
  options: {
    baseCommit?: string;
    contextLines?: number;
    maxTotalChars?: number;
    maxPerFileChars?: number;
  } = {}
): Promise<PreloadedDiffsResult> {
  const maxTotalChars = options.maxTotalChars ?? 45000;
  const maxPerFileChars = options.maxPerFileChars ?? 15000;

  const includedFiles: string[] = [];
  const omittedFiles: string[] = [];
  const chunks: string[] = [];
  let totalChars = 0;

  for (const filePath of filePaths) {
    try {
      const diff = await getDiff(targetBranch, filePath, {
        baseCommit: options.baseCommit,
        contextLines: options.contextLines,
        maxLength: maxPerFileChars + 1,
        annotate: true,
      });

      if (diff === "No diff found for the specified target.") {
        continue;
      }

      if (diff.length > maxPerFileChars || totalChars + diff.length > maxTotalChars) {
        omittedFiles.push(filePath);
        continue;
      }

      const section = `#### Diff: ${filePath}\n\`\`\`diff\n${diff}\n\`\`\``;
      chunks.push(section);
      includedFiles.push(filePath);
      totalChars += section.length;
    } catch {
      omittedFiles.push(filePath);
    }
  }

  return {
    diffText: chunks.join("\n\n"),
    includedFiles,
    omittedFiles,
  };
}

export interface SearchOptions {
  caseSensitive?: boolean;
  literal?: boolean;
  contextLines?: number;
}

export async function searchInFiles(
  query: string,
  filePattern?: string,
  maxResults: number = 30,
  options: SearchOptions = {}
): Promise<string> {
  await initGit();
  if (!query || query.trim().length === 0) {
    return "Error: Search query must be non-empty.";
  }

  const args = ["grep", "-I", "-n"];
  if (!options.caseSensitive) {
    args.push("-i");
  }
  args.push(options.literal ? "-F" : "-E");

  if (options.contextLines && options.contextLines > 0) {
    const ctx = Math.min(Math.max(Math.floor(options.contextLines), 0), 5);
    args.push("-C", String(ctx));
  }

  args.push("-e", query);
  if (filePattern) {
    args.push("--", filePattern);
  }

  try {
    const raw = await git.raw(args);
    const lines = raw.trim().split(/\r?\n/).filter((l) => l.length > 0);
    if (lines.length === 0) {
      return `No matches found for query: '${query}'.`;
    }

    const cappedLimit = Math.min(Math.max(maxResults, 1), 200);
    const truncated = lines.slice(0, cappedLimit);
    let result = truncated.join("\n");

    if (lines.length > cappedLimit) {
      const uniqueFiles = new Set(
        lines
          .filter((l) => l !== "--")
          .map((l) => l.split(/[:-]/)[0])
          .filter(Boolean)
      );
      result += `\n\n[Search truncated: showing first ${cappedLimit} of ${lines.length} lines across ${uniqueFiles.size} file(s). Refine query or filePattern.]`;
    }
    return result;
  } catch (err: any) {
    // git grep returns exit code 1 if no matches found
    if (err.message && (err.message.includes("exit code 1") || err.exitCode === 1)) {
      return `No matches found for query: '${query}'.`;
    }
    return `Error executing search for '${query}': ${err.message}`;
  }
}

export async function findFiles(pattern?: string, maxResults: number = 100): Promise<string> {
  await initGit();
  try {
    const raw = await git.raw(["ls-files"]);
    let files = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (pattern && pattern.trim().length > 0) {
      const cleanPattern = pattern.trim();
      const lowerPattern = cleanPattern.toLowerCase();
      files = files.filter(
        (f) => matchesIgnorePattern(f, cleanPattern) || f.toLowerCase().includes(lowerPattern)
      );
    }

    files.sort();
    if (files.length === 0) {
      return pattern
        ? `No tracked files matched pattern '${pattern}'.`
        : "No tracked files found in repository.";
    }

    const limit = Math.min(Math.max(maxResults, 1), 500);
    const sliced = files.slice(0, limit);
    let result = sliced.join("\n");
    if (files.length > limit) {
      result += `\n\n[Truncated: showing first ${limit} of ${files.length} matching files. Narrow 'pattern' to see more.]`;
    }
    return result;
  } catch (err: any) {
    return `Error listing repository files: ${err.message}`;
  }
}

export async function getCommitLog(
  targetBranch: string,
  maxCount: number = 10,
  filePath?: string
): Promise<string> {
  await initGit();
  const count = Math.min(Math.max(maxCount, 1), 50);
  const logArgs = [
    `${targetBranch}..HEAD`,
    `-n`,
    `${count}`,
    `--pretty=format:%h | %an | %ad | %s`,
    `--date=short`,
  ];
  if (filePath) {
    logArgs.push("--", filePath);
  }

  try {
    const raw = await git.raw(["log", ...logArgs]);
    return raw.trim().length > 0 ? raw : "No commit history found in the PR range.";
  } catch (err: any) {
    return `Unable to fetch commit log: ${err.message}`;
  }
}

export async function getFileAtCommit(filePath: string, commitOrRef: string): Promise<string> {
  await initGit();
  if (!commitOrRef || commitOrRef.startsWith("-")) {
    return `Error: Invalid git ref name '${commitOrRef}'.`;
  }
  try {
    const cleanPath = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
    const content = await git.show([`${commitOrRef}:${cleanPath}`]);
    const MAX_CONTENT_LENGTH = 30000;
    if (content.length > MAX_CONTENT_LENGTH) {
      return `${content.substring(0, MAX_CONTENT_LENGTH)}\n\n[File content truncated at ${MAX_CONTENT_LENGTH} characters]`;
    }
    return content;
  } catch (err: any) {
    return `Error reading file at ref '${commitOrRef}': ${err.message}`;
  }
}
