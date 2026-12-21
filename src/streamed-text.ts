/**
 * The text and thinking of an assistant message that streamed live as
 * deltas, and what its consolidated message adds to them. Shared by the v1
 * core and the v2 core.
 */
import type { SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";

/**
 * Text or thinking that streamed live as deltas, accumulated per block.
 * Thinking is `held` while its block streams: nothing of it has gone out
 * (see `completedThinking`).
 */
export type StreamedBlock = {
  index: number;
  type: "text" | "thinking";
  text: string;
  held: boolean;
};

/**
 * Records the text or thinking that `event` streamed in `streamedBlocks`,
 * including any nonempty block start. Contiguous chunks of the same block
 * (same index and type) extend the current entry; anything else opens a new
 * one, held if it is thinking. Other events change nothing. Returns whether
 * the event opened a block: its first visible chunk.
 */
export function recordStreamedDelta(
  streamedBlocks: StreamedBlock[],
  event: SDKPartialAssistantMessage["event"],
): boolean {
  if (event.type !== "content_block_start" && event.type !== "content_block_delta") return false;
  const block = event.type === "content_block_start" ? event.content_block : event.delta;
  const chunk =
    block.type === "text" || block.type === "text_delta"
      ? { type: "text" as const, text: block.text }
      : block.type === "thinking" || block.type === "thinking_delta"
        ? { type: "thinking" as const, text: block.thinking }
        : undefined;
  // Skip empty deltas (some gateways emit empty thinking chunks — #793):
  // appending "" is a no-op, but pushing a "" entry would create a block the
  // `text.length > 0` guard of `unstreamedRemainder` can never consume,
  // stalling the diff cursor and re-emitting the next block as a duplicate.
  if (!chunk?.text) return false;
  const last = streamedBlocks[streamedBlocks.length - 1];
  if (last && last.index === event.index && last.type === chunk.type) {
    last.text += chunk.text;
    return false;
  }
  streamedBlocks.push({ index: event.index, ...chunk, held: chunk.type === "thinking" });
  return true;
}

/**
 * The held thinking block that `event` completes, to send whole. Thinking
 * does not go out delta by delta: only the signature at the end of its block
 * tells narration, which goes out as the reply, from the model's reasoning
 * (see `isNarration`). The signature completes the block, or the end of a
 * block that got none.
 */
export function completedThinking(
  streamedBlocks: StreamedBlock[],
  event: SDKPartialAssistantMessage["event"],
): { type: "thinking"; thinking: string; signature: string } | undefined {
  const signature =
    event.type === "content_block_stop"
      ? ""
      : event.type === "content_block_delta" && event.delta.type === "signature_delta"
        ? event.delta.signature
        : undefined;
  const last = streamedBlocks[streamedBlocks.length - 1];
  if (signature === undefined || !last?.held) return undefined;
  last.held = false;
  return { type: "thinking", thinking: last.text, signature };
}

/**
 * The blocks of a consolidated assistant message without the text that
 * already streamed as deltas.
 *
 * Each assembled text/thinking block is diffed against the streamed blocks in
 * document order: nothing is left if it streamed in full (the common case),
 * the whole block if it never streamed (a non-streaming gateway), and just the
 * tail if the stream was cut short mid-block. Matching on content rather than
 * the message id keeps the dedupe robust for gateways without a stable id.
 * Held thinking has not gone out, so its block is forwarded whole. Tool-use
 * and other blocks pass through untouched.
 */
export function unstreamedRemainder<Block extends { type: string }>(
  blocks: Block[],
  streamedBlocks: StreamedBlock[],
): { content: Block[]; continuedText: Set<Block> } {
  const delivered = streamedBlocks.filter((block) => !block.held);
  const content: Block[] = [];
  const continuedText = new Set<Block>();
  let streamPos = 0;
  for (const item of blocks) {
    if (item.type !== "text" && item.type !== "thinking") {
      content.push(item);
      continue;
    }
    const block = item as Block & { text?: string; thinking?: string };
    const full = (item.type === "text" ? block.text : block.thinking) ?? "";
    // Empty assembled blocks carry nothing: drop them.
    if (full.length === 0) continue;
    // A streamed block of the same type whose text is a prefix of this one
    // was already delivered, at least partly. A non-empty streamed text is
    // required so an empty or aborted streamed block does not swallow it.
    const streamed = delivered[streamPos];
    if (
      streamed &&
      streamed.type === item.type &&
      streamed.text.length > 0 &&
      full.startsWith(streamed.text)
    ) {
      streamPos++;
      const remainder = full.slice(streamed.text.length);
      if (remainder.length === 0) continue;
      const tail = { ...item, [item.type === "text" ? "text" : "thinking"]: remainder };
      content.push(tail);
      if (item.type === "text") continuedText.add(tail);
      continue;
    }
    content.push(item);
  }
  return { content, continuedText };
}
