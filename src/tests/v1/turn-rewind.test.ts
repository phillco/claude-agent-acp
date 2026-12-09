import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeProjectPath } from "../../session-index/project-dirs.js";
import {
  parseRewindTurnRequest,
  TurnRewinder,
  waitForQueryProcessExit,
  type RewindableSession,
  type Respawn,
  type SettledPrompt,
  type TurnRewindHost,
} from "../../v1/turn-rewind.js";
import { transcriptAssistant, transcriptUser, writeTranscript } from "../helpers.js";

const SESSION_ID = "6f1f8a52-1b2c-4d3e-8f40-5a6b7c8d9e0f";
const PROMPT = "prompt-uuid";

type FakeSession = RewindableSession & { id: number };

let configDir: string;
let cwd: string;
let projectDir: string;
let originalConfigDir: string | undefined;

beforeEach(async () => {
  configDir = await fs.mkdtemp(path.join(os.tmpdir(), "rewind-config-"));
  cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "rewind-cwd-")));
  projectDir = path.join(configDir, "projects", encodeProjectPath(cwd));
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
});

afterEach(async () => {
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
  await fs.rm(configDir, { recursive: true, force: true });
  await fs.rm(cwd, { recursive: true, force: true });
});

const transcriptPath = () => path.join(projectDir, `${SESSION_ID}.jsonl`);

function cancelled(overrides: Partial<SettledPrompt> = {}): SettledPrompt {
  return {
    promptUuid: PROMPT,
    stopReason: "cancelled",
    hadToolUse: false,
    inserted: true,
    steeredUuids: [],
    ...overrides,
  };
}

/** A host over one session, which records what the rewind does to it. */
function setup(overrides: Partial<FakeSession> = {}) {
  let next = 0;
  const session: FakeSession = {
    id: next++,
    cwd,
    query: {},
    lastSettledPrompt: cancelled(),
    titles: { storedTitle: undefined },
    ...overrides,
  };
  const state = { current: session as FakeSession | undefined };
  const respawns: Respawn[] = [];
  const order: string[] = [];
  const host = {
    session: () => state.current,
    serialize: <T>(_: string, change: () => Promise<T>) => change(),
    cancelsSettled: vi.fn(async () => {
      order.push("cancelsSettled");
    }),
    busyReason: vi.fn((): string | undefined => undefined),
    closeQuery: vi.fn((closing: FakeSession) => {
      order.push("closeQuery");
      closing.queryClosed = true;
    }),
    respawn: vi.fn(async (_id: string, _previous: FakeSession, how: Respawn) => {
      order.push(`respawn:${how.kind}`);
      respawns.push(how);
      state.current = { ...session, id: next++, queryClosed: false, lastSettledPrompt: undefined };
    }),
    rewriteTranscript: vi.fn(async (_: string, mutation: () => Promise<unknown>) => {
      order.push("rewrite");
      return mutation();
    }) as unknown as TurnRewindHost<FakeSession>["rewriteTranscript"],
    deleteStoredSession: vi.fn(async () => {
      await fs.rm(transcriptPath(), { force: true });
      await fs.rm(path.join(projectDir, SESSION_ID), { recursive: true, force: true });
    }),
    restoreTitle: vi.fn(async () => {}),
    logError: vi.fn(),
  } satisfies TurnRewindHost<FakeSession>;
  const rewinder = new TurnRewinder<FakeSession>(host, 200);
  return { session, state, host, respawns, order, rewinder };
}

type RewriteMutation = (sessionId: string, mutation: () => Promise<unknown>) => Promise<unknown>;

const rewind = (rewinder: TurnRewinder<FakeSession>, promptUuid = PROMPT) =>
  rewinder.rewind({ sessionId: SESSION_ID, promptUuid });

/** Turn 1 answered, then a cancelled turn 2 with `after` stored after its prompt. */
async function writeTurnTwo(after: Record<string, unknown>[] = []) {
  await writeTranscript(projectDir, SESSION_ID, [
    { type: "custom-title", customTitle: "Kept title", sessionId: SESSION_ID },
    transcriptUser("u1", "first"),
    transcriptAssistant("a1", "first answer"),
    transcriptUser(PROMPT, "second", { promptId: TURN_PROMPT_ID }),
    ...after,
  ]);
}

/** The `promptId` Claude Code stamps on every user record of the cancelled turn. */
const TURN_PROMPT_ID = "turn-prompt-id";

/** The interruption record as Claude Code 2.1.318 stores it after the turn's last record. */
const interruptMarker = transcriptUser("int", "", {
  message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
  promptId: TURN_PROMPT_ID,
  interruptedMessageId: "msg_a2",
});

async function readRecords(): Promise<Record<string, unknown>[]> {
  const text = await fs.readFile(transcriptPath(), "utf8");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe("parseRewindTurnRequest", () => {
  it.each([
    [null],
    [{ sessionId: "s" }],
    [{ promptUuid: "p" }],
    [{ sessionId: " ", promptUuid: "p" }],
  ])("rejects %j", (params) => {
    expect(() => parseRewindTurnRequest(params)).toThrow(/rewind turn params/);
  });

  it("trims both ids", () => {
    expect(parseRewindTurnRequest({ sessionId: " s ", promptUuid: " p " })).toEqual({
      sessionId: "s",
      promptUuid: "p",
    });
  });
});

describe("TurnRewinder refusals", () => {
  it.each<[string, Partial<FakeSession>, string, RegExp]>([
    [
      "a superseded prompt",
      { lastSettledPrompt: cancelled({ promptUuid: "newer" }) },
      PROMPT,
      /not the last settled prompt/,
    ],
    [
      "no settled prompt (an autonomous cycle ran since)",
      { lastSettledPrompt: undefined },
      PROMPT,
      /not the last settled prompt/,
    ],
    [
      "a turn that ended normally",
      { lastSettledPrompt: cancelled({ stopReason: "end_turn" }) },
      PROMPT,
      /Only a cancelled turn/,
    ],
    [
      "a failed turn",
      { lastSettledPrompt: cancelled({ stopReason: "failed" }) },
      PROMPT,
      /Only a cancelled turn/,
    ],
    [
      "a turn that ran tools",
      { lastSettledPrompt: cancelled({ hadToolUse: true }) },
      PROMPT,
      /ran tools/,
    ],
    [
      "a steered message",
      { lastSettledPrompt: cancelled({ steeredUuids: ["steer"] }) },
      "steer",
      /steered into a running turn/,
    ],
    [
      "a turn that took a steer",
      { lastSettledPrompt: cancelled({ steeredUuids: ["steer"] }) },
      PROMPT,
      /steered into the turn/,
    ],
    ["a closed query", { queryClosed: true }, PROMPT, /session has ended/],
  ])("refuses %s without touching the query", async (_, overrides, promptUuid, reason) => {
    await writeTurnTwo([interruptMarker]);
    const t = setup(overrides);
    const response = await rewind(t.rewinder, promptUuid);
    expect(response.rewound).toBe(false);
    expect(response.reason).toMatch(reason);
    expect(t.host.closeQuery).not.toHaveBeenCalled();
    expect(t.host.respawn).not.toHaveBeenCalled();
  });

  it("refuses while the session is busy, after the cancels in flight settled", async () => {
    const t = setup();
    t.host.busyReason.mockReturnValue("Claude is working. Try again when the turn ends.");
    await expect(rewind(t.rewinder)).resolves.toEqual({
      rewound: false,
      reason: "Claude is working. Try again when the turn ends.",
    });
    expect(t.host.cancelsSettled).toHaveBeenCalledBefore(t.host.busyReason);
    expect(t.host.closeQuery).not.toHaveBeenCalled();
  });

  it("fails an unknown session with session not found", async () => {
    const t = setup();
    t.state.current = undefined;
    await expect(rewind(t.rewinder)).rejects.toMatchObject({ code: -32002 });
  });
});

describe("TurnRewinder: prompt not stored", () => {
  it("answers alreadyClean without restarting when Claude Code never took the prompt in", async () => {
    await writeTranscript(projectDir, SESSION_ID, [transcriptUser("u1", "first")]);
    const t = setup({
      lastSettledPrompt: cancelled({ inserted: false }),
      sentUserUuids: new Set([PROMPT]),
    });
    await expect(rewind(t.rewinder)).resolves.toEqual({ rewound: true, alreadyClean: true });
    expect(t.host.closeQuery).not.toHaveBeenCalled();
    expect(t.host.respawn).not.toHaveBeenCalled();
  });

  it("restarts the query when Claude Code echoed the prompt but never stored it", async () => {
    const t = setup({
      lastSettledPrompt: cancelled({ inserted: false }),
      sentUserUuids: new Set(),
    });
    await expect(rewind(t.rewinder)).resolves.toEqual({ rewound: true, alreadyClean: true });
    expect(t.respawns).toEqual([{ kind: "resume" }]);
  });
});

describe("TurnRewinder: turn 2+", () => {
  it("cuts the transcript at the prompt, keeps later titles, and resumes at its parent", async () => {
    await writeTurnTwo([
      transcriptAssistant("a2", "partial"),
      interruptMarker,
      { type: "custom-title", customTitle: "Renamed later", sessionId: SESSION_ID },
      { type: "agent-name", agentName: "Renamed later", sessionId: SESSION_ID },
      { type: "last-prompt", lastPrompt: "second", sessionId: SESSION_ID },
    ]);
    const t = setup();
    await expect(rewind(t.rewinder)).resolves.toEqual({ rewound: true, historyChanged: true });

    const records = await readRecords();
    expect(records.map((r) => r.uuid ?? r.type)).toEqual([
      "custom-title",
      "u1",
      "a1",
      "custom-title",
      "agent-name",
    ]);
    expect(JSON.stringify(records)).not.toContain(PROMPT);
    expect(records[3]).toMatchObject({ customTitle: "Renamed later" });
    expect(t.respawns).toEqual([{ kind: "resumeAt", uuid: "a1" }]);
    expect(t.order).toEqual(["cancelsSettled", "closeQuery", "rewrite", "respawn:resumeAt"]);
  });

  it.each<[string, Record<string, unknown>]>([
    [
      "tool execution",
      {
        ...transcriptAssistant("a2", ""),
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }],
        },
      },
    ],
    [
      "a task notification",
      transcriptUser("n", "<task-notification>done</task-notification>", {
        origin: { kind: "task-notification" },
      }),
    ],
    ["another user message", transcriptUser("u3", "queued prompt", { origin: { kind: "human" } })],
    ["a subagent entry", { ...transcriptAssistant("s1", "sub"), isSidechain: true }],
    [
      "another user message",
      { type: "attachment", uuid: "q", attachment: { type: "queued_command", prompt: "x" } },
    ],
    // Human messages that quote the interruption text.
    ...[
      { origin: { kind: "human" }, promptId: "later-prompt-id" },
      { promptId: "later-prompt-id" },
      { parentUuid: "u1" },
    ].map((extra): [string, Record<string, unknown>] => [
      "another user message",
      transcriptUser("u3", "", {
        ...extra,
        message: {
          role: "user",
          content: [{ type: "text", text: "[Request interrupted by user]" }],
        },
      }),
    ]),
    [
      "another user message",
      transcriptUser("u3", "[Request interrupted by user] then carry on", {
        promptId: TURN_PROMPT_ID,
      }),
    ],
  ])(
    "keeps the transcript and resumes plainly when it has %s after the prompt",
    async (what, record) => {
      await writeTurnTwo([interruptMarker, record]);
      const before = await fs.readFile(transcriptPath(), "utf8");
      const t = setup();
      const response = await rewind(t.rewinder);
      expect(response).toEqual({
        rewound: false,
        reason: `intervening session activity (${what} after the prompt)`,
      });
      expect(await fs.readFile(transcriptPath(), "utf8")).toBe(before);
      expect(t.respawns).toEqual([{ kind: "resume" }]);
    },
  );

  it("still reports the rewind when resuming at the parent fails and a plain resume works", async () => {
    await writeTurnTwo([interruptMarker]);
    const t = setup();
    t.host.respawn.mockRejectedValueOnce(new Error("resume refused"));
    await expect(rewind(t.rewinder)).resolves.toEqual({ rewound: true, historyChanged: true });
    expect(t.host.respawn.mock.calls.map((call) => call[2])).toEqual([
      { kind: "resumeAt", uuid: "a1" },
      { kind: "resume" },
    ]);
  });

  it("reports the changed history when the query cannot start again at all", async () => {
    await writeTurnTwo([interruptMarker]);
    const t = setup();
    t.host.respawn.mockRejectedValue(new Error("spawn failed"));
    const response = await rewind(t.rewinder);
    expect(response).toMatchObject({ rewound: false, historyChanged: true });
    expect(response.reason).toMatch(/spawn failed/);
    expect(JSON.stringify(await readRecords())).not.toContain(PROMPT);
  });

  it("reports the changed history when the transcript rewrite and the restart both fail", async () => {
    await writeTurnTwo([interruptMarker]);
    const t = setup();
    vi.mocked(t.host.rewriteTranscript as RewriteMutation).mockImplementationOnce(
      async (_, mutation) => {
        await mutation();
        throw new Error("index invalidation failed");
      },
    );
    t.host.respawn.mockRejectedValue(new Error("spawn failed"));
    const response = await rewind(t.rewinder);
    expect(response).toMatchObject({ rewound: false, historyChanged: true });
    expect(response.reason).toMatch(/index invalidation failed.*spawn failed/);
  });

  it("cuts nothing when the old process does not exit in time", async () => {
    await writeTurnTwo([interruptMarker]);
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    const t = setup({ query: { transport: { process: child } } });
    const before = await fs.readFile(transcriptPath(), "utf8");
    await expect(rewind(t.rewinder)).resolves.toMatchObject({
      rewound: false,
      reason: expect.stringMatching(/did not exit/),
    });
    expect(await fs.readFile(transcriptPath(), "utf8")).toBe(before);
    expect(t.respawns).toEqual([{ kind: "resume" }]);
  });

  it("inspects the transcript the old process left at its exit", async () => {
    await writeTurnTwo([interruptMarker]);
    const child = Object.assign(new EventEmitter(), { exitCode: null as number | null });
    const t = setup({ query: { transport: { process: child } } });
    t.host.closeQuery.mockImplementation((closing) => {
      closing.queryClosed = true;
      // The process stores a tool use while it shuts down.
      void fs
        .appendFile(
          transcriptPath(),
          JSON.stringify({
            type: "user",
            uuid: "late",
            message: { content: [{ type: "tool_result" }] },
          }) + "\n",
        )
        .then(() => {
          child.exitCode = 0;
          child.emit("exit", 0, null);
        });
    });
    await expect(rewind(t.rewinder)).resolves.toMatchObject({ rewound: false });
    expect(JSON.stringify(await readRecords())).toContain(PROMPT);
  });
});

describe("TurnRewinder: turn 1", () => {
  async function writeTurnOne(after: Record<string, unknown>[] = []) {
    await writeTranscript(projectDir, SESSION_ID, [
      { type: "queue-operation", operation: "enqueue", sessionId: SESSION_ID },
      transcriptUser(PROMPT, "first", { promptId: TURN_PROMPT_ID }),
      interruptMarker,
      ...after,
    ]);
  }

  it("deletes the session and starts a fresh query under the same id", async () => {
    await writeTurnOne([
      { type: "ai-title", aiTitle: "From the cancelled prompt", sessionId: SESSION_ID },
    ]);
    const t = setup();
    await expect(rewind(t.rewinder)).resolves.toEqual({ rewound: true, historyChanged: true });
    expect(t.host.deleteStoredSession).toHaveBeenCalledWith(SESSION_ID, cwd);
    await expect(fs.access(transcriptPath())).rejects.toThrow();
    expect(t.respawns).toEqual([{ kind: "fresh" }]);
    expect(t.host.restoreTitle).not.toHaveBeenCalled();
  });

  it.each([
    [
      "the client's stored title",
      { titles: { storedTitle: "Client title" } },
      undefined,
      "Client title",
    ],
    ["the title sidecar", {}, "Sidecar title", "Sidecar title"],
  ])("restores %s", async (_, overrides, sidecar, title) => {
    await writeTurnOne();
    if (sidecar) {
      await fs.mkdir(path.join(projectDir, SESSION_ID), { recursive: true });
      await fs.writeFile(
        path.join(projectDir, SESSION_ID, "custom-title.json"),
        JSON.stringify({ customTitle: sidecar }),
      );
    }
    const t = setup(overrides);
    await expect(rewind(t.rewinder)).resolves.toMatchObject({ rewound: true });
    expect(t.host.restoreTitle).toHaveBeenCalledWith(SESSION_ID, title);
    expect(t.order.at(-1)).toBe("respawn:fresh");
  });

  it("keeps a session that has other entries", async () => {
    await writeTranscript(projectDir, SESSION_ID, [
      transcriptAssistant("a0", "orphan"),
      { ...transcriptUser(PROMPT, "first"), parentUuid: null },
      interruptMarker,
    ]);
    const t = setup();
    await expect(rewind(t.rewinder)).resolves.toEqual({
      rewound: false,
      reason: "session has other entries",
    });
    expect(t.host.deleteStoredSession).not.toHaveBeenCalled();
    expect(t.respawns).toEqual([{ kind: "resume" }]);
  });

  it("keeps a session with tool execution after the prompt", async () => {
    await writeTurnOne([
      transcriptUser("r", "", { message: { content: [{ type: "tool_result" }] } }),
    ]);
    const t = setup();
    await expect(rewind(t.rewinder)).resolves.toMatchObject({ rewound: false });
    expect(t.host.deleteStoredSession).not.toHaveBeenCalled();
  });
});

describe("waitForQueryProcessExit", () => {
  it("counts a query without a process transport as exited", async () => {
    await expect(waitForQueryProcessExit({}, 10)).resolves.toBe(true);
  });

  it("waits for the exit event", async () => {
    const child = Object.assign(new EventEmitter(), { exitCode: null });
    const waiting = waitForQueryProcessExit({ transport: { process: child } }, 1000);
    child.emit("exit", 0, null);
    await expect(waiting).resolves.toBe(true);
  });
});
