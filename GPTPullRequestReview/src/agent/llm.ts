import OpenAI from "openai";
import type { ReasoningEffort as OpenAIReasoningEffort } from "openai/resources/shared";
import type {
  FunctionTool,
  ResponseInputItem,
} from "openai/resources/responses/responses";
import { AIClientSession } from "../provider";
import { TaskConfig } from "../config";
import log from "../log";

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface LlmTurnResponse {
  text: string | null;
  toolCalls: LlmToolCall[];
  finishReason: string;
  truncated: boolean;
}

export interface LlmConversationOptions {
  session: AIClientSession;
  config: TaskConfig;
  systemPrompt: string;
  initialUserMessage: string;
  tools: OpenAI.Chat.Completions.ChatCompletionTool[];
}

const COMPACTABLE_TOOLS = new Set([
  "get_diff",
  "read_file",
  "search_in_files",
  "get_file_at_commit",
  "list_directory",
  "find_files",
]);

/**
 * Heuristic check for reasoning-capable model families (o-series, GPT-5/6+, codex, deepseek-r1, qwq).
 */
export function isReasoningModel(model: string): boolean {
  const m = (model || "").trim();
  if (!m) return false;
  return /(^|[-_/])(o[1-9]|gpt-[5-9]|codex|deepseek-r1|qwq)/i.test(m);
}

/**
 * Resolves the reasoning effort parameter for the active provider & model.
 * Returns undefined when the parameter should be omitted.
 */
export function resolveReasoningEffort(
  config: TaskConfig,
  model: string
): OpenAIReasoningEffort | undefined {
  const setting = config.reasoningEffort || "auto";
  if (setting === "default") {
    return undefined;
  }
  if (setting !== "auto") {
    return setting as OpenAIReasoningEffort;
  }

  if (
    isReasoningModel(model) &&
    (config.provider === "OpenAI" || config.provider === "AzureOpenAI")
  ) {
    return "high";
  }

  return undefined;
}

/**
 * Resolves whether to use OpenAI Responses API (preserves reasoning state across tool turns)
 * or Chat Completions API.
 */
export function resolveApiMode(
  config: TaskConfig,
  model: string
): "chat_completions" | "responses" {
  if (config.apiMode === "responses") {
    return "responses";
  }
  if (config.apiMode === "chat_completions") {
    return "chat_completions";
  }

  // Auto mode: use Responses API for direct OpenAI reasoning models
  if (config.provider === "OpenAI" && !config.openaiBaseUrl && isReasoningModel(model)) {
    return "responses";
  }

  return "chat_completions";
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

function estimateMessageTokens(messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[]): number {
  let total = 0;
  for (const msg of messages) {
    if (typeof msg.content === "string") {
      total += estimateTokens(msg.content);
    } else if (Array.isArray(msg.content)) {
      total += estimateTokens(JSON.stringify(msg.content));
    }
    if (msg.role === "assistant" && msg.tool_calls) {
      total += estimateTokens(JSON.stringify(msg.tool_calls));
    }
  }
  return total;
}

/**
 * Lazily compacts oldest bulky read-only tool responses ONLY when total estimated
 * context tokens exceed `maxContextTokens`, preserving prompt caching and cross-file
 * context during normal runs.
 */
export function compactMessagesIfOverBudget(
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  maxContextTokens: number
): number {
  const initialTokens = estimateMessageTokens(messages);
  if (initialTokens <= maxContextTokens) {
    return 0;
  }

  const targetTokens = Math.floor(maxContextTokens * 0.75);
  const callMeta = new Map<string, { name: string; target?: string }>();

  for (const msg of messages) {
    if (msg.role === "assistant" && msg.tool_calls) {
      for (const call of msg.tool_calls) {
        if (call.type === "function") {
          let target: string | undefined;
          try {
            const parsed = JSON.parse(call.function.arguments || "{}");
            target = parsed.filePath || parsed.query || parsed.directoryPath || parsed.pattern;
          } catch {
            // Ignore malformed args
          }
          callMeta.set(call.id, { name: call.function.name, target });
        }
      }
    }
  }

  const protectedTailStart = Math.max(2, messages.length - 6);
  let currentTokens = initialTokens;
  let compactedCount = 0;

  for (let i = 2; i < protectedTailStart && currentTokens > targetTokens; i++) {
    const msg = messages[i];
    if (msg.role !== "tool" || typeof msg.content !== "string") {
      continue;
    }
    if (msg.content.length <= 600) {
      continue;
    }

    const meta = callMeta.get(msg.tool_call_id);
    if (!meta || !COMPACTABLE_TOOLS.has(meta.name)) {
      continue;
    }

    const origLen = msg.content.length;
    const label = meta.target ? ` (${meta.target})` : "";
    const replacement = `[Context compacted: ${meta.name}${label} output (${origLen} chars) pruned to stay under token budget. Re-read if needed.]`;
    const savedTokens = estimateTokens(msg.content) - estimateTokens(replacement);
    msg.content = replacement;
    currentTokens -= Math.max(0, savedTokens);
    compactedCount++;
  }

  return compactedCount;
}

export function isUnsupportedParamError(err: any, paramName: string): boolean {
  const status = err?.status ?? err?.statusCode ?? err?.response?.status;
  if (status !== undefined && status !== 400 && status !== 422) {
    return false;
  }
  const msg = `${err?.message || ""} ${err?.error?.message || ""} ${err?.error?.param || ""}`.toLowerCase();
  const param = paramName.toLowerCase();
  if (!msg.includes(param)) {
    return false;
  }
  return (
    msg.includes("unsupported") ||
    msg.includes("unknown") ||
    msg.includes("unrecognized") ||
    msg.includes("not supported") ||
    msg.includes("invalid") ||
    err?.error?.param?.toLowerCase() === param
  );
}

export function isRetryableError(err: any): boolean {
  const status = err?.status ?? err?.statusCode ?? err?.response?.status;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return false;
  }

  const code = String(err?.code || err?.cause?.code || "").toUpperCase();
  if (
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "ECONNREFUSED" ||
    code === "EAI_AGAIN" ||
    code === "UND_ERR_SOCKET" ||
    code === "UND_ERR_CONNECT_TIMEOUT"
  ) {
    return true;
  }

  const msg = String(err?.message || "").toLowerCase();
  return /rate limit|too many requests|temporarily unavailable|timeout|timed out|socket hang up|econnreset|fetch failed|overloaded|server_error/.test(
    msg
  );
}

function getRetryAfterMs(err: any): number | undefined {
  const headers = err?.headers;
  if (!headers) return undefined;
  const raw =
    typeof headers.get === "function"
      ? headers.get("retry-after")
      : headers["retry-after"] ?? headers["Retry-After"];
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 60000);
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number = 3,
  baseDelayMs: number = 1000
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err: any) {
      if (attempt >= maxRetries || !isRetryableError(err)) {
        throw err;
      }
      attempt++;
      const retryAfter = getRetryAfterMs(err);
      const backoff = retryAfter ?? Math.min(baseDelayMs * Math.pow(2, attempt - 1), 30000);
      log.warn(
        `Transient AI API error (${err?.status || err?.code || err?.message}). Retrying in ${backoff}ms (attempt ${attempt}/${maxRetries})...`
      );
      await sleep(backoff);
    }
  }
}

function toResponsesTools(
  tools: OpenAI.Chat.Completions.ChatCompletionTool[]
): FunctionTool[] {
  const result: FunctionTool[] = [];
  for (const t of tools) {
    if (t.type === "function") {
      result.push({
        type: "function",
        name: t.function.name,
        description: t.function.description ?? null,
        parameters: (t.function.parameters as Record<string, unknown>) ?? {
          type: "object",
          properties: {},
        },
        strict: false,
      });
    }
  }
  return result;
}

function isResponsesEndpointUnsupported(err: any): boolean {
  const status = err?.status ?? err?.statusCode ?? err?.response?.status;
  if (status === 404 || status === 405 || status === 501) {
    return true;
  }
  const msg = String(err?.message || err?.error?.message || "").toLowerCase();
  return (
    msg.includes("responses") &&
    (msg.includes("not supported") ||
      msg.includes("not found") ||
      msg.includes("unknown") ||
      msg.includes("invalid url"))
  );
}

/**
 * Unified multi-turn LLM conversation adapter supporting both OpenAI Chat Completions
 * and OpenAI Responses API (with automatic reasoning effort, retry/backoff, lazy
 * compaction, and graceful fallback).
 */
export class LlmConversation {
  private session: AIClientSession;
  private config: TaskConfig;
  private systemPrompt: string;
  private tools: OpenAI.Chat.Completions.ChatCompletionTool[];
  private responseTools: FunctionTool[];
  private activeMode: "chat_completions" | "responses";
  private reasoningEffort: OpenAIReasoningEffort | undefined;

  private chatMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
  private previousResponseId?: string;
  private pendingResponsesInput: ResponseInputItem[];

  constructor(options: LlmConversationOptions) {
    this.session = options.session;
    this.config = options.config;
    this.systemPrompt = options.systemPrompt;
    this.tools = options.tools;
    this.responseTools = toResponsesTools(options.tools);
    this.reasoningEffort = resolveReasoningEffort(options.config, options.session.model);
    this.activeMode = resolveApiMode(options.config, options.session.model);

    if (
      this.activeMode === "responses" &&
      typeof (this.session.client as any).responses?.create !== "function"
    ) {
      log.verbose("Client does not expose responses.create; using chat_completions mode.");
      this.activeMode = "chat_completions";
    }

    this.chatMessages = [
      { role: "system", content: options.systemPrompt },
      { role: "user", content: options.initialUserMessage },
    ];

    this.pendingResponsesInput = [
      { role: "user", content: options.initialUserMessage },
    ];
  }

  getApiMode(): "chat_completions" | "responses" {
    return this.activeMode;
  }

  addToolResults(results: { id: string; name: string; content: string }[]): void {
    for (const res of results) {
      this.chatMessages.push({
        role: "tool",
        tool_call_id: res.id,
        content: res.content,
      });
      this.pendingResponsesInput.push({
        type: "function_call_output",
        call_id: res.id,
        output: res.content,
      });
    }
  }

  addUserMessage(content: string): void {
    this.chatMessages.push({
      role: "user",
      content,
    });
    this.pendingResponsesInput.push({
      role: "user",
      content,
    });
  }

  async step(): Promise<LlmTurnResponse> {
    if (this.activeMode === "responses") {
      try {
        return await this.stepResponses();
      } catch (err: any) {
        if (!this.previousResponseId && isResponsesEndpointUnsupported(err)) {
          log.warn(
            `Responses API unavailable (${err.message}); falling back to Chat Completions API.`
          );
          this.activeMode = "chat_completions";
          return await this.stepChatCompletions();
        }
        throw err;
      }
    }

    return await this.stepChatCompletions();
  }

  private async stepResponses(): Promise<LlmTurnResponse> {
    const invoke = async () => {
      const payload: Record<string, any> = {
        model: this.session.model,
        instructions: this.systemPrompt,
        input: this.pendingResponsesInput,
        tools: this.responseTools,
        tool_choice: "auto",
      };
      if (this.previousResponseId) {
        payload.previous_response_id = this.previousResponseId;
      }
      if (this.reasoningEffort) {
        payload.reasoning = { effort: this.reasoningEffort };
      }
      return await this.session.client.responses.create(payload as any);
    };

    let response: any;
    try {
      response = await withRetry(invoke);
    } catch (err: any) {
      if (this.reasoningEffort && isUnsupportedParamError(err, "reasoning")) {
        log.warn(
          `Model '${this.session.model}' rejected reasoning parameter (${this.reasoningEffort}); retrying without reasoning option.`
        );
        this.reasoningEffort = undefined;
        response = await withRetry(invoke);
      } else {
        throw err;
      }
    }

    this.previousResponseId = response.id;
    this.pendingResponsesInput = [];

    const toolCalls: LlmToolCall[] = [];
    const textParts: string[] = [];

    if (Array.isArray(response.output)) {
      for (const item of response.output) {
        if (item.type === "function_call") {
          toolCalls.push({
            id: item.call_id || item.id,
            name: item.name,
            arguments: item.arguments || "{}",
          });
        } else if (item.type === "message" && Array.isArray(item.content)) {
          for (const part of item.content) {
            if (part.type === "output_text" && typeof part.text === "string") {
              textParts.push(part.text);
            }
          }
        }
      }
    }

    const text =
      textParts.length > 0
        ? textParts.join("\n")
        : typeof response.output_text === "string" && response.output_text.length > 0
          ? response.output_text
          : null;

    const truncated =
      response.status === "incomplete" &&
      response.incomplete_details?.reason === "max_output_tokens";

    return {
      text,
      toolCalls,
      finishReason: response.status || "completed",
      truncated,
    };
  }

  private async stepChatCompletions(): Promise<LlmTurnResponse> {
    const compacted = compactMessagesIfOverBudget(
      this.chatMessages,
      this.config.maxContextTokens
    );
    if (compacted > 0) {
      log.info(
        `Context exceeded ${this.config.maxContextTokens} estimated tokens; lazily compacted ${compacted} older tool output(s).`
      );
    }

    const invoke = async () => {
      const payload: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
        model: this.session.model,
        messages: this.chatMessages,
        tools: this.tools,
        tool_choice: "auto",
      };
      if (this.reasoningEffort) {
        payload.reasoning_effort = this.reasoningEffort;
      }
      return await this.session.client.chat.completions.create(payload);
    };

    let response: OpenAI.Chat.Completions.ChatCompletion;
    try {
      response = await withRetry(invoke);
    } catch (err: any) {
      if (this.reasoningEffort && isUnsupportedParamError(err, "reasoning_effort")) {
        log.warn(
          `Model '${this.session.model}' rejected reasoning_effort '${this.reasoningEffort}'; retrying without reasoning_effort.`
        );
        this.reasoningEffort = undefined;
        response = await withRetry(invoke);
      } else {
        throw err;
      }
    }

    const choice = response.choices?.[0];
    if (!choice || !choice.message) {
      return {
        text: null,
        toolCalls: [],
        finishReason: choice?.finish_reason || "empty",
        truncated: false,
      };
    }

    const assistantMsg = choice.message;
    this.chatMessages.push(assistantMsg);

    const toolCalls: LlmToolCall[] = [];
    if (Array.isArray(assistantMsg.tool_calls)) {
      for (const call of assistantMsg.tool_calls) {
        if (call.type === "function") {
          toolCalls.push({
            id: call.id,
            name: call.function.name,
            arguments: call.function.arguments || "{}",
          });
        }
      }
    }

    return {
      text: assistantMsg.content ?? null,
      toolCalls,
      finishReason: choice.finish_reason || "stop",
      truncated: choice.finish_reason === "length",
    };
  }
}
