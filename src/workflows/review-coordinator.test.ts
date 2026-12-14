import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { initializeSchema } from "../database/schema.js";
import { TaskRepository } from "../database/task-repository.js";
import { ExecutionRepository } from "../database/execution-repository.js";
import { TaskWorkspaceRepository } from "../database/task-workspace-repository.js";
import { ReviewRepository } from "../database/review-repository.js";
import { ProviderRegistry } from "../core/provider-registry.js";
import { createTask } from "./task.js";
import { parseReviewOutput, ReviewCoordinator } from "./review-coordinator.js";
import type { AgentProvider } from "../providers/types.js";

describe("parseReviewOutput", () => {
  it("parses JSON inside markdown code fences", () => {
    const parsed = parseReviewOutput(
      '```json\n{"verdict":"approved","summary":"Looks good.","feedback":"All requirements met."}\n```',
    );
    expect(parsed).toEqual({
      verdict: "approved",
      summary: "Looks good.",
      feedback: "All requirements met.",
    });
  });

  it("falls back to changes_requested for unstructured text", () => {
    const parsed = parseReviewOutput("Missing error handling in divide()");
    expect(parsed.verdict).toBe("changes_requested");
    expect(parsed.feedback).toContain("Missing error handling");
  });
});

describe("ReviewCoordinator", () => {
  let db: DatabaseSync;
  let tasks: TaskRepository;
  let executions: ExecutionRepository;
  let workspaces: TaskWorkspaceRepository;
  let reviews: ReviewRepository;
  let codexProvider: AgentProvider;
  let worktrees: { inspectChanges: ReturnType<typeof vi.fn> };
  let taskId: string;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    initializeSchema(db);
    tasks = new TaskRepository(db);
    executions = new ExecutionRepository(db);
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

    codexProvider = {
      name: "codex",
      checkAvailability: vi.fn().mockResolvedValue(true),
      execute: vi.fn().mockResolvedValue({
        provider: "codex",
        success: true,
        output: JSON.stringify({
          verdict: "approved",
          summary: "Clean implementation.",
          feedback: "Matches approved plan.",
        }),
        exitCode: 0,
        durationMs: 25,
      }),
    };

    worktrees = {
      inspectChanges: vi.fn().mockResolvedValue({
        statusOutput: "?? src/calculator.ts",
        diffOutput: "",
        untrackedFiles: [
          { path: "src/calculator.ts", content: "export const add = (a: number, b: number) => a + b;" },
        ],
        hasChanges: true,
      }),
    };
  });

  afterEach(() => {
    db.close();
  });

  it("reviews worktree changes including untracked files and persists review", async () => {
    const registry = new ProviderRegistry();
    registry.register(codexProvider);

    const coordinator = new ReviewCoordinator(
      tasks,
      executions,
      workspaces,
      reviews,
      registry,
      worktrees as never,
    );

    const review = await coordinator.reviewTask(taskId);

    expect(review.verdict).toBe("approved");
    expect(review.round).toBe(1);
    expect(codexProvider.execute).toHaveBeenCalledOnce();
    const [prompt] = vi.mocked(codexProvider.execute).mock.calls[0]!;
    expect(prompt).toContain("src/calculator.ts");
    expect(reviews.findByTaskId(taskId)).toHaveLength(1);
    expect(executions.findByTaskId(taskId)).toHaveLength(1);
  });

  it("runs revision loop until review is approved", async () => {
    vi.mocked(codexProvider.execute)
      .mockResolvedValueOnce({
        provider: "codex",
        success: true,
        output: JSON.stringify({
          verdict: "changes_requested",
          summary: "Missing divide-by-zero check.",
          feedback: "Throw an Error when b === 0.",
        }),
        exitCode: 0,
        durationMs: 20,
      })
      .mockResolvedValueOnce({
        provider: "codex",
        success: true,
        output: JSON.stringify({
          verdict: "approved",
          summary: "Issue resolved.",
          feedback: "Looks good now.",
        }),
        exitCode: 0,
        durationMs: 20,
      });

    const registry = new ProviderRegistry();
    registry.register(codexProvider);

    const coordinator = new ReviewCoordinator(
      tasks,
      executions,
      workspaces,
      reviews,
      registry,
      worktrees as never,
    );

    const execCoordinator = {
      reviseTask: vi.fn().mockResolvedValue({
        provider: "antigravity",
        success: true,
        output: "Fixed divide.",
        exitCode: 0,
        durationMs: 30,
      }),
    };

    const outcome = await coordinator.runRevisionLoop(
      taskId,
      execCoordinator as never,
      { maxRounds: 3 },
    );

    expect(outcome.roundsExecuted).toBe(1);
    expect(outcome.review.verdict).toBe("approved");
    expect(outcome.review.round).toBe(2);
    expect(execCoordinator.reviseTask).toHaveBeenCalledWith(
      taskId,
      "Throw an Error when b === 0.",
    );
  });
});

