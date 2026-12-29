import { describe, expect, it, vi } from "vitest";
import { SubagentProgressReporter, type SubagentProgressUpdate } from "../subagent-progress.js";

describe("SubagentProgressReporter", () => {
  const progress = { taskId: "agent", summary: "Reading files" };

  it("orders clears after a pending publish and ignores frames after close", async () => {
    const gate = Promise.withResolvers<void>();
    const sent: SubagentProgressUpdate[] = [];
    const reporter = new SubagentProgressReporter(async (update) => {
      if (update.summary) await gate.promise;
      sent.push(update);
    }, vi.fn());
    const publishing = reporter.publish(progress);
    reporter.close();
    gate.resolve();
    await publishing;
    await reporter.publish({ ...progress, summary: "Too late" });
    await reporter.clearAll();
    expect(sent).toStrictEqual([
      { sessionUpdate: "subagent_progress_update", ...progress },
      { sessionUpdate: "subagent_progress_update", taskId: "agent", summary: "" },
    ]);
  });

  it("keeps the current run through a duplicate start and late frames", async () => {
    const send = vi.fn(async () => {});
    const reporter = new SubagentProgressReporter(send, vi.fn());
    await reporter.publish({ ...progress, runId: "2", toolUseId: "current" });
    await reporter.startRun("agent", "current", "2");
    await reporter.startRun("agent", "old", "1");
    await reporter.publish({ ...progress, runId: "1", summary: "Older" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps early progress when the start supplies a missing tool ID", async () => {
    const send = vi.fn(async () => {});
    const reporter = new SubagentProgressReporter(send, vi.fn());
    await reporter.publish({ ...progress, runId: "1" });
    await reporter.startRun("agent", "call", "1");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("logs send failures without breaking subsequent updates", async () => {
    const error = new Error("disconnected");
    const send = vi.fn(async () => {}).mockRejectedValueOnce(error);
    const logError = vi.fn();
    const reporter = new SubagentProgressReporter(send, logError);
    await reporter.publish(progress);
    await reporter.publish({ ...progress, summary: "Writing tests" });
    expect(logError).toHaveBeenCalledWith(error);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ summary: "Writing tests" }));
  });
});
