import { defineConfig } from "vitest/config";

// Every test runs without network access and without Docker.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // A busy machine may be slow; only a test that hangs takes this long.
    testTimeout: 20_000,
    exclude: ["node_modules/**"],
    reporters: ["default", "junit"],
    outputFile: { junit: "reports/junit.xml" },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // Not measured: the process start (tests/outages.test.ts runs it for real, and its metrics lines are checked as
      // text) and the file with interfaces only. The wiring in src/compose.ts is: the flow and wiring tests run it.
      exclude: ["src/main.ts", "src/usecases/ports.ts"],
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "coverage",
      thresholds: { lines: 80, functions: 80, statements: 80 },
    },
  },
});
