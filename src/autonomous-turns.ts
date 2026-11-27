import { randomUUID } from "node:crypto";

/** The client takes stable IDs for turns that Claude Code starts without an ACP prompt. */
export function clientSupportsAutonomousTurns(
  capabilities?: { _meta?: Record<string, unknown> | null } | null,
): boolean {
  const claudeCode = capabilities?._meta?.claudeCode as { autonomousTurns?: unknown } | undefined;
  return claudeCode?.autonomousTurns === true;
}

export function newAutonomousTurnId(): string {
  return `autonomous-turn-${randomUUID()}`;
}
