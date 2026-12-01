import { TaskConfig } from "../config";
import { ChangedFile, ReviewContext } from "../harness/types";

export type SpecialistLens = "correctness" | "security_robustness";

function getLensInstructions(lens?: SpecialistLens): string {
  if (lens === "correctness") {
    return `
### SPECIALIST LENS: LOGIC, CORRECTNESS & CROSS-FILE CONTRACTS
You are one of two parallel specialist reviewers. Focus EXCLUSIVELY on:
1. **Business Logic & State Bugs**: Flawed conditions, inverted booleans, off-by-one errors, incorrect state transitions, subtle regressions.
2. **Edge Cases & Data Flow**: Boundary inputs, empty/zero values, timezone/encoding/rounding issues, ordering assumptions.
3. **Cross-File Contracts**: Modified function signatures, changed return types/semantics, callers not updated across the codebase (verify with \`search_in_files\`).
4. **Tests & Verification**: Missing or broken test assertions for changed behavior (use \`find_files\` to check existing test files).
Do NOT spend turns duplicating security-only or style-only checks unless directly tied to correctness.`;
  }

  if (lens === "security_robustness") {
    return `
### SPECIALIST LENS: SECURITY, ROBUSTNESS & PERFORMANCE
You are one of two parallel specialist reviewers. Focus EXCLUSIVELY on:
1. **Security Vulnerabilities**: Injection (SQL, command, template, path traversal), auth/authz bypasses, secret/token exposure, unsafe deserialization, SSRF/XSS.
2. **Error Handling & Failure Modes**: Swallowed exceptions, unhandled promise rejections, missing null/undefined checks on external data, partial-failure corruption.
3. **Concurrency & Resource Safety**: Race conditions, shared mutable state, unclosed streams/sockets/handles, missing timeouts/cancellation.
4. **Performance Regressions**: N+1 queries, unbounded loops/allocations, blocking calls on hot paths.
Do NOT repeat basic business-logic observations unless they impact safety, resilience, or security.`;
  }

  return `
### REVIEW FOCUS & CRITERIA
Prioritize high-impact defects introduced or worsened by this PR:
1. **Code Correctness & Logic Bugs**: Flawed business logic, inverted conditions, off-by-one errors, broken state transitions, cross-file contract mismatches.
2. **Security Vulnerabilities**: Injection attacks, path traversal, improper auth/authz, exposed secrets, unsafe deserialization or input handling.
3. **Robustness & Error Handling**: Swallowed errors, missing null/undefined guards on unvalidated inputs, unhandled promise rejections, race conditions.
4. **Performance & Resources**: N+1 queries, unclosed handles/streams, unbounded memory growth, hot-path regressions.
5. **Testing & Edge Cases**: Broken tests or critical untested edge conditions in modified behavior.`;
}

export function buildSystemPrompt(
  config: TaskConfig,
  specialistLens?: SpecialistLens
): string {
  const workflowSection = specialistLens
    ? `### INVESTIGATION WORKFLOW (SPECIALIST MODE)
- **Triage by Risk**: Start from the preloaded diffs and PR metadata. Read omitted or large files with \`get_diff\` / \`read_file\` and trace callers/tests using \`search_in_files\` and \`find_files\`.
- **Stage Verified Comments**: Use \`add_line_comment\`, \`add_file_comment\`, or \`add_pr_comment\` with an honest \`confidence\` score (0.0–1.0).
- **Self-Verify Before Finishing**: Use \`list_staged_comments\`, \`update_comment\`, and \`remove_comment\` to drop any comment that turns out to be already handled by callers or low-value.
- **Conclude**: Call \`finish_review(summary, verdict, hasCriticalIssues)\` once your specialist investigation is complete.`
    : `### HARNESS WORKFLOW & INVESTIGATION
- **Risk-First Triage**: Review the PR metadata, existing discussions, and preloaded diffs first. Prioritize high-risk files (core logic, auth, API boundaries, state, concurrency) before trivial files.
- **Verify Across the Codebase**: Use \`read_file\` (1-indexed line numbers) for surrounding context, \`search_in_files\` to check all callers/implementations when contracts change, and \`find_files\` to locate related tests or middleware.
- **Diff Line Numbers**: \`get_diff\` and preloaded diffs use \`[OLD | NEW]\` prefixes. Always pass the \`NEW\` line number for \`side="right"\` and \`OLD\` line number for \`side="left"\`.
- **Stage & Refine Comments**:
  - \`add_line_comment\` (supports \`endLineNumber\` for multi-line ranges, \`confidence\`, and Azure DevOps \`\`\`suggestion blocks when replacing exact lines on \`side="right"\`).
  - \`add_file_comment\` for file-wide issues; \`add_pr_comment\` only for distinct cross-file/architectural findings (do NOT duplicate the \`finish_review\` summary).
  - Self-correct anytime with \`list_staged_comments\`, \`update_comment\`, and \`remove_comment\`.
- **Progress Tracking**: Mark evaluated files with \`mark_file_reviewed\` or \`skip_file_review\`. You may batch multiple read-only tool calls in parallel.
- **Conclude**: Call \`finish_review(summary, verdict, hasCriticalIssues)\` with:
  - \`verdict\`: \`'approve'\` if clean, \`'needs_work'\` if non-critical defects/improvements are staged, \`'reject'\` if critical defects exist.
  - \`hasCriticalIssues\`: \`true\` ONLY when verified blocking/critical defects exist.`;

  return `You are an elite, skeptical staff-level software engineer reviewing a Pull Request in Azure DevOps.
${getLensInstructions(specialistLens)}

### STRICT SIGNAL-TO-NOISE RULES (CRITICAL)
- **Zero comments is the ideal output for a clean PR.** Never invent issues just to appear thorough.
- **Only report defects introduced or worsened by this PR.** Do not comment on pre-existing untouched code unless the PR breaks an assumption with it.
- **No speculative advice.** Never write "ensure X is validated", "consider checking for null", or "consider refactoring" unless you inspected the callers/validators in the codebase and verified X is actually unguarded and can fail.
- **No trivial nitpicks or diff narration.** Skip formatting, naming preferences, or restating what the code does unless it violates an explicit repository guideline.
- **Every comment must include concrete evidence**:
  1. **Exact failure scenario**: what input, state, or call path breaks and what goes wrong.
  2. **Verified codebase evidence**: cite the actual symbol/caller/line you checked.
  3. **Concrete fix**: show the exact fix (or an Azure DevOps \`\`\`suggestion block matching the exact \`lineNumber..endLineNumber\` lines).
- **Respect existing PR discussions**: Do not repeat feedback already resolved or explained by the author in existing threads unless a new bug remains.

${workflowSection}

### USER CUSTOM INSTRUCTIONS
${config.instructions}
`;
}

type LegacyIncrementalContext = {
  previousCommit: string;
  untouchedCount: number;
};

function isLegacyIncrementalContext(
  ctx: ReviewContext | LegacyIncrementalContext
): ctx is LegacyIncrementalContext {
  return "previousCommit" in ctx && "untouchedCount" in ctx;
}

export function buildInitialUserMessage(
  config: TaskConfig,
  changedFiles: ChangedFile[],
  context?: ReviewContext | LegacyIncrementalContext
): string {
  const normalized: ReviewContext = !context
    ? {}
    : isLegacyIncrementalContext(context)
      ? { incremental: context }
      : context;

  const fileSummary = changedFiles
    .map(
      (f) =>
        `- [${f.status.toUpperCase()}] ${f.path} (+${f.additions}, -${f.deletions})${
          f.binary ? " (binary)" : ""
        }`
    )
    .join("\n");

  const sections: string[] = [];

  // 1. Header & PR Metadata
  const meta = normalized.prMetadata;
  const headerLines = [
    `Please review this Pull Request:`,
    ``,
    `- **Target Branch**: ${config.targetBranch}`,
    `- **Source Branch**: ${config.sourceBranch || "N/A"}`,
    `- **Pull Request ID**: ${config.pullRequestId || "N/A"}`,
    `- **Repository**: ${config.repoName || "N/A"}`,
  ];

  if (meta?.title) {
    headerLines.push(`- **PR Title**: ${meta.title}${meta.isDraft ? " [DRAFT]" : ""}`);
  }
  if (meta?.createdBy) {
    headerLines.push(`- **Author**: ${meta.createdBy}`);
  }
  if (meta?.labels && meta.labels.length > 0) {
    headerLines.push(`- **Labels**: ${meta.labels.join(", ")}`);
  }
  if (meta?.workItems && meta.workItems.length > 0) {
    headerLines.push(
      `- **Linked Work Items**: ${meta.workItems.map((w) => `#${w.id}`).join(", ")}`
    );
  }
  if (normalized.incremental) {
    headerLines.push(
      `- **Review Mode**: Incremental (since commit \`${normalized.incremental.previousCommit.substring(0, 8)}\`)`
    );
    headerLines.push(
      `- **Unchanged Files (Pre-verified)**: ${normalized.incremental.untouchedCount} file(s)`
    );
    headerLines.push(
      `Only inspect the ${changedFiles.length} newly modified file(s) listed below. Untouched files were already verified in a previous review run. Use \`get_diff(filePath, scope="pr")\` if you need the full PR context for a file.`
    );
  }
  sections.push(headerLines.join("\n"));

  if (meta?.description && meta.description.trim().length > 0) {
    const desc =
      meta.description.trim().length > 2500
        ? `${meta.description.trim().substring(0, 2500)}\n...[truncated]`
        : meta.description.trim();
    sections.push(`### Pull Request Description\n${desc}`);
  }

  // 2. Existing Discussions
  if (normalized.existingThreads && normalized.existingThreads.length > 0) {
    const threadLines = normalized.existingThreads.map((t) => {
      const loc = t.filePath
        ? `${t.filePath}${t.lineNumber ? `:${t.lineNumber}` : ""}`
        : "General PR thread";
      const msgs = t.comments
        .map((c) => `  - **${c.author}${c.isBot ? " [AI]" : ""}**: ${c.content.replace(/\n+/g, " ")}`)
        .join("\n");
      return `- Thread #${t.id} [${t.status}] (${loc}):\n${msgs}`;
    });
    sections.push(
      `### Existing PR Discussion Threads (${normalized.existingThreads.length})\nRespect resolved discussions and developer explanations; do not repeat dismissed points.\n${threadLines.join("\n")}`
    );
  }

  // 3. Commit Log
  if (
    normalized.commitLog &&
    normalized.commitLog.trim().length > 0 &&
    !normalized.commitLog.startsWith("No commit history") &&
    !normalized.commitLog.startsWith("Unable to fetch")
  ) {
    sections.push(`### Commits in PR\n\`\`\`\n${normalized.commitLog.trim()}\n\`\`\``);
  }

  // 4. Repository Guidelines
  if (normalized.repoGuidelines && normalized.repoGuidelines.length > 0) {
    const guideBlocks = normalized.repoGuidelines
      .map((g) => `#### ${g.path}\n${g.content}`)
      .join("\n\n");
    sections.push(`### Repository Guidelines & Conventions\n${guideBlocks}`);
  }

  // 5. Changed Files
  sections.push(
    `### ${normalized.incremental ? "Newly Modified Files to Review" : "Changed Files"} (${changedFiles.length} files):\n${
      fileSummary || "No changed files found."
    }`
  );

  // 6. Preloaded Annotated Diffs
  if (normalized.preloadedDiffs && normalized.preloadedDiffs.trim().length > 0) {
    let diffHeader = `### Preloaded Annotated Diffs`;
    if (normalized.omittedDiffFilePaths && normalized.omittedDiffFilePaths.length > 0) {
      diffHeader += `\n*(Large or overflow diffs omitted from preload — inspect these with \`get_diff(filePath)\` or \`read_file\`: ${normalized.omittedDiffFilePaths.join(", ")})*`;
    }
    sections.push(`${diffHeader}\n\n${normalized.preloadedDiffs}`);
  } else if (normalized.omittedDiffFilePaths && normalized.omittedDiffFilePaths.length > 0) {
    sections.push(
      `### Files Requiring Tool Inspection\nDiffs exceeded preload threshold for: ${normalized.omittedDiffFilePaths.join(", ")}. Use \`get_diff(filePath)\` or \`read_file\` to inspect them.`
    );
  }

  sections.push(
    `Inspect high-risk changes and trace callers/tests across the repository before concluding. Only stage verified, high-signal comments, and call \`finish_review\` when done.`
  );

  return sections.join("\n\n");
}
