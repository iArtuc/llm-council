import { defineConfig } from "vitest/config";

const all = ["packages/*/test/**/*.test.ts", "packages/*/test/**/*.test.tsx"];
const subprocess = "packages/cli/test/**/*.subprocess.test.ts";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: all,
          exclude: [...(process.env.INTEGRATION ? [] : ["**/*.integration.test.ts"]), "**/node_modules/**", subprocess],
          testTimeout: 5000, hookTimeout: 10000,
        },
      },
      {
        // Real CLI children: a capped project of its own, so they never compete with the unit files.
        test: {
          name: "cli-subprocess",
          include: [subprocess],
          pool: "forks", maxWorkers: 2, maxConcurrency: 1,
          // Vitest refuses two projects with different maxWorkers in one group, so this one runs after `unit`.
          sequence: { groupOrder: 1 },
          testTimeout: 30000, hookTimeout: 10000,
          globalSetup: ["packages/cli/test/helpers/subprocess-setup.ts"],
        },
      },
    ],
  },
});
