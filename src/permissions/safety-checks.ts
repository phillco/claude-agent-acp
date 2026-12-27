import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";

/** Set to `0` to ask the client about safety checks instead of denying them. */
export const DENY_SAFETY_CHECKS_ENV = "CLAUDE_AGENT_ACP_DENY_SAFETY_CHECKS";

/** The modes a user picks so that Claude works without asking them. */
const UNATTENDED_MODES: ReadonlySet<string> = new Set(["bypassPermissions", "auto"]);

/** The options of `canUseTool` that the SDK passes but does not declare (0.3.354). */
type UndeclaredOptions = { decisionReasonType?: string; autoModeUnchecked?: boolean };

/**
 * Whether one of Claude Code's own safety checks forced the request, such as a
 * command that it cannot parse. False when the user's ask rule matched too
 * (`matchedAskRule`): that rule asks for a person. Also false when auto mode's
 * classifier could not run (`autoModeUnchecked`).
 *
 * A compound command can report `subcommandResults` instead of `safetyCheck`.
 * It has a `decisionReason` only when a safety check is nested in it.
 */
function isSafetyCheck(options: Parameters<CanUseTool>[2]): boolean {
  const { decisionReasonType, autoModeUnchecked } = options as UndeclaredOptions;
  if (options.matchedAskRule !== undefined || autoModeUnchecked) return false;
  return (
    decisionReasonType === "safetyCheck" ||
    (decisionReasonType === "subcommandResults" && !!options.decisionReason)
  );
}

/**
 * In bypassPermissions and auto mode, denies a call that a safety check stopped
 * instead of passing it to `inner`, which asks the client. Claude Code runs
 * these checks even in bypassPermissions, and an unanswered request blocks the
 * session. The denial tells the model why, so it can continue another way.
 */
export function denyingSafetyChecks(currentMode: () => string | undefined, inner: CanUseTool) {
  const denyChecks: CanUseTool = async (toolName, toolInput, options) => {
    if (
      process.env[DENY_SAFETY_CHECKS_ENV] === "0" ||
      !UNATTENDED_MODES.has(currentMode() ?? "") ||
      !isSafetyCheck(options)
    ) {
      return inner(toolName, toolInput, options);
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
  };
  return denyChecks;
}
