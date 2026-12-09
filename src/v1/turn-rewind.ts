/**
 * `_session/rewind_turn`: takes a freshly cancelled top-level prompt back out
 * of the session, both from the live Claude Code query and from its transcript
 * `<sessionId>.jsonl`, so neither the next turn nor a later `session/load`
 * sees it.
 *
 * {@link TurnRewinder} owns the flow; the agent supplies its session state and
 * query lifecycle through {@link TurnRewindHost}. What happens depends on the
 * transcript (see {@link inspectTranscript}):
 *
 * - The prompt is not in it and Claude Code never took the prompt in: nothing
 *   to undo (`alreadyClean`), and the query keeps running.
 * - Its record has a parent (turn 2+): the query is closed, the transcript is
 *   cut at the start of the prompt's line, and the query resumes at the parent.
 * - Its record has no parent (turn 1) and the transcript holds nothing else:
 *   the query is closed, the session deleted, and a fresh query starts under
 *   the same id.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { projectsRoot } from "../paths.js";
import { findTranscript } from "../resumed-session.js";
import { canonicalPath, encodeProjectPath, exists } from "../session-index/project-dirs.js";
import type { StopReason } from "./turn-events.js";

export const REWIND_TURN_METHOD = "_session/rewind_turn";

/** The client reads `_meta.claudeCode.promptUuid` (and `alreadyClean`) on
 *  its prompt responses: it sent `_meta.claudeCode.rewindTurn: true` in its
 *  initialize capabilities. Other clients get their responses unchanged. */
export function clientTakesPromptUuids(
  capabilities?: { _meta?: Record<string, unknown> | null } | null,
): boolean {
  const claudeCode = capabilities?._meta?.claudeCode as { rewindTurn?: unknown } | undefined;
  return claudeCode?.rewindTurn === true;
}

export type RewindTurnRequest = {
  sessionId: string;
  promptUuid: string;
};

export type RewindTurnResponse = {
  rewound: boolean;
  /** Nothing of the prompt reached the transcript, so nothing was cut. */
  alreadyClean?: boolean;
  /** The transcript was cut or deleted. Set even when the query could not
   *  start again afterwards (`rewound: false`): the stored history changed. */
  historyChanged?: boolean;
  /** Why the prompt was not rewound. */
  reason?: string;
};

export function parseRewindTurnRequest(value: unknown): RewindTurnRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw RequestError.invalidParams(undefined, "rewind turn params must be an object");
  }
  const params = value as Record<string, unknown>;
  const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
  const promptUuid = typeof params.promptUuid === "string" ? params.promptUuid.trim() : "";
  if (!sessionId) {
    throw RequestError.invalidParams(undefined, "rewind turn params require a non-empty sessionId");
  }
  if (!promptUuid) {
    throw RequestError.invalidParams(
      undefined,
      "rewind turn params require a non-empty promptUuid",
    );
  }
  return { sessionId, promptUuid };
}

/** What a session remembers of its last settled prompt turn: the only turn a
 *  rewind can take back. A model cycle that Claude Code starts on its own
 *  clears it. */
export type SettledPrompt = {
  promptUuid: string;
  /** `failed` when the turn failed instead of ending with a stop reason. */
  stopReason: StopReason | "failed";
  /** A tool use started during the turn. */
  hadToolUse: boolean;
  /** Claude Code took the prompt in (`TurnEvents.inserted`), so its live
   *  conversation holds the prompt even before the transcript does. */
  inserted: boolean;
  /** Messages steered into the turn (`_session/steering`). */
  steeredUuids: readonly string[];
};

/** Why `candidate` cannot be rewound as `promptUuid`, or undefined when it can. */
export function settledPromptRefusal(
  candidate: SettledPrompt | undefined,
  promptUuid: string,
): string | undefined {
  if (candidate?.steeredUuids.includes(promptUuid)) {
    return "The prompt was steered into a running turn and cannot be rewound on its own.";
  }
  if (!candidate || candidate.promptUuid !== promptUuid) {
    return "The prompt is not the last settled prompt of the session.";
  }
  if (candidate.stopReason !== "cancelled") return "Only a cancelled turn can be rewound.";
  if (candidate.hadToolUse) return "The turn ran tools.";
  if (candidate.steeredUuids.length > 0) return "Messages were steered into the turn.";
  return undefined;
}

/** Records kept when the transcript is cut: a title set after the cancelled
 *  prompt was written must survive the cut. */
const KEPT_METADATA_TYPES = new Set(["custom-title", "agent-name"]);

/** The texts of the user message Claude Code stores when a turn is interrupted. */
const INTERRUPT_TEXTS = new Set([
  "[Request interrupted by user]",
  "[Request interrupted by user for tool use]",
]);

const TOOL_BLOCK_TYPES = new Set([
  "tool_use",
  "server_tool_use",
  "mcp_tool_use",
  "tool_result",
  "web_search_tool_result",
  "mcp_tool_result",
]);

type TranscriptRecord = Record<string, unknown>;

type TranscriptLine = { offset: number; text: string; record?: TranscriptRecord };

/** What a transcript allows a rewind of a prompt to do. */
export type TranscriptCut =
  /** The transcript does not exist or has no record of the prompt. */
  | { kind: "absent" }
  /** Something other than the cancelled turn is in the range a rewind would drop. */
  | { kind: "foreign"; reason: string }
  /** Turn 2+: cut at `offset`, append `keep`, and resume at `parentUuid`. */
  | { kind: "truncate"; offset: number; parentUuid: string; keep: string[] }
  /** Turn 1: the transcript holds this turn and metadata only. */
  | { kind: "onlyTurn" };

const ABSENT: TranscriptCut = { kind: "absent" };

function contentBlocks(record: TranscriptRecord): unknown[] {
  const message = record.message as { content?: unknown } | undefined;
  return Array.isArray(message?.content) ? message.content : [];
}

function contentText(record: TranscriptRecord): string {
  const message = record.message as { content?: unknown } | undefined;
  if (typeof message?.content === "string") return message.content;
  return contentBlocks(record)
    .flatMap((block) => {
      const text = (block as { text?: unknown } | null)?.text;
      return typeof text === "string" ? [text] : [];
    })
    .join("\n");
}

function originKind(record: TranscriptRecord): string | undefined {
  const origin = record.origin;
  if (typeof origin === "string") return origin;
  const kind = (origin as { kind?: unknown } | null | undefined)?.kind;
  return typeof kind === "string" ? kind : undefined;
}

/** The cancelled turn as stored so far: the uuids of the prompt and of the
 *  records after it that belong to the turn, and the prompt's `promptId`. */
type StoredTurn = { uuids: Set<string>; promptId: unknown };

/**
 * Whether `record` is the interruption marker Claude Code stored for the
 * cancelled turn. Claude Code writes it as a user message with one text block
 * of exactly an {@link INTERRUPT_TEXTS} text, no `origin` and no `isMeta`,
 * parented on a record of the turn. Recent versions also stamp the turn's
 * `promptId` on it; older ones omit it. A human message that quotes the text
 * has an `origin` (`{ kind: "human" }` from the SDK), its own `promptId`, or
 * other content.
 */
function isInterruptRecord(record: TranscriptRecord, turn: StoredTurn): boolean {
  if (record.origin !== undefined || record.isMeta === true) return false;
  const blocks = contentBlocks(record);
  const block = blocks[0] as { type?: unknown; text?: unknown } | undefined;
  if (blocks.length !== 1 || block?.type !== "text" || !INTERRUPT_TEXTS.has(String(block.text))) {
    return false;
  }
  if (typeof record.parentUuid !== "string" || !turn.uuids.has(record.parentUuid)) return false;
  return (
    typeof record.promptId !== "string" ||
    typeof turn.promptId !== "string" ||
    record.promptId === turn.promptId
  );
}

/** Why `record`, stored after the cancelled prompt, is not part of the
 *  cancelled turn; undefined when a rewind may drop it. */
function foreignRecordReason(record: TranscriptRecord, turn: StoredTurn): string | undefined {
  if (record.isSidechain === true) return "a subagent entry";
  const type = record.type;
  if (
    (type === "user" || type === "assistant") &&
    contentBlocks(record).some((block) =>
      TOOL_BLOCK_TYPES.has(String((block as { type?: unknown } | null)?.type)),
    )
  ) {
    return "tool execution";
  }
  if (type === "user") {
    const text = contentText(record);
    if (originKind(record) === "task-notification" || text.includes("<task-notification>")) {
      return "a task notification";
    }
    if (isInterruptRecord(record, turn)) return undefined;
    // Context Claude Code stores with the prompt itself, such as a hook's.
    if (record.isMeta === true && originKind(record) === undefined) return undefined;
    return "another user message";
  }
  if (
    type === "attachment" &&
    (record.attachment as { type?: unknown } | undefined)?.type === "queued_command"
  ) {
    return "another user message";
  }
  if (type === "system" && record.subtype === "compact_boundary") return "a compaction";
  return undefined;
}

async function readTranscriptLines(filePath: string): Promise<TranscriptLine[] | undefined> {
  let data: Buffer;
  try {
    data = await fs.readFile(filePath);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return undefined;
    throw error;
  }
  const lines: TranscriptLine[] = [];
  let start = 0;
  while (start < data.length) {
    let end = data.indexOf(0x0a, start);
    if (end === -1) end = data.length;
    const text = data.subarray(start, end).toString("utf8");
    let record: TranscriptRecord | undefined;
    if (text.trim()) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object") record = parsed as TranscriptRecord;
      } catch {
        // A torn last line is no record.
      }
    }
    lines.push({ offset: start, text, record });
    start = end + 1;
  }
  return lines;
}

/** Reads the transcript at `filePath` and decides what a rewind of
 *  `promptUuid` may do to it (see {@link TranscriptCut}). */
export async function inspectTranscript(
  filePath: string | undefined,
  promptUuid: string,
): Promise<TranscriptCut> {
  const lines = filePath ? await readTranscriptLines(filePath) : undefined;
  if (!lines) return ABSENT;
  const at = lines.findIndex(({ record }) => record?.type === "user" && record.uuid === promptUuid);
  if (at === -1) return ABSENT;
  const { offset, record: prompt } = lines[at]!;
  const turn: StoredTurn = { uuids: new Set([promptUuid]), promptId: prompt!.promptId };
  const keep: string[] = [];
  for (const { record, text } of lines.slice(at + 1)) {
    if (!record) continue;
    const reason = foreignRecordReason(record, turn);
    if (reason) {
      return {
        kind: "foreign",
        reason: `intervening session activity (${reason} after the prompt)`,
      };
    }
    if (typeof record.uuid === "string") turn.uuids.add(record.uuid);
    if (KEPT_METADATA_TYPES.has(String(record.type))) keep.push(text);
  }
  if (typeof prompt!.parentUuid === "string" && prompt!.parentUuid) {
    return { kind: "truncate", offset, parentUuid: prompt!.parentUuid, keep };
  }
  // Turn 1: no conversation may come before the prompt either.
  const conversation = new Set(["user", "assistant", "system"]);
  if (lines.slice(0, at).some(({ record }) => conversation.has(String(record?.type)))) {
    return { kind: "foreign", reason: "session has other entries" };
  }
  return { kind: "onlyTurn" };
}

/** The transcript Claude Code writes for the session running in `cwd`: the
 *  one in the project directory of `cwd`, else the session's transcript in
 *  any project directory (a session resumed from another one). */
export async function findSessionTranscript(
  sessionId: string,
  cwd: string,
): Promise<string | undefined> {
  const own = path.join(
    projectsRoot(),
    encodeProjectPath(await canonicalPath(cwd)),
    `${sessionId}.jsonl`,
  );
  return (await exists(own)) ? own : findTranscript(sessionId);
}

/** Cuts the transcript at `offset`, appends the lines `keep`, and syncs the
 *  file to disk. */
export async function truncateTranscript(
  filePath: string,
  offset: number,
  keep: readonly string[],
): Promise<void> {
  const handle = await fs.open(filePath, "r+");
  try {
    await handle.truncate(offset);
    if (keep.length > 0) {
      await handle.write(keep.map((line) => `${line}\n`).join(""), offset);
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The title in `<projectDir>/<sessionId>/custom-title.json` beside the
 *  transcript, which only a rename writes. */
export async function readTitleSidecar(transcriptPath: string): Promise<string | undefined> {
  const sessionId = path.basename(transcriptPath, ".jsonl");
  try {
    const raw = await fs.readFile(
      path.join(path.dirname(transcriptPath), sessionId, "custom-title.json"),
      "utf8",
    );
    const title = (JSON.parse(raw) as { customTitle?: unknown }).customTitle;
    return typeof title === "string" && title ? title : undefined;
  } catch {
    return undefined;
  }
}

type ChildLike = {
  exitCode: number | null;
  signalCode?: string | null;
  once(event: "exit", listener: () => void): unknown;
  off?(event: "exit", listener: () => void): unknown;
};

/**
 * Waits until the Claude Code process behind a closed `query` exits, for at
 * most `timeoutMs`. Returns false on timeout.
 *
 * The SDK has no public way to await the exit: `Query.close()` ends stdin and
 * kills the process only after a delay. The rewind must wait for it, or the
 * old process could append to the transcript after the cut, so this reads the
 * SDK's process transport (`query.transport.process`). A query without one
 * (another transport, or a test double) counts as exited.
 */
export async function waitForQueryProcessExit(query: unknown, timeoutMs: number): Promise<boolean> {
  const child = (query as { transport?: { process?: ChildLike } } | undefined)?.transport?.process;
  if (!child || typeof child.once !== "function") return true;
  if (child.exitCode !== null || (child.signalCode ?? null) !== null) return true;
  return new Promise<boolean>((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off?.("exit", onExit);
      resolve(false);
    }, timeoutMs);
    child.once("exit", onExit);
  });
}

/** The parts of a v1 session that a rewind reads. */
export interface RewindableSession {
  cwd: string;
  query: unknown;
  queryClosed?: boolean;
  lastSettledPrompt?: SettledPrompt;
  /** The prompts this adapter pushed whose echo has not come back yet. */
  sentUserUuids?: Set<string>;
  titles: { readonly storedTitle: string | undefined };
}

/** How the query starts again after the old one closed. */
export type Respawn =
  /** Resume the stored conversation; a fresh query when none is stored. */
  | { kind: "resume" }
  /** Resume the stored conversation up to and including the entry `uuid`. */
  | { kind: "resumeAt"; uuid: string }
  /** A new conversation under the same session id. */
  | { kind: "fresh" };

export interface TurnRewindHost<S extends RewindableSession> {
  session(sessionId: string): S | undefined;
  /** Runs `change` after the session's other query restarts and option changes. */
  serialize<T>(sessionId: string, change: () => Promise<T>): Promise<T>;
  /** Settles once the session's `session/cancel`s in flight have ended. */
  cancelsSettled(sessionId: string): Promise<void>;
  /** Why the session cannot be rewound because work runs, if it does. */
  busyReason(sessionId: string, session: S): string | undefined;
  /** Closes the query of `session` (idempotent). */
  closeQuery(session: S): void;
  /** Starts the session's query again with the choices of `previous`. */
  respawn(sessionId: string, previous: S, how: Respawn): Promise<void>;
  /** Runs `mutation` between the session's other transcript writes, then
   *  drops what the session index cached of the session's transcripts. */
  rewriteTranscript<T>(sessionId: string, mutation: () => Promise<T>): Promise<T>;
  /** Deletes the stored session: its transcript and `<sessionId>/` directory. */
  deleteStoredSession(sessionId: string, cwd: string): Promise<void>;
  /** Stores `title` as the client title of the session's current query. */
  restoreTitle(sessionId: string, title: string): Promise<void>;
  logError(message: string, error?: unknown): void;
}

/** How long a rewind waits for the old Claude Code process to exit. The SDK
 *  kills it about 5 s after `close()`. */
const PROCESS_EXIT_TIMEOUT_MS = 10_000;

export class TurnRewinder<S extends RewindableSession> {
  constructor(
    private readonly host: TurnRewindHost<S>,
    private readonly exitTimeoutMs = PROCESS_EXIT_TIMEOUT_MS,
  ) {}

  rewind({ sessionId, promptUuid }: RewindTurnRequest): Promise<RewindTurnResponse> {
    if (!this.host.session(sessionId)) {
      return Promise.reject(RequestError.sessionNotFound(sessionId));
    }
    return this.host.serialize(sessionId, async () => {
      // The interrupt of a cancel in flight can still let the turn's output reach the transcript.
      await this.host.cancelsSettled(sessionId);
      const session = this.host.session(sessionId);
      if (!session) throw RequestError.sessionNotFound(sessionId);
      if (session.queryClosed) {
        return refused("The session has ended. Load it again to continue.");
      }
      const busy = this.host.busyReason(sessionId, session);
      if (busy) return refused(busy);
      const candidate = session.lastSettledPrompt;
      const refusal = settledPromptRefusal(candidate, promptUuid);
      if (refusal) return refused(refusal);

      const filePath = await findSessionTranscript(sessionId, session.cwd);
      const stored = await inspectTranscript(filePath, promptUuid);
      // A prompt Claude Code took in (reported inserted, or echoed after its
      // turn was cancelled) is in its conversation, stored or not.
      const taken = candidate!.inserted || !session.sentUserUuids?.has(promptUuid);
      if (stored.kind === "absent" && !taken) {
        return { rewound: true, alreadyClean: true };
      }
      return this.rewindStored(sessionId, session, promptUuid, filePath);
    });
  }

  /** Closes the query, cuts the transcript, and starts the query again. */
  private async rewindStored(
    sessionId: string,
    session: S,
    promptUuid: string,
    filePath: string | undefined,
  ): Promise<RewindTurnResponse> {
    // Read before a turn-1 rewind deletes the `<sessionId>/` directory.
    const explicitTitle =
      session.titles.storedTitle ?? (filePath ? await readTitleSidecar(filePath) : undefined);
    this.host.closeQuery(session);
    if (!(await waitForQueryProcessExit(session.query, this.exitTimeoutMs))) {
      // It may still write the transcript, so nothing is cut.
      await this.host.respawn(sessionId, session, { kind: "resume" });
      return refused("The Claude Code process did not exit in time.");
    }

    let rewriting = false;
    let cut: TranscriptCut;
    try {
      cut = await this.host.rewriteTranscript(sessionId, async () => {
        // Read again: the old process could write until it exited.
        const found = await findSessionTranscript(sessionId, session.cwd);
        const cut = await inspectTranscript(found, promptUuid);
        rewriting = cut.kind === "truncate" || cut.kind === "onlyTurn";
        if (cut.kind === "truncate") await truncateTranscript(found!, cut.offset, cut.keep);
        if (cut.kind === "onlyTurn") await this.host.deleteStoredSession(sessionId, session.cwd);
        return cut;
      });
    } catch (error) {
      // The query is closed: it must come back whatever the transcript holds.
      this.host.logError(`Session ${sessionId}: rewriting the transcript failed`, error);
      let reason = `The transcript could not be rewritten: ${errorText(error)}`;
      try {
        await this.host.respawn(sessionId, session, { kind: "resume" });
      } catch (respawnError) {
        // Reported, not thrown: a throw would hide `historyChanged`.
        this.host.logError(
          `Session ${sessionId}: could not restart after the failed rewrite`,
          respawnError,
        );
        reason += `. Claude Code could not restart either: ${errorText(respawnError)}. Load the session again to continue.`;
      }
      return {
        rewound: false,
        // A failed cut or delete can have changed part of the history.
        ...(rewriting ? { historyChanged: true } : {}),
        reason,
      };
    }

    switch (cut.kind) {
      case "absent":
        await this.host.respawn(sessionId, session, { kind: "resume" });
        return { rewound: true, alreadyClean: true };
      case "foreign":
        await this.host.respawn(sessionId, session, { kind: "resume" });
        return refused(cut.reason);
      default:
        return this.respawnAfterRewrite(sessionId, session, cut, explicitTitle);
    }
  }

  /** Starts the query again after the transcript was cut or deleted. The
   *  history changed either way, so a failure here still reports it. */
  private async respawnAfterRewrite(
    sessionId: string,
    session: S,
    cut: Extract<TranscriptCut, { kind: "truncate" | "onlyTurn" }>,
    explicitTitle: string | undefined,
  ): Promise<RewindTurnResponse> {
    try {
      if (cut.kind === "truncate") {
        try {
          await this.host.respawn(sessionId, session, { kind: "resumeAt", uuid: cut.parentUuid });
        } catch (error) {
          // The transcript is cut already, so a plain resume loads it without
          // the prompt as well: the rewind still holds.
          this.host.logError(
            `Session ${sessionId}: resuming at ${cut.parentUuid} after the rewind failed; resuming plainly`,
            error,
          );
          await this.host.respawn(sessionId, session, { kind: "resume" });
        }
      } else {
        await this.host.respawn(sessionId, session, { kind: "fresh" });
        if (explicitTitle) {
          await this.host.restoreTitle(sessionId, explicitTitle).catch((error: unknown) => {
            this.host.logError(`Session ${sessionId}: could not restore its title`, error);
          });
        }
      }
    } catch (error) {
      this.host.logError(`Session ${sessionId}: could not restart after the rewind`, error);
      return {
        rewound: false,
        historyChanged: true,
        reason: `The history was rewound, but Claude Code could not restart: ${errorText(
          error,
        )}. Load the session again to continue.`,
      };
    }
    return { rewound: true, historyChanged: true };
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function refused(reason: string): RewindTurnResponse {
  return { rewound: false, reason };
}
