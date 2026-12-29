import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import { DENY_SAFETY_CHECKS_ENV, safetyCheckDenial } from "../permissions/safety-checks.js";

const REASON = "Claude Code can't be sure it read this command the way the shell will.";

function denial(mode: string, fields: Record<string, unknown>) {
  return safetyCheckDenial(mode, "Bash", {
    signal: new AbortController().signal,
    toolUseID: "toolu_1",
    requestId: "r1",
    ...fields,
  } as Parameters<CanUseTool>[2]);
}

describe("safetyCheckDenial", () => {
  beforeEach(() => vi.stubEnv(DENY_SAFETY_CHECKS_ENV, undefined));
  afterEach(() => vi.unstubAllEnvs());

  const check = { decisionReasonType: "safetyCheck", decisionReason: REASON };

  it.each(["bypassPermissions", "auto"])("denies a safety check in %s with its reason", (m) => {
    const result = denial(m, check);
    expect(result).toMatchObject({ behavior: "deny", message: expect.stringContaining(REASON) });
  });

  it("denies a safety check nested in a compound command", () => {
    const nested = { decisionReasonType: "subcommandResults", decisionReason: REASON };
    expect(denial("auto", nested)).toMatchObject({ behavior: "deny" });
  });

  it.each([
    ["default mode", "default", check],
    ["acceptEdits mode", "acceptEdits", check],
    ["an unknown mode", "unknown", check],
    ["an ask rule", "bypassPermissions", { decisionReasonType: "rule" }],
    ["an ask rule on a checked command", "auto", { ...check, matchedAskRule: { source: "user" } }],
    ["a compound without a check", "auto", { decisionReasonType: "subcommandResults" }],
    ["an unavailable classifier", "auto", { ...check, autoModeUnchecked: true }],
    ["an aborted request", "bypassPermissions", { ...check, signal: AbortSignal.abort() }],
    ["a request without a reason type", "bypassPermissions", {}],
  ])("asks the client for %s", (_name, mode, fields) => {
    expect(denial(mode, fields)).toBeUndefined();
  });

  it.each([undefined, "0"])("keeps the dangerous rm guidance with opt-out set to %s", (setting) => {
    vi.stubEnv(DENY_SAFETY_CHECKS_ENV, setting);
    const removal = { ...check, decisionReason: "Dangerous rm operation on critical path: /x" };
    expect(denial("bypassPermissions", removal)).toMatchObject({
      behavior: "deny",
      message: expect.stringContaining('"${VAR:?}"/path'),
    });
  });

  it("asks the client when turned off", () => {
    vi.stubEnv(DENY_SAFETY_CHECKS_ENV, "0");
    expect(denial("bypassPermissions", check)).toBeUndefined();
  });
});
