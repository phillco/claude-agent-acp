import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStatusReporter } from "../auth-status-reporter.js";
import { gatewayAuthStatus, notLoggedInAuthStatus } from "../auth-status.js";
import { forgetKnownModels } from "../known-models.js";

vi.mock("../known-models.js", () => ({ forgetKnownModels: vi.fn() }));

function reporter(
  onAccountChange: () => void,
  push = vi.fn(),
  pushAcp = vi.fn(),
): AuthStatusReporter {
  return new AuthStatusReporter({
    push,
    pushAcp,
    logger: { log: () => {}, error: () => {} },
    gatewayLogin: () => false,
    providerOverride: () => false,
    onAccountChange,
  });
}

describe("AuthStatusReporter and the known models", () => {
  beforeEach(() => vi.clearAllMocks());

  it("refreshes only the ACP expiry and drops it on refusal", async () => {
    const onAccountChange = vi.fn();
    const push = vi.fn();
    const pushAcp = vi.fn();
    const status = reporter(onAccountChange, push, pushAcp);
    const login = { kind: "account" as const, label: "Claude Max", account: { plan: "max" } };
    const loginExpiresAt = "2027-02-23T19:53:41.232Z";
    status.set({ ...login, loginExpiresAt: "2027-01-23T19:53:41.232Z" });
    status.set({ ...login, loginExpiresAt });
    status.publishSessionAccount({ subscriptionType: "max" });
    await Promise.resolve();
    expect(push.mock.calls).toEqual([[login]]);
    expect(pushAcp).toHaveBeenCalledTimes(2);
    expect(pushAcp.mock.lastCall?.[0]).toMatchObject({
      accounts: [{ _meta: { claudeCode: { loginExpiresAt } } }],
    });
    status.set({ ...login, loginExpiresAt }, true);
    await Promise.resolve();
    expect(status.current).toEqual(login);
    expect(pushAcp).toHaveBeenLastCalledWith({ state: "unauthenticated" });
    expect(forgetKnownModels).not.toHaveBeenCalled();
    expect(onAccountChange).not.toHaveBeenCalled();
  });

  it("forgets the known models at a login or a logout, and both forgets them and reports an account change when the login changes", () => {
    const onAccountChange = vi.fn();
    const status = reporter(onAccountChange);

    status.set(notLoggedInAuthStatus());
    status.set(notLoggedInAuthStatus());
    expect(forgetKnownModels).not.toHaveBeenCalled();
    expect(onAccountChange).not.toHaveBeenCalled();

    status.set(gatewayAuthStatus("https://gateway.example"));
    expect(forgetKnownModels).toHaveBeenCalledOnce();
    expect(onAccountChange).toHaveBeenCalledOnce();

    // A login or a logout that has not changed the identity yet.
    status.changed();
    expect(forgetKnownModels).toHaveBeenCalledTimes(2);
    expect(onAccountChange).toHaveBeenCalledOnce();

    // The CLI probe and a session name the plan of the same login differently.
    const account = (plan: string) => ({
      kind: "account" as const,
      label: "Claude Ultra",
      account: { plan, email: "dev@example.com" },
    });
    status.set(account("Claude Ultra"));
    status.set(account("max"));
    expect(onAccountChange).toHaveBeenCalledTimes(2);
  });
});
