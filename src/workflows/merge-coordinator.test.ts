import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { initializeSchema } from "../database/schema.js";
import { TaskRepository } from "../database/task-repository.js";
import { TaskWorkspaceRepository } from "../database/task-workspace-repository.js";
import { ReviewRepository } from "../database/review-repository.js";
import { createTask } from "./task.js";
import { MergeCoordinator } from "./merge-coordinator.js";

describe("MergeCoordinator", () => {
  let db: DatabaseSync;
  let tasks: TaskRepository;
  let workspaces: TaskWorkspaceRepository;
  let reviews: ReviewRepository;
  let worktrees: { mergeAndCleanup: ReturnType<typeof vi.fn> };
  let taskId: string;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    initializeSchema(db);
    tasks = new TaskRepository(db);
    workspaces = new TaskWorkspaceRepository(db);
    reviews = new ReviewRepository(db);

    const task = createTask("Add calculator", "/tmp/repo");
    taskId = task.id;
    tasks.create(task);
    tasks.startPlanning(taskId);
    tasks.submitPlan(taskId, "1. Create src/calculator.ts");
    tasks.recordDecision(taskId, "approved");
    tasks.claimExecution(taskId);
    tasks.transition(taskId, "reviewing");

    workspaces.create({
      taskId,
      worktreePath: "/tmp/worktrees/" + taskId,
      branchName: "task/" + taskId,
      baseCommit: "abc123",
    });

    worktrees = {
      mergeAndCleanup: vi.fn().mockResolvedValue({ mergedCommit: "def456" }),
    };
  });

  afterEach(() => {
    db.close();
  });

  it("blocks merge without an approved review unless forced", async () => {
    const coordinator = new MergeCoordinator(
      tasks,
      workspaces,
      reviews,
      worktrees as never,
    );

    await expect(coordinator.mergeTask(taskId)).rejects.toThrow(
      "has not been reviewed yet",
    );
    expect(worktrees.mergeAndCleanup).not.toHaveBeenCalled();
  });

  it("merges branch, marks workspace cleaned, and completes task when review is approved", async () => {
    reviews.record({
      taskId,
      provider: "codex",
      round: 1,
      verdict: "approved",
      summary: "All good.",
      feedback: "Approved.",
    });

    const coordinator = new MergeCoordinator(
      tasks,
      workspaces,
      reviews,
      worktrees as never,
    );

    const result = await coordinator.mergeTask(taskId);

    expect(result.mergedCommit).toBe("def456");
    expect(worktrees.mergeAndCleanup).toHaveBeenCalledOnce();
    expect(workspaces.findByTaskId(taskId)?.cleanedAt).not.toBeNull();
    expect(tasks.findById(taskId)?.status).toBe("completed");
  });
});

