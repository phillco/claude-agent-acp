import type { ClientCapabilities } from "@agentclientprotocol/sdk";
import type { SDKAPIRetryMessage, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { apiRetryText } from "./session-failure-extension.js";

export function clientSupportsApiRetry(
  capabilities?: Pick<ClientCapabilities, "_meta"> | null,
): boolean {
  const claudeCode = capabilities?._meta?.claudeCode as { apiRetry?: unknown } | undefined;
  return claudeCode?.apiRetry === true;
}

export type ApiRetryUpdate = {
  sessionUpdate: "api_retry_update";
  _meta?: Record<string, unknown> | null;
} & (
  | { active: false }
  | {
      active: true;
      attempt: number;
      maxRetries: number;
      errorStatus?: number;
      error?: SDKAPIRetryMessage["error"];
      retryDelayMs?: number;
      noResponse?: true;
      text: string;
    }
);

/** One live warning per session. The consumer publishes serially, but cancel
 * and close can arrive while the client is still receiving a warning. */
export class ApiRetryReporter {
  private apiRetryActive = false;
  private publishing?: Promise<void>;

  constructor(
    private readonly send: (update: ApiRetryUpdate) => Promise<void>,
    private readonly logError: (error: unknown) => void,
  ) {}

  async publish(message: SDKAPIRetryMessage): Promise<void> {
    this.publishing = this.send({
      sessionUpdate: "api_retry_update",
      active: true,
      attempt: message.attempt,
      maxRetries: message.max_retries,
      ...(message.error_status != null ? { errorStatus: message.error_status } : {}),
      ...(message.error ? { error: message.error } : {}),
      ...(typeof message.retry_delay_ms === "number"
        ? { retryDelayMs: message.retry_delay_ms }
        : {}),
      ...(message.no_response ? { noResponse: true } : {}),
      text: apiRetryText(message),
    }).then(() => {
      this.apiRetryActive = true;
    }, this.logError);
    await this.publishing;
    this.publishing = undefined;
  }

  endsRetry(message: SDKMessage): boolean {
    if (!this.apiRetryActive) return false;
    if (message.type === "result") return true;
    if (message.type !== "assistant" && message.type !== "stream_event") return false;
    // A background subagent can keep streaming while the root request waits.
    if (message.parent_tool_use_id !== null) return false;
    return (
      message.type === "assistant" ||
      message.event.type === "message_start" ||
      message.event.type === "content_block_start" ||
      message.event.type === "content_block_delta"
    );
  }

  async clear(): Promise<void> {
    if (this.publishing) await this.publishing;
    if (!this.apiRetryActive) return;
    this.apiRetryActive = false;
    await this.send({ sessionUpdate: "api_retry_update", active: false }).catch(this.logError);
  }
}
