import "server-only";

import OpenAI from "openai";

import { AiGenerationError, type AiRuntimeConfig, type AiTextProvider } from "@/features/ai-content/types";

export function createOpenAiProvider(config: AiRuntimeConfig, apiKey: string): AiTextProvider {
  const client = new OpenAI({ apiKey, maxRetries: 0, timeout: config.requestTimeoutMs });
  return {
    id: "openai",
    model: config.model,
    async generateStructured(request) {
      try {
        const response = await client.responses.create({
          input: request.input,
          instructions: request.instructions,
          max_output_tokens: request.maxOutputTokens,
          model: config.model,
          store: false,
          text: {
            format: {
              name: request.schemaName,
              schema: request.schema,
              strict: true,
              type: "json_schema",
            },
            verbosity: "medium",
          },
        }, { maxRetries: 0, signal: request.signal, timeout: config.requestTimeoutMs });
        const usage = response.usage;
        const measured = usage && Number.isInteger(usage.input_tokens) && usage.input_tokens > 0
          && usage.input_tokens <= 2_147_483_647 && Number.isInteger(usage.output_tokens)
          && usage.output_tokens >= 0 && usage.output_tokens <= 2_147_483_647
          && usage.total_tokens === usage.input_tokens + usage.output_tokens;
        return {
          inputTokens: measured ? usage.input_tokens : null,
          outputTokens: measured ? usage.output_tokens : null,
          responseId: typeof response.id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(response.id) ? response.id : null,
          // The service commits metering before it can inspect editorial output.
          readData() {
            if (response.status !== "completed" || response.error || response.incomplete_details || !response.output_text) {
              throw new AiGenerationError("provider_failure", "The AI provider did not complete the structured response.");
            }
            try { return JSON.parse(response.output_text) as unknown; }
            catch { throw new AiGenerationError("invalid_output", "The AI provider returned invalid JSON."); }
          },
        };
      } catch (error) {
        if (error instanceof AiGenerationError) throw error;
        if (request.signal.aborted || error instanceof OpenAI.APIConnectionTimeoutError) throw new AiGenerationError("provider_timeout", "The AI provider request timed out.");
        throw new AiGenerationError("provider_failure", "The AI provider request failed.");
      }
    },
  };
}
