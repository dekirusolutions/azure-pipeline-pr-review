import OpenAI from "openai";
import {
  listChangedFiles,
  getDiff,
  getCommitLog,
  getFileAtCommit,
  searchInFiles,
  findFiles,
} from "../harness/git";
import { readFileLines, getFileMetadata, listDirectory } from "../harness/fs";
import { CommentStore } from "../harness/comments";
import { ReviewProgressTracker } from "../harness/tracker";
import log from "../log";

export const AGENT_TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "search_in_files",
      description:
        "Search repository code (git grep) to find function usages, callers, implementations, or symbol definitions across the codebase.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search string or regular expression.",
          },
          filePattern: {
            type: "string",
            description: "Optional file glob filter (e.g. '*.ts', '*.cs', 'src/**').",
          },
          maxResults: {
            type: "integer",
            description: "Maximum number of matching lines to return (default: 30, max: 200).",
          },
          caseSensitive: {
            type: "boolean",
            description: "Set true for case-sensitive search (default: false).",
          },
          literal: {
            type: "boolean",
            description: "Set true for literal fixed-string matching instead of regex (default: false).",
          },
          contextLines: {
            type: "integer",
            description: "Optional number of surrounding context lines around each match (0-5).",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_files",
      description:
        "Find tracked files in the repository by glob or path substring (backed by git ls-files). Useful for locating related tests, interfaces, or callers across nested directories.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Optional glob or substring filter (e.g. '*.test.ts', 'auth', 'src/**/controller*').",
          },
          maxResults: {
            type: "integer",
            description: "Maximum number of paths to return (default: 100, max: 500).",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_changed_files",
      description:
        "List all files modified, added, deleted, or renamed in this Pull Request, including addition/deletion stats and binary flags.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_diff",
      description:
        "Retrieve line-numbered unified git diff (`[OLD | NEW]`) for the entire Pull Request or for a specific file.",
      parameters: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description:
              "Optional relative path of a specific file to get diff for. If omitted, diff for the whole PR is returned.",
          },
          scope: {
            type: "string",
            enum: ["incremental", "pr"],
            description:
              "In incremental reviews, 'incremental' (default) diffs since the last reviewed commit, while 'pr' diffs the full PR against targetBranch.",
          },
          contextLines: {
            type: "integer",
            description: "Number of surrounding unchanged context lines to show (default: configured, 1-30).",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read file contents with 1-indexed line numbers (e.g. '  42 | code'). Can read entire files or slices with pagination.",
      parameters: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description: "Relative file path within repository.",
          },
          startLine: {
            type: "integer",
            description: "1-indexed starting line number (default: 1).",
          },
          endLine: {
            type: "integer",
            description:
              "1-indexed ending line number (inclusive). If omitted, reads up to the safety limit.",
          },
        },
        required: ["filePath"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_file_metadata",
      description:
        "Get metadata for a file, including total size in bytes, total line count, and whether it is binary.",
      parameters: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description: "Relative file path within repository.",
          },
        },
        required: ["filePath"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_directory",
      description:
        "List files and subdirectories in the repository to understand directory layout or project structure.",
      parameters: {
        type: "object",
        properties: {
          directoryPath: {
            type: "string",
            description: "Relative directory path (use '.' for repository root).",
          },
          maxDepth: {
            type: "integer",
            description: "Maximum traversal depth (default: 3, range: 1-5).",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_commit_log",
      description:
        "Retrieve commit messages, authors, and hashes included in this Pull Request.",
      parameters: {
        type: "object",
        properties: {
          maxCount: {
            type: "integer",
            description: "Maximum number of commits to retrieve (default: 10, max: 50).",
          },
          filePath: {
            type: "string",
            description: "Optional file path to filter commits for.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_file_at_commit",
      description:
        "Inspect the content of a file at a specific git ref or base branch (e.g. target branch or previous commit).",
      parameters: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description: "Relative file path.",
          },
          commitOrRef: {
            type: "string",
            description: "Git commit hash, tag, or branch name (e.g. target branch name).",
          },
        },
        required: ["filePath", "commitOrRef"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "mark_file_reviewed",
      description:
        "Mark a file as reviewed in the progress tracker and record key findings.",
      parameters: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description: "Relative path of the reviewed file.",
          },
          notes: {
            type: "string",
            description:
              "Brief summary note of key changes, observations, or verified behaviors in this file.",
          },
        },
        required: ["filePath"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "skip_file_review",
      description:
        "Mark a file as skipped from in-depth review (e.g. lockfiles, generated assets, trivial docs).",
      parameters: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description: "Relative path of the file to skip.",
          },
          reason: {
            type: "string",
            description: "Reason for skipping (e.g. 'lockfile', 'autogenerated schema').",
          },
        },
        required: ["filePath"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_review_status",
      description:
        "Check persistent review progress, listing unreviewed pending files, reviewed files with notes, and comment counts.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_staged_comments",
      description:
        "List all currently staged review comments with their IDs, file paths, line numbers, severities, and confidence scores so you can verify, refine, or remove false positives.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_comment",
      description:
        "Update an existing staged review comment (e.g. refine explanation, fix line range, adjust severity or confidence) after gathering more context.",
      parameters: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: "The ID of the staged comment to update.",
          },
          content: {
            type: "string",
            description: "Updated markdown comment content.",
          },
          severity: {
            type: "string",
            enum: ["critical", "warning", "suggestion", "info"],
            description: "Updated severity level.",
          },
          lineNumber: {
            type: "integer",
            description: "Updated 1-indexed start line number (for line comments).",
          },
          endLineNumber: {
            type: "integer",
            description: "Updated 1-indexed end line number (for multi-line comments).",
          },
          confidence: {
            type: "number",
            description: "Updated confidence score from 0.0 to 1.0.",
          },
        },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "remove_comment",
      description:
        "Remove a staged comment if subsequent investigation shows it was a false positive, duplicate, or low-value nitpick.",
      parameters: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: "The ID of the staged comment to remove.",
          },
          reason: {
            type: "string",
            description: "Brief reason for removing the comment.",
          },
        },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_pr_comment",
      description:
        "Stage a distinct Pull Request level comment for a cross-file or architectural defect. Do NOT use this to duplicate the final finish_review summary.",
      parameters: {
        type: "object",
        properties: {
          content: {
            type: "string",
            description: "The markdown review comment content.",
          },
          severity: {
            type: "string",
            enum: ["critical", "warning", "suggestion", "info"],
            description:
              "Severity level ('critical' for blocker/security/crashes, 'warning' for risks/bugs, 'suggestion' for concrete improvements, 'info' for notes).",
          },
          confidence: {
            type: "number",
            description: "Confidence score from 0.0 to 1.0 that this is a real, actionable defect.",
          },
        },
        required: ["content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_file_comment",
      description:
        "Stage a file-level review comment for verified issues affecting an entire file.",
      parameters: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description: "Relative path of the modified file.",
          },
          content: {
            type: "string",
            description: "The markdown review comment content.",
          },
          severity: {
            type: "string",
            enum: ["critical", "warning", "suggestion", "info"],
            description:
              "Severity level ('critical' for blocker/security, 'warning' for bugs, 'suggestion' for concrete improvements, 'info' for notes).",
          },
          confidence: {
            type: "number",
            description: "Confidence score from 0.0 to 1.0 that this is a real, actionable issue.",
          },
        },
        required: ["filePath", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_line_comment",
      description:
        "Stage a precise line-level or multi-line review comment targeting verified defects. Supports Azure DevOps ```suggestion blocks when the suggested replacement exactly spans lineNumber..endLineNumber on side='right'.",
      parameters: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description: "Relative path of the file.",
          },
          lineNumber: {
            type: "integer",
            description: "1-indexed start line number (NEW line for side='right', OLD line for side='left').",
          },
          endLineNumber: {
            type: "integer",
            description: "Optional 1-indexed end line number (inclusive) for multi-line comments.",
          },
          content: {
            type: "string",
            description: "The review comment explaining the concrete failure scenario, evidence, and fix.",
          },
          side: {
            type: "string",
            enum: ["right", "left"],
            description:
              "'right' for current/modified code (default), or 'left' for deleted code in base version.",
          },
          severity: {
            type: "string",
            enum: ["critical", "warning", "suggestion", "info"],
            description:
              "Severity level ('critical' for security/crash/bug, 'warning' for risk, 'suggestion' for concrete improvement, 'info' for note).",
          },
          confidence: {
            type: "number",
            description: "Confidence score from 0.0 to 1.0 that this is a verified defect.",
          },
        },
        required: ["filePath", "lineNumber", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "finish_review",
      description:
        "Signal that the review is complete and finalize the review findings with an executive summary.",
      parameters: {
        type: "object",
        properties: {
          summary: {
            type: "string",
            description:
              "Concise, high-signal summary of the Pull Request review, overall verdict, risk assessment, and verified findings.",
          },
          verdict: {
            type: "string",
            enum: ["approve", "needs_work", "reject"],
            description:
              "Overall verdict: 'approve' (clean code), 'needs_work' (warnings or improvements needed), 'reject' (critical defects or security flaws found).",
          },
          hasCriticalIssues: {
            type: "boolean",
            description:
              "Set to true only if verified critical bugs, security vulnerabilities, or blocking defects were discovered.",
          },
          force: {
            type: "boolean",
            description:
              "Set to true to force finalization even if some changed files remain unreviewed.",
          },
        },
        required: ["summary"],
      },
    },
  },
];

export const READ_ONLY_TOOL_NAMES = new Set([
  "search_in_files",
  "find_files",
  "list_changed_files",
  "get_diff",
  "read_file",
  "get_file_metadata",
  "list_directory",
  "get_commit_log",
  "get_file_at_commit",
  "get_review_status",
  "list_staged_comments",
]);

const JUDGE_TOOL_NAMES = new Set([
  "read_file",
  "search_in_files",
  "get_diff",
  "get_file_at_commit",
  "find_files",
]);

export const JUDGE_READ_ONLY_TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = AGENT_TOOLS.filter(
  (t) => t.type === "function" && JUDGE_TOOL_NAMES.has(t.function.name)
);

const TRACKER_CEREMONY_TOOLS = new Set([
  "mark_file_reviewed",
  "skip_file_review",
  "get_review_status",
]);

export const SPECIALIST_TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = AGENT_TOOLS.filter(
  (t) => t.type === "function" && !TRACKER_CEREMONY_TOOLS.has(t.function.name)
);

export interface ToolExecutionContext {
  targetBranch: string;
  commentStore: CommentStore;
  tracker: ReviewProgressTracker;
  maxFileReadLines: number;
  previousCommit?: string;
  diffContextLines?: number;
  allowPartialFinish?: boolean;
}

export async function executeToolCall(
  name: string,
  rawArgs: string,
  context: ToolExecutionContext
): Promise<string> {
  log.verbose(`Agent invoking tool: ${name} with args: ${rawArgs}`);

  let parsedArgs: any = {};
  try {
    parsedArgs = rawArgs ? JSON.parse(rawArgs) : {};
  } catch (err: any) {
    return `Error parsing JSON arguments for tool '${name}': ${err.message}`;
  }

  try {
    switch (name) {
      case "search_in_files": {
        return await searchInFiles(
          parsedArgs.query,
          parsedArgs.filePattern,
          parsedArgs.maxResults ?? 30,
          {
            caseSensitive: parsedArgs.caseSensitive,
            literal: parsedArgs.literal,
            contextLines: parsedArgs.contextLines,
          }
        );
      }

      case "find_files": {
        return await findFiles(parsedArgs.pattern, parsedArgs.maxResults ?? 100);
      }

      case "list_changed_files": {
        const files = await listChangedFiles(context.targetBranch);
        return JSON.stringify(files, null, 2);
      }

      case "get_diff": {
        const useIncrementalBase =
          Boolean(context.previousCommit) && parsedArgs.scope !== "pr";
        return await getDiff(context.targetBranch, parsedArgs.filePath, {
          baseCommit: useIncrementalBase ? context.previousCommit : undefined,
          contextLines: parsedArgs.contextLines ?? context.diffContextLines ?? 8,
        });
      }

      case "read_file": {
        return await readFileLines(
          parsedArgs.filePath,
          parsedArgs.startLine,
          parsedArgs.endLine,
          context.maxFileReadLines
        );
      }

      case "get_file_metadata": {
        const meta = await getFileMetadata(parsedArgs.filePath);
        return typeof meta === "string" ? meta : JSON.stringify(meta, null, 2);
      }

      case "list_directory": {
        return await listDirectory(
          parsedArgs.directoryPath || ".",
          parsedArgs.maxDepth ?? 3
        );
      }

      case "get_commit_log": {
        return await getCommitLog(
          context.targetBranch,
          parsedArgs.maxCount ?? 10,
          parsedArgs.filePath
        );
      }

      case "get_file_at_commit": {
        return await getFileAtCommit(parsedArgs.filePath, parsedArgs.commitOrRef);
      }

      case "mark_file_reviewed": {
        return context.tracker.markReviewed(parsedArgs.filePath, parsedArgs.notes);
      }

      case "skip_file_review": {
        return context.tracker.markSkipped(parsedArgs.filePath, parsedArgs.reason);
      }

      case "get_review_status": {
        return context.tracker.getStatusReport();
      }

      case "list_staged_comments": {
        return context.commentStore.formatCommentsForReview();
      }

      case "update_comment": {
        return context.commentStore.updateComment(parsedArgs.id, {
          content: parsedArgs.content,
          severity: parsedArgs.severity,
          lineNumber: parsedArgs.lineNumber,
          endLineNumber: parsedArgs.endLineNumber,
          confidence: parsedArgs.confidence,
        });
      }

      case "remove_comment": {
        return context.commentStore.removeComment(parsedArgs.id, parsedArgs.reason);
      }

      case "add_pr_comment": {
        return context.commentStore.addPrComment(
          parsedArgs.content,
          parsedArgs.severity,
          parsedArgs.confidence
        );
      }

      case "add_file_comment": {
        return context.commentStore.addFileComment(
          parsedArgs.filePath,
          parsedArgs.content,
          parsedArgs.severity,
          parsedArgs.confidence
        );
      }

      case "add_line_comment": {
        return context.commentStore.addLineComment(
          parsedArgs.filePath,
          parsedArgs.lineNumber,
          parsedArgs.content,
          parsedArgs.side ?? "right",
          parsedArgs.severity,
          parsedArgs.endLineNumber,
          parsedArgs.confidence
        );
      }

      case "finish_review": {
        const pendingFiles = context.tracker.getPendingFiles();
        if (pendingFiles.length > 0 && !parsedArgs.force && !context.allowPartialFinish) {
          const pendingList = pendingFiles.map((f) => f.path).join(", ");
          return `Cannot finalize review: ${pendingFiles.length} changed file(s) have not been reviewed yet: [${pendingList}]. Please mark or skip them using 'mark_file_reviewed' or 'skip_file_review', or pass force: true if you intentionally investigated by risk.`;
        }

        context.commentStore.markFinished(
          parsedArgs.summary,
          parsedArgs.verdict,
          parsedArgs.hasCriticalIssues
        );
        return "Review successfully completed and summary recorded.";
      }

      default:
        return `Unknown tool name: '${name}'. Please choose from available tools.`;
    }
  } catch (err: any) {
    log.warn(`Tool execution error in '${name}': ${err.message}`);
    return `Error executing tool '${name}': ${err.message}`;
  }
}
