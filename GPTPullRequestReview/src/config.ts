import * as tl from "azure-pipelines-task-lib/task";
import { getTargetBranchName } from "./utils";
import {
  ReviewMode,
  CleanCommentsMode,
  ReasoningEffort,
  ApiMode,
  ReviewStrategy,
} from "./harness/types";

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
  reasoningEffort: ReasoningEffort;
  apiMode: ApiMode;
  reviewStrategy: ReviewStrategy;
  enableVerificationPass: boolean;
  minCommentConfidence: number;
  diffContextLines: number;
  maxContextTokens: number;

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

function parseReasoningEffort(raw?: string): ReasoningEffort {
  const val = (raw || "auto").trim().toLowerCase();
  const valid: ReasoningEffort[] = [
    "auto",
    "default",
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
  ];
  return (valid.includes(val as ReasoningEffort) ? val : "auto") as ReasoningEffort;
}

function parseApiMode(raw?: string): ApiMode {
  const val = (raw || "auto").trim().toLowerCase();
  if (val === "chat_completions" || val === "responses") {
    return val;
  }
  return "auto";
}

function parseReviewStrategy(raw?: string): ReviewStrategy {
  const val = (raw || "auto").trim().toLowerCase();
  if (val === "single" || val === "multi_perspective") {
    return val;
  }
  return "auto";
}

function clampNumber(val: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(val)) return fallback;
  return Math.min(Math.max(val, min), max);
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
  const maxIterations = parseInt(tl.getInput("max_iterations") ?? "30", 10) || 30;
  const maxFileReadLines = parseInt(tl.getInput("max_file_read_lines") ?? "500", 10) || 500;

  const rawConfidence = tl.getInput("min_comment_confidence");
  const minCommentConfidence = clampNumber(
    rawConfidence !== undefined && rawConfidence !== "" ? parseFloat(rawConfidence) : 0.7,
    0,
    1,
    0.7
  );

  const rawDiffContext = tl.getInput("diff_context_lines");
  const diffContextLines = clampNumber(
    rawDiffContext !== undefined && rawDiffContext !== "" ? parseInt(rawDiffContext, 10) : 8,
    1,
    30,
    8
  );

  const rawMaxContext = tl.getInput("max_context_tokens");
  const maxContextTokens = Math.max(
    8000,
    (rawMaxContext !== undefined && rawMaxContext !== "" ? parseInt(rawMaxContext, 10) : 100000) ||
      100000
  );

  const defaultInstructions =
    "Act as an elite code reviewer for a Pull Request. Focus exclusively on concrete, verified defects introduced or worsened by this change: logic bugs, security vulnerabilities, unhandled edge cases, error-handling gaps, concurrency issues, and performance regressions. Do not emit speculative advice, diff restatements, or trivial formatting nitpicks. Zero comments is ideal for a clean PR.";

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
    reasoningEffort: parseReasoningEffort(tl.getInput("reasoning_effort")),
    apiMode: parseApiMode(tl.getInput("api_mode")),
    reviewStrategy: parseReviewStrategy(tl.getInput("review_strategy")),
    enableVerificationPass:
      tl.getInput("enable_verification_pass") !== undefined
        ? tl.getBoolInput("enable_verification_pass")
        : true,
    minCommentConfidence,
    diffContextLines,
    maxContextTokens,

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

