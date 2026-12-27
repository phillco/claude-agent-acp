import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

// An optional, untracked file for one machine's setup, such as running the suite elsewhere.
const localSetup = new URL("./vitest.local.mjs", import.meta.url);
if (existsSync(localSetup)) await import(localSetup.href);

// Runs that exercise the real Claude CLI opt in with these variables.
const usesRealCli =
  Boolean(process.env.RUN_INTEGRATION_TESTS) || process.env.RUN_LIVE_CAPABILITY_AUDIT === "true";

// The agent runs `claude auth status` in the background on every
// initialize and prompt. Pointing it at a CLI that exits at once keeps
// tests off the machine's real CLI and Claude config, and stops a run
// from outliving its test (it wrote into temp config dirs being deleted).
// The system directories come first in PATH so that `ps`, `sleep` and `git` are
// found at once: each earlier directory without the command costs a failed exec.
const env: Record<string, string> = usesRealCli
  ? {}
  : {
      CLAUDE_CODE_EXECUTABLE: "/usr/bin/false",
      PATH: `/usr/bin:/bin:${process.env.PATH ?? ""}`,
    };

export default defineConfig({
  resolve: {
    alias: {
      "@": "/src",
    },
  },
  test: {
    watch: false,
    globals: true,
    environment: "node",
    // setup-no-network applies to real-CLI runs too: the gateway listing runs in
    // the test process, and tests point `providers/set` at fake URLs like
    // gateway.example.com. The others do not: a real-CLI run needs the CLI, and
    // keeps the machine's config, where the CLI reads its login.
    setupFiles: [
      "src/tests/setup-no-network.ts",
      ...(usesRealCli ? [] : ["src/tests/setup-isolated-config.ts", "src/tests/setup-fake-cli.ts"]),
    ],
    env,
    include: [
      "src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}",
      // Release tooling lives in scripts/ rather than src/ so it stays outside tsc's
      // rootDir and out of the published tarball; its tests have to follow it there.
      "scripts/**/*.{test,spec}.mjs",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
    },
  },
});
