import { SimpleGitOptions, SimpleGit, simpleGit } from "simple-git";
import * as tl from "azure-pipelines-task-lib/task";
import binaryExtensions from "binary-extensions";
import { getFileExtension } from "../utils";
import { ChangedFile } from "./types";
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

export async function initGit(): Promise<void> {
  if (isInitialized) return;
  try {
    process.env.GIT_PAGER = "cat";
    await git.addConfig("core.quotepath", "false");
    log.info("Fetching target git branches...");
    await git.fetch();
    isInitialized = true;
  } catch (err: any) {
    log.warn(`Warning during git initialization: ${err.message}`);
  }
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

export async function listIncrementalChangedFiles(
  previousCommit: string
): Promise<ChangedFile[]> {
  await initGit();
  const diffRef = `${previousCommit}..HEAD`;
  log.info(`Computing incremental diff for '${diffRef}'...`);

  const summary = await git.diffSummary([diffRef]);
  const rawStatus = await git.diff([diffRef, "--name-status"]);
  const statusMap = new Map<string, "added" | "modified" | "deleted" | "renamed">();

  for (const line of rawStatus.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2) {
      const code = parts[0].charAt(0).toUpperCase();
      const path = parts[parts.length - 1];
      let status: "added" | "modified" | "deleted" | "renamed" = "modified";
      if (code === "A") status = "added";
      else if (code === "D") status = "deleted";
      else if (code === "R") status = "renamed";
      else status = "modified";
      statusMap.set(path, status);
    }
  }

  const result: ChangedFile[] = summary.files.map((f) => {
    const ext = getFileExtension(f.file);
    const isBinary = f.binary || binaryExtensions.includes(ext.toLowerCase());
    const status = statusMap.get(f.file) ?? "modified";
    const additions = "insertions" in f ? (f as any).insertions : 0;
    const deletions = "deletions" in f ? (f as any).deletions : 0;
    return {
      path: f.file,
      status,
      additions,
      deletions,
      binary: isBinary,
    };
  });

  log.verbose(`Detected ${result.length} incremental changed file(s) since ${previousCommit}.`);
  return result;
}


export async function listChangedFiles(targetBranch: string): Promise<ChangedFile[]> {
  await initGit();
  const diffRef = await getDiffRef(targetBranch);
  log.verbose(`Using diff ref '${diffRef}' to list changed files.`);

  // Get detailed diff summary with insertions and deletions
  const summary = await git.diffSummary([diffRef]);

  // Also get name-status to distinguish Added, Modified, Deleted, Renamed
  const rawStatus = await git.diff([diffRef, "--name-status"]);
  const statusMap = new Map<string, "added" | "modified" | "deleted" | "renamed">();

  for (const line of rawStatus.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2) {
      const code = parts[0].charAt(0).toUpperCase();
      const path = parts[parts.length - 1];
      let status: "added" | "modified" | "deleted" | "renamed" = "modified";
      if (code === "A") status = "added";
      else if (code === "D") status = "deleted";
      else if (code === "R") status = "renamed";
      else status = "modified";
      statusMap.set(path, status);
    }
  }

  const result: ChangedFile[] = summary.files.map((f) => {
    const ext = getFileExtension(f.file);
    const isBinary = f.binary || binaryExtensions.includes(ext.toLowerCase());
    const status = statusMap.get(f.file) ?? "modified";
    const additions = "insertions" in f ? (f as any).insertions : 0;
    const deletions = "deletions" in f ? (f as any).deletions : 0;
    return {
      path: f.file,
      status,
      additions,
      deletions,
      binary: isBinary,
    };
  });

  log.verbose(`Detected ${result.length} changed files.`);
  return result;
}

export async function getDiff(targetBranch: string, filePath?: string): Promise<string> {
  await initGit();
  const diffRef = await getDiffRef(targetBranch);
  const args = [diffRef];
  if (filePath) {
    args.push("--", filePath);
  }
  const diff = await git.diff(args);

  // Guard against massive diff outputs blowing up the LLM context
  const MAX_DIFF_LENGTH = 30000;
  if (diff.length > MAX_DIFF_LENGTH) {
    const truncated = diff.substring(0, MAX_DIFF_LENGTH);
    return `${truncated}\n\n[Diff truncated: showing first ${MAX_DIFF_LENGTH} characters. Use get_diff(filePath) or read_file to inspect specific files.]`;
  }

  return diff.length > 0 ? diff : "No diff found for the specified target.";
}

export async function searchInFiles(
  query: string,
  filePattern?: string,
  maxResults: number = 30
): Promise<string> {
  await initGit();
  const args = ["grep", "-I", "-n", "-i", "-E", "-e", query];
  if (filePattern) {
    args.push("--", filePattern);
  }
  try {
    const raw = await git.raw(args);
    const lines = raw.trim().split(/\r?\n/).filter((l) => l.length > 0);
    if (lines.length === 0) {
      return `No matches found for query: '${query}'.`;
    }
    const truncated = lines.slice(0, maxResults);
    let result = truncated.join("\n");
    if (lines.length > maxResults) {
      result += `\n\n[Search truncated: showing first ${maxResults} of ${lines.length} matches.]`;
    }
    return result;
  } catch (err: any) {
    // git grep returns exit code 1 if no matches found
    if (err.message && err.message.includes("exit code 1")) {
      return `No matches found for query: '${query}'.`;
    }
    return `Error executing search for '${query}': ${err.message}`;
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
  if (commitOrRef.startsWith("-")) {
    return `Error: Invalid git ref name '${commitOrRef}'.`;
  }
  try {
    const content = await git.show([`${commitOrRef}:${filePath}`]);
    const MAX_CONTENT_LENGTH = 30000;
    if (content.length > MAX_CONTENT_LENGTH) {
      return `${content.substring(0, MAX_CONTENT_LENGTH)}\n\n[File content truncated at ${MAX_CONTENT_LENGTH} characters]`;
    }
    return content;
  } catch (err: any) {
    return `Error reading file at ref '${commitOrRef}': ${err.message}`;
  }
}

