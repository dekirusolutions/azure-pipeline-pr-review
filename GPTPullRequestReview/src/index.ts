import "./polyfill";
import * as tl from "azure-pipelines-task-lib/task";
import { loadConfig } from "./config";
import { createAIClient } from "./provider";
import { listChangedFiles } from "./harness/git";
import { CommentStore } from "./harness/comments";
import { ReviewProgressTracker } from "./harness/tracker";
import { runAgentLoop } from "./agent/loop";
import { AzureDevOpsClient } from "./ado/client";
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

    // Inspect files modified in this PR
    log.info("Inspecting changed files in PR...");
    const changedFiles = await listChangedFiles(config.targetBranch);

    if (changedFiles.length === 0) {
      log.info("No changed files found in the Pull Request to review.");
      tl.setResult(tl.TaskResult.Skipped, "No changed files to review.");
      return;
    }

    log.info(`Identified ${changedFiles.length} changed file(s):`);
    for (const f of changedFiles) {
      log.info(`  • [${f.status.toUpperCase()}] ${f.path} (+${f.additions}, -${f.deletions})`);
    }

    // Initialize AI provider session
    const session = createAIClient(config);

    // Initialize harness comment store
    const commentStore = new CommentStore();

    // Initialize persistent review progress tracker
    const tracker = new ReviewProgressTracker(changedFiles, commentStore);

    // Run the autonomous agent loop
    await runAgentLoop(session, config, changedFiles, commentStore, tracker);

    // Azure DevOps API Client
    const adoClient = new AzureDevOpsClient(config);

    // Delete existing comments from previous runs
    await adoClient.deleteExistingComments();

    // Publish all review comments (PR summary, file comments, line comments)
    await adoClient.publishReview(commentStore);

    // Evaluate result status
    const totalComments = commentStore.getAllComments().length;
    log.info(`Review completed. Published PR summary and ${totalComments} comment(s).`);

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
