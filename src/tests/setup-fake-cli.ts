import { promisify } from "node:util";
import { vi } from "vitest";

// vitest.config.ts names `/usr/bin/false` as the Claude CLI, and the agent runs
// `claude auth status` on every initialize and prompt. This fails those calls
// in-process, as `false` would, instead of starting about 1,800 processes per
// suite run. The failure comes after a delay, as from a process: some tests
// assert that nothing was logged as an error, and finish before it arrives.
// Every other command runs as usual. A test file that mocks
// `node:child_process` itself replaces this mock.
const EXIT_DELAY_MS = 50;
// Taken before a test can install fake timers.
const realSetTimeout = globalThis.setTimeout;

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  type AnyFunction = (...args: unknown[]) => unknown;
  const failure = () =>
    Object.assign(new Error("Command failed: /usr/bin/false"), { code: 1, stdout: "", stderr: "" });

  const execFile = (file: string, ...rest: unknown[]) => {
    const callback = rest.at(-1);
    if (file !== "/usr/bin/false" || typeof callback !== "function") {
      return (actual.execFile as AnyFunction)(file, ...rest);
    }
    realSetTimeout(() => callback(failure(), "", ""), EXIT_DELAY_MS);
    return {};
  };
  // `promisify(execFile)` resolves to `{ stdout, stderr }` through this symbol.
  Object.assign(execFile, {
    [promisify.custom]: async (file: string, ...rest: unknown[]) => {
      if (file === "/usr/bin/false") {
        await new Promise((resolve) => realSetTimeout(resolve, EXIT_DELAY_MS));
        throw failure();
      }
      return (promisify(actual.execFile) as AnyFunction)(file, ...rest);
    },
  });
  return { ...actual, execFile };
});
