import OpenAI from "openai";
import { listChangedFiles, getDiff, getCommitLog, getFileAtCommit, searchInFiles } from "../harness/git";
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
        "Search repository code for regex or text patterns (git grep) to find function usages, callers, or symbol definitions across the codebase.",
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
            description: "Maximum number of matching lines to return (default: 30).",
          },
        },
        required: ["query"],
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
        "Retrieve git unified diff for either the entire Pull Request or for a specific file.",
      parameters: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description:
              "Optional relative path of a specific file to get diff for. If omitted, diff for the whole PR is returned.",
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
        "Mark a file as reviewed in the persistent tracker. Records key notes for the final review summary and triggers context pruning.",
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
      name: "add_pr_comment",
      description:
        "Stage an overall Pull Request level comment (general summary, architectural review, or high-level observations).",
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
              "Severity level ('critical' for blocker/security/crashes, 'warning' for risks/bugs, 'suggestion' for best practices, 'info' for notes).",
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
        "Stage a file-level review comment for general issues or observations affecting an entire file.",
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
              "Severity level ('critical' for blocker/security, 'warning' for bugs, 'suggestion' for tips, 'info' for notes).",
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
        "Stage a precise line-level review comment targeting a specific line of code in a modified file.",
      parameters: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description: "Relative path of the file.",
          },
          lineNumber: {
            type: "integer",
            description: "1-indexed line number in the current version of the file.",
          },
          content: {
            type: "string",
            description: "The review comment explaining the defect, risk, and suggested fix.",
          },
          side: {
            type: "string",
            enum: ["right", "left"],
            description:
              "'right' for added/modified code (default), or 'left' for deleted code in base version.",
          },
          severity: {
            type: "string",
            enum: ["critical", "warning", "suggestion", "info"],
            description:
              "Severity level ('critical' for security/crash/bug, 'warning' for risk, 'suggestion' for tip, 'info' for note).",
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
        "Signal that the review is complete and finalize the review findings with an executive summary. Requires all changed files to be evaluated unless force=true.",
      parameters: {
        type: "object",
        properties: {
          summary: {
            type: "string",
            description:
              "Comprehensive summary of the Pull Request review, overall verdict, risk assessment, and key findings.",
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
              "Set to true if any critical bugs, security vulnerabilities, or blocking defects were discovered.",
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

export interface ToolExecutionContext {
  targetBranch: string;
  commentStore: CommentStore;
  tracker: ReviewProgressTracker;
  maxFileReadLines: number;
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
          parsedArgs.maxResults ?? 30
        );
      }

      case "list_changed_files": {
        const files = await listChangedFiles(context.targetBranch);
        return JSON.stringify(files, null, 2);
      }

      case "get_diff": {
        return await getDiff(context.targetBranch, parsedArgs.filePath);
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
        return await listDirectory(parsedArgs.directoryPath || ".");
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

      case "add_pr_comment": {
        return context.commentStore.addPrComment(parsedArgs.content, parsedArgs.severity);
      }

      case "add_file_comment": {
        return context.commentStore.addFileComment(
          parsedArgs.filePath,
          parsedArgs.content,
          parsedArgs.severity
        );
      }

      case "add_line_comment": {
        return context.commentStore.addLineComment(
          parsedArgs.filePath,
          parsedArgs.lineNumber,
          parsedArgs.content,
          parsedArgs.side ?? "right",
          parsedArgs.severity
        );
      }

      case "finish_review": {
        const pendingFiles = context.tracker.getPendingFiles();
        if (pendingFiles.length > 0 && !parsedArgs.force) {
          const pendingList = pendingFiles.map((f) => f.path).join(", ");
          return `Cannot finalize review: ${pendingFiles.length} changed file(s) have not been reviewed yet: [${pendingList}]. Please review or skip them using 'mark_file_reviewed' or 'skip_file_review'. If you intentionally wish to stop now, call 'finish_review' with force: true.`;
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
