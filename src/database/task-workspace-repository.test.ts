
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { initializeSchema } from "./schema.js";
import { TaskWorkspaceRepository } from "./task-workspace-repository.js";

describe("TaskWorkspaceRepository", () => {
  let db: DatabaseSync;
  let repository: TaskWorkspaceRepository;

  const taskId = "test-task-1";

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    initializeSchema(db);
    repository = new TaskWorkspaceRepository(db);

    db.prepare(`
      INSERT INTO tasks (
        id,
        prompt,
        workspace,
        status,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      taskId,
      "Test task",
      "/tmp/test-workspace",
      "submitted",
      new Date().toISOString(),
      new Date().toISOString(),
    );
  });

  afterEach(() => {
    db.close();
  });

  it("creates and retrieves a task workspace", () => {
    const created = repository.create({
      taskId,
      worktreePath: "/tmp/worktrees/task-1",
      branchName: "task/task-1",
      baseCommit: "abc123",
    });

    expect(created.taskId).toBe(taskId);
    expect(created.worktreePath).toBe("/tmp/worktrees/task-1");
    expect(created.branchName).toBe("task/task-1");
    expect(created.baseCommit).toBe("abc123");
    expect(created.cleanedAt).toBeNull();

    expect(repository.findByTaskId(taskId)).toEqual(created);
  });

  it("returns null when a workspace does not exist", () => {
    expect(repository.findByTaskId("missing-task")).toBeNull();
  });

  it("rejects duplicate workspace records for the same task", () => {
    const workspace = {
      taskId,
      worktreePath: "/tmp/worktrees/task-1",
      branchName: "task/task-1",
      baseCommit: "abc123",
    };

    repository.create(workspace);

    expect(() => repository.create(workspace)).toThrow();
  });

  it("marks a workspace as cleaned", () => {
    repository.create({
      taskId,
      worktreePath: "/tmp/worktrees/task-1",
      branchName: "task/task-1",
      baseCommit: "abc123",
    });

    repository.markCleaned(taskId);

    const saved = repository.findByTaskId(taskId);

    expect(saved).not.toBeNull();
    expect(saved?.cleanedAt).not.toBeNull();
  });

  it("rejects marking a missing or already cleaned workspace", () => {
    expect(() => repository.markCleaned("missing-task")).toThrow(
      "No active workspace found",
    );

    repository.create({
      taskId,
      worktreePath: "/tmp/worktrees/task-1",
      branchName: "task/task-1",
      baseCommit: "abc123",
    });

    repository.markCleaned(taskId);

    expect(() => repository.markCleaned(taskId)).toThrow(
      "No active workspace found",
    );
  });
});
