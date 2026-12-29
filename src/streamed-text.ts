/**
 * The text and thinking of an assistant message that streamed live as
 * deltas, and what its consolidated message adds to them. Shared by the v1
 * core and the v2 core.
 */
import type { SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import { isNarration, NARRATION_BLOCK_MS } from "./narration.js";

/** Text or thinking that streamed live as deltas, accumulated per block. */
export type StreamedBlock = {
  index: number;
  type: "text" | "thinking";
  text: string;
  /**
   * When a thinking block started (`performance.now()`), until `releasedDelta`
   * lets it out: nothing of it has gone out.
   */
  heldSince?: number;
};

/**
 * Records streamed text and thinking. Returns true for the first nonempty
 * text chunk of a block. Thinking starts its narration timer even when its
 * opening frame carries no text.
 */
export function recordStreamedDelta(
  streamedBlocks: StreamedBlock[],
  event: SDKPartialAssistantMessage["event"],
): boolean {
  if (event.type === "content_block_start" && event.content_block.type === "thinking") {
    streamedBlocks.push({
      index: event.index,
      type: "thinking",
      text: event.content_block.thinking ?? "",
      heldSince: performance.now(),
    });
    return false;
  }
  if (event.type !== "content_block_start" && event.type !== "content_block_delta") return false;
  const block = event.type === "content_block_start" ? event.content_block : event.delta;
  const chunk =
    block.type === "text" || block.type === "text_delta"
      ? { type: "text" as const, text: block.text }
      : block.type === "thinking_delta"
        ? { type: "thinking" as const, text: block.thinking }
        : undefined;
  // An empty delta must not consume a block boundary (#793).
  if (!chunk?.text) return false;
  const last = streamedBlocks[streamedBlocks.length - 1];
  if (last && last.index === event.index && last.type === chunk.type) {
    last.text += chunk.text;
    return false;
  }
  streamedBlocks.push({ index: event.index, ...chunk });
  return chunk.type === "text";
}

/**
 * What goes out for a recorded delta or an unsigned block stop. Only the
 * signature at the end of a thinking block tells narration, which goes out as
 * the reply, from the model's reasoning (see `isNarration`), so a block is held
 * while it can be narration, and goes out whole at its signature. Text that
 * arrives after `NARRATION_BLOCK_MS` is reasoning: the held text goes out with
 * it, and the rest of the block streams delta by delta.
 *
 * Narration that arrived so slowly that it went out as a thought goes out again
 * at its signature, so that the reply has it.
 */
export function releasedDelta(
  streamedBlocks: StreamedBlock[],
  event: Extract<
    SDKPartialAssistantMessage["event"],
    { type: "content_block_delta" | "content_block_stop" }
  >,
) {
  const delta = event.type === "content_block_delta" ? event.delta : undefined;
  const block = streamedBlocks[streamedBlocks.length - 1];
  if (!block?.text || block.type !== "thinking" || block.index !== event.index) return delta;
  const signature = delta?.type === "signature_delta" ? delta.signature : "";
  const whole = { type: "thinking" as const, thinking: block.text, signature };
  if (block.heldSince === undefined) {
    if (!isNarration(whole)) return delta;
  } else if (delta && !signature && performance.now() - block.heldSince < NARRATION_BLOCK_MS) {
    return undefined;
  }
  block.heldSince = undefined;
  return whole;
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
 *
 * Claude Code can rewrite a block after it streamed: it applies a
 * `MessageDisplay` hook and removes `<cc-memory>` tags. Nothing is left of such
 * a block if its message has the id that streamed (`streamedMessageId`).
 * Without that id, it can be another answer, which Claude Code requested after
 * the stream broke, and is forwarded whole.
 *
 * Held thinking has not gone out, so its block is forwarded whole. Tool-use
 * and other blocks pass through untouched.
 */
export function unstreamedRemainder<Block extends { type: string }>(
  message: { id: string; content: Block[] },
  streamedBlocks: StreamedBlock[],
  streamedMessageId: string | undefined,
): { content: Block[]; continuedText: Set<Block> } {
  const delivered = streamedBlocks.filter((block) => block.heldSince === undefined);
  const content: Block[] = [];
  const continuedText = new Set<Block>();
  let streamPos = 0;
  for (const item of message.content) {
    if (item.type !== "text" && item.type !== "thinking") {
      content.push(item);
      continue;
    }
    const block = item as Block & { text?: string; thinking?: string };
    const full = (item.type === "text" ? block.text : block.thinking) ?? "";
    // Empty assembled blocks carry nothing: drop them.
    if (full.length === 0) continue;
    // A streamed block of the same type whose text is a prefix of this one,
    // or that this one rewrites, was already delivered, at least partly.
    const streamed = delivered[streamPos];
    const extendsStreamed = streamed && full.startsWith(streamed.text);
    const sameMessage = message.id && message.id === streamedMessageId;
    if (streamed?.type === item.type && (extendsStreamed || sameMessage)) {
      streamPos++;
      const remainder = extendsStreamed ? full.slice(streamed.text.length) : "";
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
