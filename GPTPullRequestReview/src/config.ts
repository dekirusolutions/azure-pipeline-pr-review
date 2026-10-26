import * as tl from "azure-pipelines-task-lib/task";
import { getTargetBranchName } from "./utils";
import { ReviewMode, CleanCommentsMode } from "./harness/types";

export type AIProvider = "OpenAI" | "AzureOpenAI" | "Ollama" | "Custom";

export interface TaskConfig {
  provider: AIProvider;
  
  // OpenAI
  openaiApiKey?: string;
  openaiModel: string;
  openaiBaseUrl?: string;

  // Azure OpenAI
  azureEndpoint?: string;
  azureApiKey?: string;
  azureDeploymentName?: string;
  azureApiVersion: string;

  // Ollama
  ollamaEndpoint: string;
  ollamaModel: string;
  ollamaApiKey?: string;

  // Custom
  customEndpoint?: string;
  customApiKey?: string;
  customApiHeader: string;
  customModel?: string;

  // Agent settings
  maxIterations: number;
  maxFileReadLines: number;
  failOnIssues: boolean;
  instructions: string;
  fileIgnorePatterns: string[];
  reviewMode: ReviewMode;
  cleanCommentsMode: CleanCommentsMode;

  // ADO context
  targetBranch: string;
  sourceBranch?: string;
  pullRequestId?: string;
  repoName?: string;
  collectionUri?: string;
  teamProjectId?: string;
  teamProject?: string;
  accessToken?: string;
  adoApiVersion: string;
  postPrStatus: boolean;

  // Network & runtime
  supportSelfSignedCert: boolean;
  timeoutMs: number;
  debugLog: boolean;
  dryRun: boolean;
}


function getSecretInput(name: string, fallbackName?: string): string | undefined {
  const val = tl.getInput(name) || (fallbackName ? tl.getInput(fallbackName) : undefined);
  if (val) {
    tl.setSecret(val);
  }
  return val || undefined;
}

export function loadConfig(): TaskConfig {
  const providerInput = tl.getInput("provider") ?? "OpenAI";
  let provider: AIProvider = "OpenAI";
  if (providerInput === "AzureOpenAI") {
    provider = "AzureOpenAI";
  } else if (providerInput === "Ollama") {
    provider = "Ollama";
  } else if (providerInput === "Custom") {
    provider = "Custom";
  } else {
    provider = "OpenAI";
  }

  const targetBranch = getTargetBranchName();
  if (!targetBranch) {
    throw new Error("Unable to determine PR target branch name from environment variables.");
  }

  const timeoutSeconds = parseInt(tl.getInput("timeout") ?? "600", 10) || 600;
  const maxIterations = parseInt(tl.getInput("max_iterations") ?? "25", 10) || 25;
  const maxFileReadLines = parseInt(tl.getInput("max_file_read_lines") ?? "500", 10) || 500;

  const defaultInstructions =
    "Act as an expert code reviewer of a Pull Request. Review code changes thoroughly for logic bugs, security vulnerabilities, edge cases, error handling, and performance regressions. Deprioritize trivial formatting nitpicks. Provide actionable and constructive recommendations.";

  const reviewModeInput = (tl.getInput("review_mode") || "incremental").toLowerCase();
  const reviewMode: ReviewMode = reviewModeInput === "full" ? "full" : "incremental";

  const cleanCommentsModeInput = (tl.getInput("clean_comments_mode") || "outdated").toLowerCase();
  let cleanCommentsMode: CleanCommentsMode = "outdated";
  if (cleanCommentsModeInput === "all") {
    cleanCommentsMode = "all";
  } else if (cleanCommentsModeInput === "none") {
    cleanCommentsMode = "none";
  } else {
    cleanCommentsMode = "outdated";
  }

  return {
    provider,
    
    // OpenAI config
    openaiApiKey: getSecretInput("openaiApiKey", "api_key"),
    openaiModel: tl.getInput("openaiModel") || tl.getInput("model") || "gpt-4o-mini",
    openaiBaseUrl: tl.getInput("openaiBaseUrl") || undefined,

    // Azure OpenAI config
    azureEndpoint: tl.getInput("azureEndpoint") || tl.getInput("aoi_endpoint"),
    azureApiKey: getSecretInput("azureApiKey", "api_key"),
    azureDeploymentName: tl.getInput("azureDeploymentName") || tl.getInput("model") || tl.getInput("openaiModel"),
    azureApiVersion: tl.getInput("azureApiVersion") ?? "2024-08-01-preview",

    // Ollama config
    ollamaEndpoint: tl.getInput("ollamaEndpoint") || "http://localhost:11434",
    ollamaModel: tl.getInput("ollamaModel") || tl.getInput("model") || "qwen2.5-coder:latest",
    ollamaApiKey: getSecretInput("ollamaApiKey"),

    // Custom config
    customEndpoint: tl.getInput("aoi_endpoint"),
    customApiKey: getSecretInput("api_key"),
    customApiHeader: tl.getInput("api_header") || "Authorization",
    customModel: tl.getInput("model"),

    // Agent config
    maxIterations,
    maxFileReadLines,
    failOnIssues: tl.getBoolInput("fail_on_issues"),
    instructions: tl.getInput("instructions") || defaultInstructions,
    fileIgnorePatterns: (tl.getInput("file_ignore_patterns") || "")
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
    reviewMode,
    cleanCommentsMode,

    // ADO context
    targetBranch,
    sourceBranch: tl.getVariable("System.PullRequest.SourceBranch"),
    pullRequestId: tl.getVariable("System.PullRequest.PullRequestId"),
    repoName: tl.getVariable("Build.Repository.Name"),
    collectionUri: tl.getVariable("SYSTEM.TEAMFOUNDATIONCOLLECTIONURI"),
    teamProjectId: tl.getVariable("SYSTEM.TEAMPROJECTID"),
    teamProject: tl.getVariable("SYSTEM.TEAMPROJECT"),
    accessToken: tl.getVariable("SYSTEM.ACCESSTOKEN"),
    adoApiVersion: tl.getInput("ado_api_version") ?? "7.1",
    postPrStatus: tl.getInput("post_pr_status") !== undefined ? tl.getBoolInput("post_pr_status") : true,

    // Network & runtime
    supportSelfSignedCert: tl.getBoolInput("support_self_signed_certificate"),
    timeoutMs: timeoutSeconds * 1000,
    debugLog: tl.getBoolInput("debug_log"),
    dryRun: tl.getBoolInput("dry_run") || process.env.DRY_RUN === "true",
  };
}

