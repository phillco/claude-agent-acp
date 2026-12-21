import { describe, expect, it, vi } from "vitest";
import { client as acpClient } from "@agentclientprotocol/sdk/unstable";
import { ClaudeAcpAgent, v1AgentApp } from "../../v1/acp-agent.js";
import type { AcpClient } from "../../acp-client.js";
import { Pushable } from "../../utils.js";
import {
  mockSessionState,
  successfulResultMessage,
  userEcho,
  wrapQuery,
} from "./session-doubles.js";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>();
  const refused = () => {
    throw new Error("Unexpected real SDK call");
  };
  return {
    ...actual,
    query: vi.fn(refused),
    getSessionMessages: vi.fn(async () => []),
    getSubagentMessages: vi.fn(async () => []),
    listSessions: vi.fn(async () => []),
    getSessionInfo: vi.fn(async () => undefined),
    deleteSession: vi.fn(refused),
    forkSession: vi.fn(refused),
    importSessionToStore: vi.fn(refused),
  };
});

const SESSION = "test-session";
const idle = { type: "system", subtype: "session_state_changed", state: "idle" };
const text = (t: string) => ({ sessionId: SESSION, prompt: [{ type: "text" as const, text: t }] });
const REWIND_CAPABILITY = { _meta: { claudeCode: { rewindTurn: true } } };

/**
 * A session whose Claude Code echoes each prompt and answers it once the test
 * releases it, or ends it cancelled at an interrupt. `toolUse` streams a tool
 * use before the answer.
 */
function setup(options: { capable?: boolean; toolUse?: boolean } = {}) {
  const agent = new ClaudeAcpAgent({ sessionUpdate: async () => {} } as unknown as AcpClient, {
    log: () => {},
    error: () => {},
  });
  if (options.capable !== false) agent.clientCapabilities = REWIND_CAPABILITY as any;
  const input = new Pushable<any>();
  let interrupted = Promise.withResolvers<void>();
  let release = Promise.withResolvers<void>();
  const echoed: string[] = [];
  async function* messages() {
    for await (const message of input) {
      yield userEcho(message);
      echoed.push(message.uuid);
      if (options.toolUse) {
        yield {
          type: "assistant",
          parent_tool_use_id: null,
          uuid: `a-${message.uuid}`,
          session_id: SESSION,
          message: {
            id: `msg_${message.uuid}`,
            role: "assistant",
            content: [{ type: "tool_use", id: `tool-${message.uuid}`, name: "Bash", input: {} }],
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        };
      }
      const outcome = await Promise.race([
        interrupted.promise.then(() => "cancelled" as const),
        release.promise.then(() => "done" as const),
      ]);
      interrupted = Promise.withResolvers();
      release = Promise.withResolvers();
      yield outcome === "cancelled"
        ? successfulResultMessage({ subtype: "error_during_execution", is_error: true })
        : successfulResultMessage();
      yield idle;
    }
  }
  const query = wrapQuery(messages());
  query.interrupt = vi.fn(async () => interrupted.resolve());
  const session = mockSessionState({
    input,
    query,
    creationParams: { cwd: "/test", mcpServers: [] },
  });
  agent.sessions[SESSION] = session;
  return { agent, session, query, echoed, release: () => release.resolve() };
}

describe("prompt responses of a client that takes prompt uuids", () => {
  it("carry the turn's prompt uuid", async () => {
    const t = setup();
    const prompt = t.agent.prompt(text("hi"));
    await vi.waitFor(() => expect(t.echoed).toHaveLength(1));
    t.release();
    const response = await prompt;
    expect(response._meta?.claudeCode).toEqual({ promptUuid: t.echoed[0] });
  });

  it("stamp a client-chosen prompt uuid on the user message", async () => {
    const t = setup();
    const uuid = "0b9a3f8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    const prompt = t.agent.prompt({ ...text("hi"), _meta: { claudeCode: { promptUuid: uuid } } });
    await vi.waitFor(() => expect(t.echoed).toEqual([uuid]));
    t.release();
    expect((await prompt)._meta?.claudeCode).toEqual({ promptUuid: uuid });
  });

  it("ignore a client prompt uuid that isn't one", async () => {
    const t = setup();
    const prompt = t.agent.prompt({ ...text("hi"), _meta: { claudeCode: { promptUuid: "nope" } } });
    await vi.waitFor(() => expect(t.echoed).toHaveLength(1));
    expect(t.echoed[0]).not.toBe("nope");
    t.release();
    await prompt;
  });

  it("mark a prompt cancelled before it was queued alreadyClean", async () => {
    const t = setup();
    const response = await t.agent.prompt(text("hi"), "client", undefined, () => true);
    expect(response).toEqual({
      stopReason: "cancelled",
      _meta: { claudeCode: { promptUuid: expect.any(String), alreadyClean: true } },
    });
    expect(t.session.turnQueue ?? []).toHaveLength(0);
  });

  it("are unchanged for any other client", async () => {
    const t = setup({ capable: false });
    await expect(t.agent.prompt(text("hi"), "client", undefined, () => true)).resolves.toEqual({
      stopReason: "cancelled",
    });
  });
});

describe("_session/rewind_turn on the agent", () => {
  /** Runs one prompt to its end, cancelling it when `cancel` is set. */
  async function runTurn(t: ReturnType<typeof setup>, cancel: boolean) {
    const prompt = t.agent.prompt(text(`prompt ${t.echoed.length}`));
    await vi.waitFor(() => expect(t.session.activeTurn).toBeTruthy());
    if (cancel) await t.agent.cancel({ sessionId: SESSION });
    else t.release();
    const response = await prompt;
    return response._meta!.claudeCode as { promptUuid: string };
  }

  it("remembers a cancelled turn as the session's last settled prompt", async () => {
    const t = setup();
    const { promptUuid } = await runTurn(t, true);
    expect(t.session.lastSettledPrompt).toEqual({
      promptUuid,
      stopReason: "cancelled",
      hadToolUse: false,
      inserted: true,
      steeredUuids: [],
    });
  });

  it("refuses a turn that ran tools", async () => {
    const t = setup({ toolUse: true });
    const { promptUuid } = await runTurn(t, true);
    expect(t.session.lastSettledPrompt.hadToolUse).toBe(true);
    await expect(t.agent.rewindTurn({ sessionId: SESSION, promptUuid })).resolves.toEqual({
      rewound: false,
      reason: "The turn ran tools.",
    });
  });

  it("refuses a prompt that a later prompt superseded", async () => {
    const t = setup();
    const first = await runTurn(t, true);
    await runTurn(t, false);
    await expect(
      t.agent.rewindTurn({ sessionId: SESSION, promptUuid: first.promptUuid }),
    ).resolves.toMatchObject({ rewound: false, reason: expect.stringMatching(/not the last/) });
  });

  it("refuses while a turn is still running", async () => {
    const t = setup();
    const { promptUuid } = await runTurn(t, true);
    const running = t.agent.prompt(text("next"));
    await vi.waitFor(() => expect(t.session.activeTurn).toBeTruthy());
    await expect(t.agent.rewindTurn({ sessionId: SESSION, promptUuid })).resolves.toEqual({
      rewound: false,
      reason: "Claude is working. Try again when the turn ends.",
    });
    t.release();
    await running;
  });

  it("restarts the query at the prompt's parent once the transcript is cut", async () => {
    const t = setup();
    const { promptUuid } = await runTurn(t, true);
    const replace = vi
      .spyOn(t.agent as any, "replaceSessionQuery")
      .mockImplementation(async () => {});
    // The cut itself is TurnRewinder's (see turn-rewind.test.ts); here the
    // transcript is absent, so the echoed prompt only restarts the query.
    await expect(t.agent.rewindTurn({ sessionId: SESSION, promptUuid })).resolves.toEqual({
      rewound: true,
      alreadyClean: true,
    });
    expect(t.query.close).toHaveBeenCalled();
    // Without a point to resume at: the whole stored conversation.
    expect(replace).toHaveBeenCalledWith(SESSION, t.session, t.session.creationParams, undefined);
  });

  it("holds a prompt sent meanwhile for the query that the rewind starts", async () => {
    const t = setup();
    const { promptUuid } = await runTurn(t, true);
    const next = setup();
    const replacing = Promise.withResolvers<void>();
    const replace = vi.spyOn(t.agent as any, "replaceSessionQuery").mockImplementation(async () => {
      await replacing.promise;
      t.agent.sessions[SESSION] = next.session;
    });

    const rewind = t.agent.rewindTurn({ sessionId: SESSION, promptUuid });
    await vi.waitFor(() => expect(replace).toHaveBeenCalled());
    const prompt = t.agent.prompt(text("edited"));
    replacing.resolve();
    await expect(rewind).resolves.toMatchObject({ rewound: true });

    await vi.waitFor(() => expect(next.echoed).toHaveLength(1));
    next.release();
    await expect(prompt).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(t.echoed).toEqual([promptUuid]);
  });

  it("is routed for root sessions only, and advertised at initialize", async () => {
    let agent!: ClaudeAcpAgent;
    const connection = acpClient({ name: "rewind-test" }).connect(
      v1AgentApp({ log: () => {}, error: () => {} }, (created) => {
        agent = created;
      }),
    );
    try {
      const init = await connection.agent.request<any>("initialize", {
        protocolVersion: 1,
        clientCapabilities: REWIND_CAPABILITY,
      });
      expect(init.agentCapabilities._meta.claudeCode.rewindTurn).toBe(true);
      vi.spyOn((agent as any).announcedChildren, "has").mockReturnValue(true);
      await expect(
        connection.agent.request("_session/rewind_turn", { sessionId: "child", promptUuid: "p" }),
      ).rejects.toMatchObject({ code: -32602 });
      await expect(
        connection.agent.request("_session/rewind_turn", { sessionId: "child" }),
      ).rejects.toMatchObject({ code: -32602 });
    } finally {
      connection.close();
      await agent.dispose();
    }
  });
});
