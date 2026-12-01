import "./polyfill";
import * as tl from "azure-pipelines-task-lib/task";
import { loadConfig } from "./config";
import { createAIClient } from "./provider";
import {
  listChangedFiles,
  listIncrementalChangedFiles,
  getCurrentCommit,
  isCommitReachable,
  getCommitLog,
  getPreloadedDiffs,
} from "./harness/git";
import { discoverRepoGuidelines } from "./harness/fs";
import { CommentStore } from "./harness/comments";
import { ReviewProgressTracker } from "./harness/tracker";
import { runReviewOrchestrator } from "./agent/loop";
import { AzureDevOpsClient } from "./ado/client";
import {
  PreviousReviewState,
  ChangedFile,
  ReviewContext,
  IterationContext,
} from "./harness/types";
import log from "./log";

async function run() {
  try {
    const buildReason = tl.getVariable("Build.Reason");
    if (buildReason !== "PullRequest") {
      tl.setResult(
        tl.TaskResult.Skipped,
        `Task skipped: Trigger build reason is '${buildReason}', expected 'PullRequest'.`
      );
      return;
    }

    log.info("Parsing task configuration...");
    const config = loadConfig();

    log.info(`Target Branch: ${config.targetBranch}`);
    log.info(`PR ID: ${config.pullRequestId || "unknown"}`);
    log.info(`Repository: ${config.repoName || "unknown"}`);
    log.info(`Review Mode: ${config.reviewMode}`);
    log.info(`Review Strategy: ${config.reviewStrategy}`);
    log.info(`Reasoning Effort: ${config.reasoningEffort} (API Mode: ${config.apiMode})`);
    log.info(`Verification Judge: ${config.enableVerificationPass ? "enabled" : "disabled"}`);
    log.info(`Clean Comments Mode: ${config.cleanCommentsMode}`);

    const currentCommit = await getCurrentCommit();
    log.info(`Current HEAD Commit: ${currentCommit}`);

    // Inspect all files changed in this PR compared to target branch
    log.info("Inspecting changed files in PR...");
    const allPrFiles = await listChangedFiles(config.targetBranch);

    if (allPrFiles.length === 0) {
      log.info("No changed files found in the Pull Request to review.");
      tl.setResult(tl.TaskResult.Skipped, "No changed files to review.");
      return;
    }

    log.info(`Identified ${allPrFiles.length} total changed file(s) in PR:`);
    for (const f of allPrFiles) {
      log.info(`  • [${f.status.toUpperCase()}] ${f.path} (+${f.additions}, -${f.deletions})`);
    }

    const adoClient = new AzureDevOpsClient(config);

    let previousState: PreviousReviewState | null = null;
    let isIncremental = false;
    let filesToReview: ChangedFile[] = allPrFiles;
    let untouchedFilePaths: string[] = [];

    if (config.reviewMode === "incremental" && config.pullRequestId) {
      previousState = await adoClient.getPreviousReviewState();

      if (previousState && previousState.lastCommit) {
        const prevCommit = previousState.lastCommit.trim();
        log.info(
          `Detected previous review state at commit ${prevCommit} (reviewed at ${previousState.reviewedAt}).`
        );

        // Check if HEAD commit has changed since last review
        if (prevCommit.toLowerCase() === currentCommit.toLowerCase()) {
          log.info(
            `PR HEAD commit (${currentCommit.substring(0, 8)}) is unchanged since previous AI review. Skipping redundant review.`
          );
          tl.setResult(
            tl.TaskResult.Succeeded,
            `PR commit ${currentCommit.substring(0, 8)} was already reviewed by AI Agent. No new changes detected.`
          );
          return;
        }

        const reachable = await isCommitReachable(prevCommit);
        if (reachable) {
          log.info(
            `Previous commit ${prevCommit.substring(0, 8)} is reachable. Computing incremental diff...`
          );
          const incrementalFiles = await listIncrementalChangedFiles(prevCommit);

          if (incrementalFiles.length === 0) {
            log.info(
              `No file changes detected between ${prevCommit.substring(0, 8)} and HEAD (${currentCommit.substring(0, 8)}). Skipping review.`
            );
            tl.setResult(
              tl.TaskResult.Succeeded,
              `No code modifications detected since commit ${prevCommit.substring(0, 8)}.`
            );
            return;
          }

          const incPaths = new Set(
            incrementalFiles.map((f) => f.path.replace(/^[\\/]+/, "").toLowerCase())
          );

          filesToReview = allPrFiles.filter((f) =>
            incPaths.has(f.path.replace(/^[\\/]+/, "").toLowerCase())
          );

          untouchedFilePaths = allPrFiles
            .filter((f) => !incPaths.has(f.path.replace(/^[\\/]+/, "").toLowerCase()))
            .map((f) => f.path);

          isIncremental = true;
          log.info(
            `Incremental review active: ${filesToReview.length} file(s) modified in latest push, ${untouchedFilePaths.length} untouched file(s) pre-verified.`
          );
        } else {
          log.warn(
            `Previous commit ${prevCommit.substring(0, 8)} is not reachable in local repository history. Falling back to full PR review.`
          );
        }
      } else {
        log.info("No previous review state found on this PR. Performing initial review of all changed files.");
      }
    }

    if (filesToReview.length === 0) {
      log.info("All files in the latest push were excluded or unchanged. Skipping review.");
      tl.setResult(tl.TaskResult.Succeeded, "No files require review in this push.");
      return;
    }

    log.info(`Reviewing ${filesToReview.length} file(s) with AI Agent:`);
    for (const f of filesToReview) {
      log.info(`  • [${f.status.toUpperCase()}] ${f.path}`);
    }

    // Initialize AI provider session
    const session = createAIClient(config);

    // Initialize harness comment store
    const commentStore = new CommentStore();

    // Initialize persistent review progress tracker with untouched files pre-populated
    const tracker = new ReviewProgressTracker(
      filesToReview,
      commentStore,
      config.fileIgnorePatterns,
      untouchedFilePaths
    );

    const incrementalContext =
      isIncremental && previousState
        ? {
            previousCommit: previousState.lastCommit,
            untouchedCount: untouchedFilePaths.length,
          }
        : undefined;

    // Gather holistic PR and repository context before turn 1
    log.info("Gathering PR metadata, discussions, repository guidelines, and annotated diffs...");
    const pendingFilePaths = tracker.getPendingFiles().map((f) => f.path);

    const [prMetadata, existingThreads, iterationContext, commitLog, repoGuidelines, preloaded] =
      await Promise.all([
        config.pullRequestId ? adoClient.getPullRequestMetadata() : Promise.resolve(null),
        config.pullRequestId ? adoClient.getExistingThreads() : Promise.resolve([]),
        config.pullRequestId
          ? adoClient.getLatestIterationContext()
          : Promise.resolve<IterationContext | undefined>(undefined),
        getCommitLog(config.targetBranch, 15),
        discoverRepoGuidelines(),
        getPreloadedDiffs(config.targetBranch, pendingFilePaths, {
          baseCommit: isIncremental ? previousState?.lastCommit : undefined,
          contextLines: config.diffContextLines,
        }),
      ]);

    log.info(
      `Context ready: preloaded ${preloaded.includedFiles.length} diff(s), ${preloaded.omittedFiles.length} deferred, ${repoGuidelines.length} guideline file(s), ${existingThreads.length} existing thread(s).`
    );

    const reviewContext: ReviewContext = {
      prMetadata: prMetadata ?? undefined,
      existingThreads,
      commitLog,
      repoGuidelines,
      preloadedDiffs: preloaded.diffText,
      preloadedFilePaths: preloaded.includedFiles,
      omittedDiffFilePaths: preloaded.omittedFiles,
      incremental: incrementalContext,
    };

    // Run single or multi-perspective review + Verification Judge pass
    await runReviewOrchestrator(
      session,
      config,
      filesToReview,
      commentStore,
      tracker,
      reviewContext
    );

    if (config.dryRun) {
      log.info("DRY RUN ENABLED: Skipping comment publishing and status updates to Azure DevOps.");
      log.info(`Review Summary:\n${commentStore.getSummary() || "No summary provided."}`);
      const comments = commentStore.getAllComments();
      log.info(`Staged Comments (${comments.length}):`);
      for (const c of comments) {
        const lineStr = c.lineNumber
          ? `:${c.lineNumber}${c.endLineNumber ? `-${c.endLineNumber}` : ""}`
          : "";
        log.info(
          `  • [${c.type.toUpperCase()}] ${c.filePath || ""}${lineStr} [${c.severity || "info"}]: ${c.content}`
        );
      }
    } else {
      // Clean previous comments according to configured cleanCommentsMode
      if (config.cleanCommentsMode === "outdated") {
        if (isIncremental) {
          // Selectively delete outdated comments on modified files only
          await adoClient.deleteOutdatedComments(filesToReview.map((f) => f.path));
        } else {
          await adoClient.deleteExistingComments();
        }
      } else if (config.cleanCommentsMode === "all") {
        await adoClient.deleteExistingComments();
      } else {
        log.info("clean_comments_mode is 'none': preserving all existing PR comments.");
      }

      // Record review state
      const newReviewState: PreviousReviewState = {
        lastCommit: currentCommit,
        summaryThreadId: previousState?.summaryThreadId,
        summaryCommentId: previousState?.summaryCommentId,
        reviewedAt: new Date().toISOString(),
        reviewedFiles: allPrFiles.map((f) => f.path),
      };

      // Publish all review comments and update/post summary comment
      await adoClient.publishReview(commentStore, newReviewState, iterationContext);

      // Post PR Status Check (Branch Policy Integration)
      if (config.postPrStatus && config.pullRequestId) {
        const hasCritical = commentStore.hasCriticalIssues();
        const statusState = hasCritical ? "failed" : "succeeded";
        const commentCount = commentStore.getAllComments().length;
        const statusDesc = hasCritical
          ? `AI Review: Critical issues found (${commentCount} comment(s))`
          : `AI Review: Code verified (${commentCount} comment(s))`;
        await adoClient.postStatus(statusState, statusDesc);
      }
    }

    // Evaluate result status
    const totalComments = commentStore.getAllComments().length;
    log.info(`Review completed. Processed PR summary and ${totalComments} comment(s).`);

    if (config.failOnIssues && commentStore.hasCriticalIssues()) {
      tl.setResult(
        tl.TaskResult.Failed,
        "Pull Request review identified critical defects or issues."
      );
    } else {
      tl.setResult(
        tl.TaskResult.Succeeded,
        "Pull Request successfully reviewed by AI Agent."
      );
    }
  } catch (err: any) {
    log.error(`Task execution failed: ${err.message}`);
    if (err.stack) {
      log.verbose(err.stack);
    }
    tl.setResult(tl.TaskResult.Failed, err.message, true);
  }
}

run();
