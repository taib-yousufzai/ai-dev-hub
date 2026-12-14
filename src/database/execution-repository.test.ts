import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "./database.js";
import { initializeSchema } from "./schema.js";
import { ExecutionRepository } from "./execution-repository.js";
import { createTask } from "../workflows/task.js";
import { TaskRepository } from "./task-repository.js";

describe("ExecutionRepository", () => {
  let directory: string;
  let database: Database;
  let repository: ExecutionRepository;
  let taskId: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "ai-dev-hub-test-"));
    database = new Database(join(directory, "test.db"));
    initializeSchema(database.db);

    repository = new ExecutionRepository(database.db);

    const tasks = new TaskRepository(database.db);
    const task = createTask("Build an API", directory);

    tasks.create(task);
    taskId = task.id;
  });

  afterEach(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("records a successful execution", () => {
    const id = repository.record({
      taskId,
      provider: "codex",
      stage: "planning",
      success: true,
      output: "Implementation plan",
      exitCode: 0,
      durationMs: 1200,
    });

    expect(id).toBeGreaterThan(0);

    const records = repository.findByTaskId(taskId);

    expect(records).toHaveLength(1);
    expect(records[0]?.provider).toBe("codex");
    expect(records[0]?.success).toBe(true);
    expect(records[0]?.output).toBe("Implementation plan");
  });

  it("records failed executions", () => {
    repository.record({
      taskId,
      provider: "antigravity",
      stage: "implementation",
      success: false,
      error: "Execution timed out",
      exitCode: null,
      durationMs: 5000,
    });

    const records = repository.findByTaskId(taskId);

    expect(records[0]?.success).toBe(false);
    expect(records[0]?.error).toBe("Execution timed out");
  });

  it("returns execution history in insertion order", () => {
    repository.record({
      taskId,
      provider: "codex",
      stage: "planning",
      success: true,
      exitCode: 0,
      durationMs: 1000,
    });

    repository.record({
      taskId,
      provider: "antigravity",
      stage: "implementation",
      success: true,
      exitCode: 0,
      durationMs: 5000,
    });

    const records = repository.findByTaskId(taskId);

    expect(records).toHaveLength(2);
    expect(records[0]?.stage).toBe("planning");
    expect(records[1]?.stage).toBe("implementation");
  });

  it("returns an empty array for tasks without executions", () => {
    expect(repository.findByTaskId(taskId)).toEqual([]);
  });

  it("rejects executions for nonexistent tasks", () => {
    expect(() => {
      repository.record({
        taskId: "nonexistent",
        provider: "codex",
        stage: "planning",
        success: true,
        exitCode: 0,
        durationMs: 1000,
      });
    }).toThrow();
  });
});
