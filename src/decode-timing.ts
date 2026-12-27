import type { ClientCapabilities } from "@agentclientprotocol/sdk";
import type { SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";

/** Whether the client asked for decode timing with `_meta.claudeCode.decodeTiming: true`. */
export function clientSupportsDecodeTiming(
  capabilities?: Pick<ClientCapabilities, "_meta"> | null,
): boolean {
  const claudeCode = capabilities?._meta?.claudeCode as { decodeTiming?: unknown } | undefined;
  return claudeCode?.decodeTiming === true;
}

/**
 * Times the root messages as they stream. A client can't measure this from the chunks it gets:
 * they leave out tool input and hidden thinking.
 */
export class DecodeTimer {
  private startedAt: number | null = null;
  private message = { messageId: "", model: "" };

  /**
   * Takes a root stream event. For the one that finishes a message, returns the `usage_update`
   * `_meta` with the message's ID, model, output tokens and how long it streamed.
   */
  observe(event: SDKPartialAssistantMessage["event"]): Record<string, unknown> | undefined {
    if (event.type === "message_start") {
      this.startedAt = performance.now();
      this.message = { messageId: event.message.id, model: event.message.model };
    } else if (
      event.type === "message_delta" &&
      event.delta?.stop_reason &&
      this.startedAt !== null
    ) {
      const durationMs = Math.round(performance.now() - this.startedAt);
      this.startedAt = null;
      return {
        "_claude/decode": { outputTokens: event.usage.output_tokens, durationMs, ...this.message },
      };
    }
    return undefined;
  }
}
