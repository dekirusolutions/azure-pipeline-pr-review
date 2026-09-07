import "./polyfill";
import OpenAI, { AzureOpenAI } from "openai";
import { TaskConfig } from "./config";
import log from "./log";

export interface AIClientSession {
  client: OpenAI;
  model: string;
}

export function createAIClient(config: TaskConfig): AIClientSession {
  if (config.supportSelfSignedCert) {
    log.info("Allowing self-signed TLS certificates (NODE_TLS_REJECT_UNAUTHORIZED=0)...");
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  }

  switch (config.provider) {
    case "OpenAI": {
      if (!config.openaiApiKey) {
        throw new Error("OpenAI API Key is required when provider is OpenAI.");
      }
      log.info(`Configuring OpenAI client with model: ${config.openaiModel}`);
      const client = new OpenAI({
        apiKey: config.openaiApiKey,
        baseURL: config.openaiBaseUrl || undefined,
        timeout: config.timeoutMs,
      });
      return { client, model: config.openaiModel };
    }

    case "AzureOpenAI": {
      if (!config.azureEndpoint) {
        throw new Error("Azure OpenAI Endpoint is required when provider is AzureOpenAI.");
      }
      if (!config.azureApiKey) {
        throw new Error("Azure OpenAI API Key is required when provider is AzureOpenAI.");
      }
      if (!config.azureDeploymentName) {
        throw new Error("Azure Deployment Name is required when provider is AzureOpenAI.");
      }
      log.info(
        `Configuring Azure OpenAI client for endpoint: ${config.azureEndpoint} with deployment: ${config.azureDeploymentName}`
      );
      const client = new AzureOpenAI({
        endpoint: config.azureEndpoint,
        apiKey: config.azureApiKey,
        apiVersion: config.azureApiVersion,
        deployment: config.azureDeploymentName,
        timeout: config.timeoutMs,
      });
      return { client, model: config.azureDeploymentName };
    }

    case "Ollama": {
      log.info(
        `Configuring Ollama client for endpoint: ${config.ollamaEndpoint} with model: ${config.ollamaModel}`
      );
      let rawEndpoint = config.ollamaEndpoint.trim().replace(/\/+$/, "");
      rawEndpoint = rawEndpoint.replace(/\/api(\/chat|\/generate)?\/?$/, "");
      const baseURL = rawEndpoint.endsWith("/v1") ? rawEndpoint : `${rawEndpoint}/v1`;
      const client = new OpenAI({
        apiKey: config.ollamaApiKey || "ollama",
        baseURL,
        timeout: config.timeoutMs,
      });
      return { client, model: config.ollamaModel };
    }

    case "Custom": {
      if (!config.customEndpoint) {
        throw new Error("Custom endpoint URL is required when provider is Custom.");
      }
      const model = config.customModel || "default";
      log.info(
        `Configuring Custom AI client for endpoint: ${config.customEndpoint} with model: ${model}`
      );

      const defaultHeaders: Record<string, string> = {};
      if (config.customApiKey && config.customApiHeader) {
        defaultHeaders[config.customApiHeader] = config.customApiKey;
      }

      const client = new OpenAI({
        apiKey: config.customApiKey || "custom",
        baseURL: config.customEndpoint,
        defaultHeaders: Object.keys(defaultHeaders).length > 0 ? defaultHeaders : undefined,
        timeout: config.timeoutMs,
      });
      return { client, model };
    }

    default:
      throw new Error(`Unsupported provider: ${(config as any).provider}`);
  }
}
