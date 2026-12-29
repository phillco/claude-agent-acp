import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { bypassRemovalDenial } from "./bypass-removal-denial.js";

/** Set to `0` to ask about other checks. Bypass still denies dangerous removals. */
export const DENY_SAFETY_CHECKS_ENV = "CLAUDE_AGENT_ACP_DENY_SAFETY_CHECKS";

/** The modes a user picks so that Claude works without asking them. */
const UNATTENDED_MODES: ReadonlySet<string> = new Set(["bypassPermissions", "auto"]);

/** The SDK passes the reason type but does not declare it (0.3.358). */
type SafetyAsk = Parameters<CanUseTool>[2] & { decisionReasonType?: string };

/**
 * Whether one of Claude Code's own safety checks forced the request, such as a
 * command that it cannot parse. False when the user's ask rule matched too
 * (`matchedAskRule`): that rule asks for a person. Also false when auto mode's
 * classifier could not run (`autoModeUnchecked`).
 *
 * A compound command can report `subcommandResults` instead of `safetyCheck`.
 * It has a `decisionReason` only when a safety check is nested in it.
 */
function isSafetyCheck(options: SafetyAsk): boolean {
  const { decisionReasonType, autoModeUnchecked } = options;
  if (options.matchedAskRule !== undefined || autoModeUnchecked) return false;
  return (
    decisionReasonType === "safetyCheck" ||
    (decisionReasonType === "subcommandResults" && !!options.decisionReason)
  );
}

/** Prefer the specific removal guidance even when general denials are disabled. */
export function safetyCheckDenial(
  mode: string,
  toolName: string,
  options: Parameters<CanUseTool>[2],
): PermissionResult | undefined {
  const removal = bypassRemovalDenial(mode, options);
  if (removal) return removal;
  if (
    options.signal.aborted ||
    process.env[DENY_SAFETY_CHECKS_ENV] === "0" ||
    !UNATTENDED_MODES.has(mode) ||
    !isSafetyCheck(options)
  ) {
    return undefined;
  }
  const reason = options.decisionReason ? ` Its reason: ${options.decisionReason}` : "";
  return {
    behavior: "deny",
    message:
      `A Claude Code safety check stopped this ${toolName} call, so it was denied automatically, ` +
      `without asking the user.${reason}\n\n` +
      "Continue the task another way: for example, split the command into simpler ones, or avoid " +
      "shell-specific syntax. Don't disguise the same action to get past the check. If the task " +
      "needs exactly this action, tell the user what to run and why.",
    toolUseID: options.toolUseID,
  };
}
