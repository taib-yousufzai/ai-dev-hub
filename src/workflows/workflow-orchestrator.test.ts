
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";

import { initializeSchema } from "../database/schema.js";
import { TaskRepository } from "../database/task-repository.js";
import { ExecutionRepository } from "../database/execution-repository.js";
import { ProviderRegistry } from "../core/provider-registry.js";
import type {
  AgentContext,
  AgentProvider,
  AgentResult,
} from "../providers/types.js";

import { WorkflowOrchestrator } from "./workflow-orchestrator.js";

class FakeProvider implements AgentProvider {
  readonly name = "fake";

  lastTaskId: string | null = null;
  errorToThrow: Error | null = null;

  result: AgentResult = {
    provider: "fake",
    success: true,
    output: "1. Inspect the existing architecture.\n2. Implement the requested feature.",
    exitCode: 0,
    durationMs: 10,
  };

  async checkAvailability(): Promise<boolean> {
    return true;
  }

  async execute(
    _prompt: string,
    context: AgentContext,
  ): Promise<AgentResult> {
    this.lastTaskId = context.taskId;

    if (this.errorToThrow) {
      throw this.errorToThrow;
    }

    return this.result;
  }
}

describe("WorkflowOrchestrator", () => {
  let db: DatabaseSync;
  let tasks: TaskRepository;
  let executions: ExecutionRepository;
  let provider: FakeProvider;
  let orchestrator: WorkflowOrchestrator;

  const workspace = "/tmp/ai-dev-hub-test";

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    initializeSchema(db);

    tasks = new TaskRepository(db);
    executions = new ExecutionRepository(db);

    provider = new FakeProvider();

    const registry = new ProviderRegistry();
    registry.register(provider);

    orchestrator = new WorkflowOrchestrator(
      tasks,
      executions,
      registry,
      "fake",
    );
  });

  afterEach(() => {
    db.close();
  });

  it("creates a task and saves a successful plan", async () => {
    const task = await orchestrator.planTask(
      "Build a REST API",
      workspace,
    );

    expect(task.status).toBe("awaiting_approval");
    expect(task.plan).toContain("Inspect the existing architecture");
    expect(task.approval).toBeNull();

    const savedTask = tasks.findById(task.id);

    expect(savedTask?.status).toBe("awaiting_approval");
    expect(savedTask?.plan).toBe(task.plan);

    const history = executions.findByTaskId(task.id);

    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      provider: "fake",
      stage: "planning",
      success: true,
      exitCode: 0,
    });
  });

  it("marks the task failed when the provider returns failure", async () => {
    provider.result = {
      provider: "fake",
      success: false,
      output: "",
      error: "Provider execution failed.",
      exitCode: 1,
      durationMs: 20,
    };

    await expect(
      orchestrator.planTask("Build a REST API", workspace),
    ).rejects.toThrow("Planning failed: Provider execution failed.");

    const taskId = provider.lastTaskId!;

    expect(tasks.findById(taskId)?.status).toBe("failed");

    const history = executions.findByTaskId(taskId);

    expect(history).toHaveLength(1);
    expect(history[0]?.success).toBe(false);
    expect(history[0]?.error).toBe("Provider execution failed.");
  });

  it("marks the task failed when the provider returns empty output", async () => {
    provider.result = {
      provider: "fake",
      success: true,
      output: "   ",
      exitCode: 0,
      durationMs: 10,
    };

    await expect(
      orchestrator.planTask("Build a REST API", workspace),
    ).rejects.toThrow("Provider returned an empty plan.");

    const taskId = provider.lastTaskId!;

    expect(tasks.findById(taskId)?.status).toBe("failed");
    expect(executions.findByTaskId(taskId)).toHaveLength(1);
  });

  it("records provider exceptions and marks the task failed", async () => {
    provider.errorToThrow = new Error("Codex process crashed.");

    await expect(
      orchestrator.planTask("Build a REST API", workspace),
    ).rejects.toThrow("Planning failed: Codex process crashed.");

    const taskId = provider.lastTaskId!;

    expect(tasks.findById(taskId)?.status).toBe("failed");

    const history = executions.findByTaskId(taskId);

    expect(history).toHaveLength(1);
    expect(history[0]?.success).toBe(false);
    expect(history[0]?.error).toBe("Codex process crashed.");
    expect(history[0]?.exitCode).toBeNull();
  });
});
