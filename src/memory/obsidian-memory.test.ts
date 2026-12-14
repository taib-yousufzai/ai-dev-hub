import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ObsidianMemory } from "./obsidian-memory.js";
import type { Task } from "../workflows/task.js";

const tempDirs: string[] = [];

function makeTempVault(): string {
  const dir = mkdtempSync(join(tmpdir(), "obsidian-memory-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-abc-123",
    prompt: "Add health endpoint",
    workspace: "/tmp/my-app",
    status: "awaiting_approval",
    plan: "1. Add /health route\n2. Add test",
    approval: null,
    createdAt: "2026-12-14T10:00:00.000Z",
    updatedAt: "2026-12-14T10:05:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("ObsidianMemory", () => {
  it("is disabled when no vault path is provided", () => {
    const memory = new ObsidianMemory({ vaultPath: "" });
    expect(memory.isEnabled()).toBe(false);
    expect(memory.syncTask(makeTask())).toBeNull();
    expect(memory.readProjectMemory("/tmp/my-app")).toBeNull();
    expect(memory.appendProjectLearning("/tmp/my-app", "Note")).toBeNull();
  });

  it("writes a task note with frontmatter, plan, and reviews", () => {
    const vault = makeTempVault();
    const memory = new ObsidianMemory({ vaultPath: vault });

    const notePath = memory.syncTask(makeTask(), {
      reviews: [
        {
          id: 1,
          taskId: "task-abc-123",
          provider: "codex",
          round: 1,
          verdict: "approved",
          summary: "Looks clean.",
          feedback: "All checks passed.",
          rawOutput: null,
          createdAt: "2026-12-14T10:10:00.000Z",
        },
      ],
      mergedCommit: "deadbeef",
    });

    expect(notePath).toBe(join(vault, "ai-dev-hub", "tasks", "task-abc-123.md"));
    const content = readFileSync(notePath!, "utf8");
    expect(content).toContain('task_id: "task-abc-123"');
    expect(content).toContain('merged_commit: "deadbeef"');
    expect(content).toContain("[[ai-dev-hub/projects/my-app|my-app]]");
    expect(content).toContain("1. Add /health route");
    expect(content).toContain("### Round 1 (codex) — `approved`");
  });

  it("appends and reads project learnings", () => {
    const vault = makeTempVault();
    const memory = new ObsidianMemory({ vaultPath: vault });

    const projectPath = memory.appendProjectLearning(
      "/tmp/my-app",
      "Always run typecheck before merging.",
    );

    expect(projectPath).toBe(
      join(vault, "ai-dev-hub", "projects", "my-app.md"),
    );

    const loaded = memory.readProjectMemory("/tmp/my-app");
    expect(loaded).toContain("# my-app Memory");
    expect(loaded).toContain("Always run typecheck before merging.");
  });
});
