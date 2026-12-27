import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import { DENY_SAFETY_CHECKS_ENV, denyingSafetyChecks } from "../permissions/safety-checks.js";

const REASON = "Claude Code can't be sure it read this command the way the shell will.";

async function ask(mode: string | undefined, fields: Record<string, unknown>) {
  const inner = vi.fn<CanUseTool>(async () => ({ behavior: "allow", updatedInput: {} }));
  const result = await denyingSafetyChecks(() => mode, inner)("Bash", { command: "x" }, {
    signal: new AbortController().signal,
    toolUseID: "toolu_1",
    requestId: "r1",
    ...fields,
  } as Parameters<CanUseTool>[2]);
  return { result, asked: inner.mock.calls.length === 1 };
}

describe("denyingSafetyChecks", () => {
  beforeEach(() => vi.stubEnv(DENY_SAFETY_CHECKS_ENV, undefined));
  afterEach(() => vi.unstubAllEnvs());

  const check = { decisionReasonType: "safetyCheck", decisionReason: REASON };

  it.each(["bypassPermissions", "auto"])(
    "denies a safety check in %s with its reason",
    async (m) => {
      const { result, asked } = await ask(m, check);
      expect(asked).toBe(false);
      expect(result).toMatchObject({ behavior: "deny", message: expect.stringContaining(REASON) });
    },
  );

  it("denies a safety check nested in a compound command", async () => {
    const nested = { decisionReasonType: "subcommandResults", decisionReason: REASON };
    expect((await ask("auto", nested)).asked).toBe(false);
  });

  it.each([
    ["default mode", "default", check],
    ["acceptEdits mode", "acceptEdits", check],
    ["an unknown mode", undefined, check],
    ["an ask rule", "bypassPermissions", { decisionReasonType: "rule" }],
    ["an ask rule on a checked command", "auto", { ...check, matchedAskRule: { source: "user" } }],
    ["a compound without a check", "auto", { decisionReasonType: "subcommandResults" }],
    ["an unavailable classifier", "auto", { ...check, autoModeUnchecked: true }],
    ["a request without a reason type", "bypassPermissions", {}],
  ])("asks the client for %s", async (_name, mode, fields) => {
    expect((await ask(mode, fields)).asked).toBe(true);
  });

  it("asks the client when turned off", async () => {
    vi.stubEnv(DENY_SAFETY_CHECKS_ENV, "0");
    expect((await ask("bypassPermissions", check)).asked).toBe(true);
  });
});
