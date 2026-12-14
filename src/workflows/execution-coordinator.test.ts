
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionCoordinator } from "./execution-coordinator.js";
import type { AgentProvider, AgentResult } from "../providers/types.js";

const task = {
  id: "task-123",
  prompt: "Add a health-check endpoint",
  workspace: "/tmp/test-repository",
  status: "approved" as const,
  plan: "1. Add GET /health.\n2. Add tests.",
  approval: {
    decision: "approved" as const,
    decidedAt: new Date().toISOString(),
  },
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const successResult: AgentResult = {
  provider: "antigravity",
  success: true,
  output: "Implemented health-check endpoint.",
  exitCode: 0,
  durationMs: 100,
};

describe("ExecutionCoordinator", () => {
  let tasks: {
    findById: ReturnType<typeof vi.fn>;
    assertExecutionAllowed: ReturnType<typeof vi.fn>;
    claimExecution: ReturnType<typeof vi.fn>;
    transition: ReturnType<typeof vi.fn>;
  };

  let executions: {
    record: ReturnType<typeof vi.fn>;
  };

  let workspaces: {
    create: ReturnType<typeof vi.fn>;
  };

  let worktrees: {
    create: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
  };

  let provider: AgentProvider;
  let providers: {
    get: ReturnType<typeof vi.fn>;
  };

  let coordinator: ExecutionCoordinator;

  beforeEach(() => {
    vi.clearAllMocks();

    tasks = {
      findById: vi.fn().mockReturnValue(task),
      assertExecutionAllowed: vi.fn(),
      claimExecution: vi.fn(),
      transition: vi.fn(),
    };

    executions = {
      record: vi.fn(),
    };

    workspaces = {
      create: vi.fn(),
    };

    worktrees = {
      create: vi.fn().mockResolvedValue({
        taskId: task.id,
        worktreePath: "/tmp/worktrees/task-123",
        branchName: "task/task-123",
        baseCommit: "abc123",
      }),
      remove: vi.fn().mockResolvedValue(undefined),
    };

    provider = {
      name: "antigravity",
      checkAvailability: vi.fn().mockResolvedValue(true),
      execute: vi.fn().mockResolvedValue(successResult),
    };

    providers = {
      get: vi.fn().mockReturnValue(provider),
    };

    coordinator = new ExecutionCoordinator(
      tasks as never,
      executions as never,
      workspaces as never,
      providers as never,
      worktrees as never,
      {
        worktreeRoot: "/tmp/worktrees",
      },
    );
  });

  it("executes an approved task in an isolated worktree", async () => {
    const result = await coordinator.executeTask(task.id);

    expect(result.success).toBe(true);
    expect(tasks.assertExecutionAllowed).toHaveBeenCalledWith(task.id);
    expect(tasks.claimExecution).toHaveBeenCalledWith(task.id);

    expect(worktrees.create).toHaveBeenCalledWith(
      task.workspace,
      "/tmp/worktrees/task-123",
      task.id,
    );

    expect(workspaces.create).toHaveBeenCalledWith({
      taskId: task.id,
      worktreePath: "/tmp/worktrees/task-123",
      branchName: "task/task-123",
      baseCommit: "abc123",
    });

    expect(provider.execute).toHaveBeenCalledOnce();

    const [prompt, context] = vi.mocked(provider.execute).mock.calls[0]!;

    expect(prompt).toContain(task.prompt);
    expect(prompt).toContain(task.plan);
    expect(context.workspace).toBe("/tmp/worktrees/task-123");

    expect(executions.record).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: task.id,
        provider: "antigravity",
        stage: "implementation",
        success: true,
      }),
    );

    expect(tasks.transition).toHaveBeenCalledWith(
      task.id,
      "reviewing",
    );
  });

  it("does not execute a task without valid approval", async () => {
    tasks.assertExecutionAllowed.mockImplementation(() => {
      throw new Error("Execution denied");
    });

    await expect(
      coordinator.executeTask(task.id),
    ).rejects.toThrow("Execution denied");

    expect(tasks.claimExecution).not.toHaveBeenCalled();
    expect(worktrees.create).not.toHaveBeenCalled();
    expect(provider.execute).not.toHaveBeenCalled();
  });

  it("rejects a missing task", async () => {
    tasks.findById.mockReturnValue(null);

    await expect(
      coordinator.executeTask("missing-task"),
    ).rejects.toThrow("Task not found");

    expect(tasks.claimExecution).not.toHaveBeenCalled();
  });

  it("does not claim a task when the provider is unavailable", async () => {
    vi.mocked(provider.checkAvailability).mockResolvedValue(false);

    await expect(
      coordinator.executeTask(task.id),
    ).rejects.toThrow('Provider "antigravity" is not available');

    expect(tasks.claimExecution).not.toHaveBeenCalled();
    expect(worktrees.create).not.toHaveBeenCalled();
  });

  it("records failure and marks the task failed when implementation fails", async () => {
    vi.mocked(provider.execute).mockResolvedValue({
      ...successResult,
      success: false,
      output: "",
      error: "Implementation failed",
      exitCode: 1,
    });

    const result = await coordinator.executeTask(task.id);

    expect(result.success).toBe(false);

    expect(executions.record).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "implementation",
        success: false,
        error: "Implementation failed",
      }),
    );

    expect(tasks.transition).toHaveBeenCalledWith(
      task.id,
      "failed",
    );
  });

  it("marks the task failed if worktree creation fails", async () => {
    worktrees.create.mockRejectedValue(
      new Error("Git worktree creation failed"),
    );

    await expect(
      coordinator.executeTask(task.id),
    ).rejects.toThrow("Git worktree creation failed");

    expect(provider.execute).not.toHaveBeenCalled();

    expect(executions.record).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "implementation",
        success: false,
      }),
    );

    expect(tasks.transition).toHaveBeenCalledWith(
      task.id,
      "failed",
    );
  });
});
