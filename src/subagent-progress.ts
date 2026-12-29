import type { ClientCapabilities } from "@agentclientprotocol/sdk";
import type { SDKTaskProgressMessage } from "@anthropic-ai/claude-agent-sdk";

export function clientSupportsAgentProgressSummaries(
  capabilities?: Pick<ClientCapabilities, "_meta"> | null,
): boolean {
  const claudeCode = capabilities?._meta?.claudeCode as
    { agentProgressSummaries?: unknown } | undefined;
  return claudeCode?.agentProgressSummaries === true;
}

export type SubagentProgressUpdate = {
  sessionUpdate: "subagent_progress_update";
  taskId: string;
  toolUseId?: string;
  runId?: string;
  /** An empty string clears the previous summary. */
  summary: string;
  _meta?: Record<string, unknown> | null;
};

type Progress = Pick<SubagentProgressUpdate, "toolUseId" | "runId" | "summary">;

type TaskRegistry = {
  liveBackgroundTasks: ReadonlyMap<
    string,
    {
      isSubagent: boolean;
      taskType?: string;
      parentToolUseId?: string;
      backgrounded?: boolean;
    }
  >;
  resumableSubagents?: ReadonlyMap<string, { parentToolUseId?: string }>;
};

export class SubagentProgressReporter {
  // Before the first summary, the running patch and SendMessage result
  // supply the run and tool IDs in either order.
  private readonly active = new Map<string, Partial<Progress>>();
  private pending = Promise.resolve();
  private closed = false;

  constructor(
    private readonly send: (update: SubagentProgressUpdate) => Promise<void>,
    private readonly logError: (error: unknown) => void,
  ) {}

  has(taskId: string): boolean {
    return this.active.has(taskId);
  }

  async taskProgress(message: SDKTaskProgressMessage, tasks: TaskRegistry): Promise<void> {
    if (!message.summary) return;
    // MCP tasks also send summaries. A resumed agent can send progress
    // without a new task_started, before its running patch.
    const live = tasks.liveBackgroundTasks.get(message.task_id);
    const resumable = tasks.resumableSubagents?.get(message.task_id);
    const isSubagent = live
      ? live.isSubagent || live.taskType === "local_agent"
      : message.subagent_type || resumable;
    if (!isSubagent) return;
    const current = this.active.get(message.task_id);
    const delegation =
      current?.runId && message.run_id && current.runId !== message.run_id
        ? undefined
        : current?.toolUseId;
    await this.publish({
      taskId: message.task_id,
      toolUseId:
        message.tool_use_id ?? delegation ?? live?.parentToolUseId ?? resumable?.parentToolUseId,
      runId: message.run_id,
      summary: message.summary,
    });
  }

  backgroundTasksChanged(live: ReadonlySet<string>, tasks: TaskRegistry): Promise<void> {
    for (const taskId of this.active.keys()) {
      if (live.has(taskId)) continue;
      // Foreground agents are absent even while running. Resumes without
      // a new task_started always run in the background.
      const task = tasks.liveBackgroundTasks.get(taskId);
      if (task ? task.backgrounded !== false : tasks.resumableSubagents?.has(taskId)) {
        void this.clear(taskId);
      }
    }
    return this.pending;
  }

  async publish({
    taskId,
    toolUseId,
    runId,
    summary,
  }: Progress & { taskId: string }): Promise<void> {
    summary = summary.trim();
    if (this.closed || !summary) return;
    const prev = this.active.get(taskId);
    if (prev?.runId && runId && runId < prev.runId) return;
    if (prev?.summary === summary && prev.toolUseId === toolUseId && prev.runId === runId) return;
    const progress = { toolUseId, runId, summary };
    this.active.set(taskId, progress);
    await this.enqueue(taskId, progress);
  }

  async startRun(taskId: string, toolUseId?: string, runId?: string): Promise<void> {
    const prev = this.active.get(taskId);
    if (this.closed || (prev?.runId && runId && runId < prev.runId)) return;
    // Progress may precede task_started, which then supplies missing IDs.
    if (
      (runId && prev?.runId && runId !== prev.runId) ||
      (toolUseId && prev?.toolUseId && toolUseId !== prev.toolUseId)
    ) {
      await this.clear(taskId);
    }
    const current = this.active.get(taskId);
    if (this.closed || current?.summary) return;
    this.active.set(taskId, {
      toolUseId: toolUseId ?? current?.toolUseId,
      runId: runId ?? current?.runId,
    });
  }

  clear(taskId: string): Promise<void> {
    const prev = this.active.get(taskId);
    if (!prev) return this.pending;
    this.active.delete(taskId);
    if (!prev.summary) return this.pending;
    return this.enqueue(taskId, { ...prev, summary: "" });
  }

  clearAll(): Promise<void> {
    for (const taskId of this.active.keys()) void this.clear(taskId);
    return this.pending;
  }

  // A synchronous query close can interrupt a publish. Queue all clears
  // behind it and refuse any further frames from the closing stream.
  close(): void {
    this.closed = true;
    void this.clearAll();
  }

  private enqueue(taskId: string, { toolUseId, runId, summary }: Progress): Promise<void> {
    this.pending = this.pending
      .then(() =>
        this.send({
          sessionUpdate: "subagent_progress_update",
          taskId,
          ...(toolUseId ? { toolUseId } : {}),
          ...(runId ? { runId } : {}),
          summary,
        }),
      )
      .catch(this.logError);
    return this.pending;
  }
}
