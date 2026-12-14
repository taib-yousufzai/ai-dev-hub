
import { createTask, type Task } from "./task.js";
import type { TaskRepository } from "../database/task-repository.js";
import type { ExecutionRepository } from "../database/execution-repository.js";
import type { ProviderRegistry } from "../core/provider-registry.js";
import type { AgentResult } from "../providers/types.js";
import type { ObsidianMemory } from "../memory/obsidian-memory.js";

export class WorkflowOrchestrator {
  constructor(
    private readonly tasks: TaskRepository,
    private readonly executions: ExecutionRepository,
    private readonly providers: ProviderRegistry,
    private readonly planningProvider = "codex",
    private readonly memory?: ObsidianMemory,
  ) {}

  async planTask(prompt: string, workspace: string): Promise<Task> {
    // 1. Create and persist the task.
    const task = createTask(prompt, workspace);
    this.tasks.create(task);

    // 2. Move it into the planning state.
    this.tasks.startPlanning(task.id);

    const provider = this.providers.get(this.planningProvider);
    const start = Date.now();

    const projectMemory = this.memory?.readProjectMemory(task.workspace);
    const memorySection = projectMemory
      ? `\nPROJECT MEMORY (from Obsidian):\n${projectMemory}\n`
      : "";

    // 3. Ask the provider to produce a read-only implementation plan.
    const planningPrompt = `
You are the planning agent for AI Dev Hub.

Your task is to inspect the project and produce an implementation plan.

USER TASK:
${task.prompt}
${memorySection}
REQUIREMENTS:
- Inspect the existing project before proposing changes.
- Do not modify, create, or delete files.
- Do not execute commands that modify the project.
- Identify relevant files and existing architecture.
- Break the work into clear implementation steps.
- Identify risks, dependencies, and potential breaking changes.
- Do not implement anything.
- Return a clear, actionable plan.
`;

    let result: AgentResult;

    try {
      result = await provider.execute(planningPrompt, {
        workspace: task.workspace,
        taskId: task.id,
      });
    } catch (error) {
      result = {
        provider: provider.name,
        success: false,
        output: "",
        error: error instanceof Error ? error.message : String(error),
        exitCode: null,
        durationMs: Date.now() - start,
      };
    }

    // 4. Persist the provider execution, including failures.
    this.executions.record({
      taskId: task.id,
      provider: result.provider,
      stage: "planning",
      success: result.success,
      output: result.output,
      ...(result.error ? { error: result.error } : {}),
      exitCode: result.exitCode,
      durationMs: result.durationMs,
    });

    // 5. Handle provider failure.
    if (!result.success || !result.output.trim()) {
      this.tasks.transition(task.id, "failed");

      throw new Error(
        `Planning failed: ${result.error ?? "Provider returned an empty plan."}`,
      );
    }

    // 6. Save the plan and its integrity hash.
    // This also moves the task to awaiting_approval.
    this.tasks.submitPlan(task.id, result.output);

    const updatedTask = this.tasks.findById(task.id);

    if (!updatedTask) {
      throw new Error("Task disappeared after planning.");
    }

    this.memory?.syncTask(updatedTask);

    return updatedTask;
  }
}
