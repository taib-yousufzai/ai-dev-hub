
import { resolve } from "node:path";
import type { TaskRepository } from "../database/task-repository.js";
import type { ExecutionRepository } from "../database/execution-repository.js";
import type { TaskWorkspaceRepository } from "../database/task-workspace-repository.js";
import type { ProviderRegistry } from "../core/provider-registry.js";
import type { AgentResult } from "../providers/types.js";
import { WorktreeManager } from "../git/worktree-manager.js";

export interface ExecutionCoordinatorOptions {
  worktreeRoot: string;
  implementationProvider?: string;
  timeoutMs?: number;
}

export class ExecutionCoordinator {
  private readonly implementationProvider: string;

  constructor(
    private readonly tasks: TaskRepository,
    private readonly executions: ExecutionRepository,
    private readonly workspaces: TaskWorkspaceRepository,
    private readonly providers: ProviderRegistry,
    private readonly worktrees: WorktreeManager,
    private readonly options: ExecutionCoordinatorOptions,
  ) {
    this.implementationProvider =
      options.implementationProvider ?? "antigravity";
  }

  async executeTask(taskId: string): Promise<AgentResult> {
    const task = this.tasks.findById(taskId);

    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    this.tasks.assertExecutionAllowed(taskId);

    if (!task.plan) {
      throw new Error("Approved task has no plan.");
    }

    const provider = this.providers.get(this.implementationProvider);

    if (!(await provider.checkAvailability())) {
      throw new Error(
        `Provider "${provider.name}" is not available.`,
      );
    }

    // Atomically verify approval and claim the task.
    this.tasks.claimExecution(taskId);

    const startedAt = Date.now();
    let worktreeCreated = false;
    let workspaceSaved = false;
    let executionRecorded = false;
    let worktreePath = "";

    try {
      worktreePath = resolve(this.options.worktreeRoot, taskId);

      const worktree = await this.worktrees.create(
        task.workspace,
        worktreePath,
        taskId,
      );

      worktreeCreated = true;

      this.workspaces.create({
        taskId,
        worktreePath: worktree.worktreePath,
        branchName: worktree.branchName,
        baseCommit: worktree.baseCommit,
      });

      workspaceSaved = true;

      const prompt = this.buildImplementationPrompt(
        task.prompt,
        task.plan,
      );

      const result = await provider.execute(prompt, {
        workspace: worktree.worktreePath,
        taskId,
        ...(this.options.timeoutMs !== undefined
          ? { timeoutMs: this.options.timeoutMs }
          : {}),
      });

      this.executions.record({
        taskId,
        provider: provider.name,
        stage: "implementation",
        success: result.success,
        output: result.output,
        ...(result.error ? { error: result.error } : {}),
        exitCode: result.exitCode,
        durationMs: result.durationMs,
      });

      executionRecorded = true;

      const implementationSucceeded =
        result.success && result.output.trim().length > 0;

      this.tasks.transition(
        taskId,
        implementationSucceeded ? "reviewing" : "failed",
      );

      return result;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);

      // Keep a successfully registered worktree for inspection.
      // Remove only a worktree that could not be registered.
      if (worktreeCreated && !workspaceSaved) {
        try {
          await this.worktrees.remove(worktreePath);
        } catch {
          // Preserve the original error.
        }
      }

      if (!executionRecorded) {
        try {
          this.executions.record({
            taskId,
            provider: provider.name,
            stage: "implementation",
            success: false,
            error: message,
            exitCode: null,
            durationMs: Date.now() - startedAt,
          });
        } catch {
          // Preserve the original error.
        }
      }

      this.tasks.transition(taskId, "failed");

      throw error;
    }
  }

  async reviseTask(taskId: string, feedback: string): Promise<AgentResult> {
    const task = this.tasks.findById(taskId);

    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    if (task.status !== "reviewing") {
      throw new Error(
        `Task "${taskId}" cannot be revised in status "${task.status}". Expected "reviewing".`,
      );
    }

    if (task.approval?.decision !== "approved" || !task.plan) {
      throw new Error("Approved plan is required for revision.");
    }

    const workspace = this.workspaces.findByTaskId(taskId);

    if (!workspace || workspace.cleanedAt) {
      throw new Error(`No active worktree found for task: ${taskId}`);
    }

    const provider = this.providers.get(this.implementationProvider);

    if (!(await provider.checkAvailability())) {
      throw new Error(`Provider "${provider.name}" is not available.`);
    }

    await this.worktrees.verify(
      workspace.worktreePath,
      workspace.baseCommit,
      workspace.branchName,
    );

    this.tasks.transition(taskId, "executing");

    return this.runImplementationInWorktree(
      taskId,
      provider,
      workspace.worktreePath,
      this.buildRevisionPrompt(task.prompt, task.plan, feedback),
    );
  }

  async resumeTask(taskId: string): Promise<AgentResult> {
    const task = this.tasks.findById(taskId);

    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    if (task.status === "approved") {
      return this.executeTask(taskId);
    }

    if (task.status === "failed") {
      const nextStatus = this.tasks.retry(taskId);

      if (nextStatus !== "approved") {
        throw new Error(
          `Task "${taskId}" was reset to "${nextStatus}" because it has no approved plan. Run "plan" first.`,
        );
      }
    } else if (task.status !== "executing") {
      throw new Error(
        `Task "${taskId}" cannot be resumed from status "${task.status}".`,
      );
    }

    const existingWorkspace = this.workspaces.findByTaskId(taskId);

    if (!existingWorkspace || existingWorkspace.cleanedAt) {
      if (this.tasks.findById(taskId)?.status === "executing") {
        this.tasks.transition(taskId, "failed");
        this.tasks.retry(taskId);
      }

      return this.executeTask(taskId);
    }

    const refreshed = this.tasks.findById(taskId);

    if (!refreshed?.plan || refreshed.approval?.decision !== "approved") {
      throw new Error("Approved plan is required to resume execution.");
    }

    const provider = this.providers.get(this.implementationProvider);

    if (!(await provider.checkAvailability())) {
      throw new Error(`Provider "${provider.name}" is not available.`);
    }

    await this.worktrees.verify(
      existingWorkspace.worktreePath,
      existingWorkspace.baseCommit,
      existingWorkspace.branchName,
    );

    if (refreshed.status === "approved") {
      this.tasks.claimExecution(taskId);
    }

    return this.runImplementationInWorktree(
      taskId,
      provider,
      existingWorkspace.worktreePath,
      this.buildImplementationPrompt(refreshed.prompt, refreshed.plan),
    );
  }

  private async runImplementationInWorktree(
    taskId: string,
    provider: ReturnType<ProviderRegistry["get"]>,
    worktreePath: string,
    prompt: string,
  ): Promise<AgentResult> {
    const startedAt = Date.now();
    let executionRecorded = false;

    try {
      const result = await provider.execute(prompt, {
        workspace: worktreePath,
        taskId,
        ...(this.options.timeoutMs !== undefined
          ? { timeoutMs: this.options.timeoutMs }
          : {}),
      });

      this.executions.record({
        taskId,
        provider: provider.name,
        stage: "implementation",
        success: result.success,
        output: result.output,
        ...(result.error ? { error: result.error } : {}),
        exitCode: result.exitCode,
        durationMs: result.durationMs,
      });

      executionRecorded = true;

      this.tasks.transition(
        taskId,
        result.success ? "reviewing" : "failed",
      );

      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      if (!executionRecorded) {
        try {
          this.executions.record({
            taskId,
            provider: provider.name,
            stage: "implementation",
            success: false,
            error: message,
            exitCode: null,
            durationMs: Date.now() - startedAt,
          });
        } catch {
          // Preserve the original error.
        }
      }

      this.tasks.transition(taskId, "failed");

      throw error;
    }
  }

  private buildRevisionPrompt(
    originalPrompt: string,
    approvedPlan: string,
    feedback: string,
  ): string {
    return `
You are revising an implementation based on automated code review feedback.

USER TASK:
${originalPrompt}

APPROVED IMPLEMENTATION PLAN:
${approvedPlan}

REVIEW FEEDBACK TO ADDRESS:
${feedback}

RULES:
1. Address every issue raised in the review feedback while staying within the approved plan.
2. Work only inside the provided project workspace.
3. Do not modify files outside this workspace.
4. Do not commit, push, merge, or publish changes.
5. Do not access or expose credentials, secrets, or environment values.
6. Run relevant tests and checks when practical.
7. Report files changed, commands run, test results, and how the feedback was addressed.

Apply the requested revisions now.
`.trim();
  }

  private buildImplementationPrompt(
    originalPrompt: string,
    approvedPlan: string,
  ): string {
    return `
You are implementing an approved software development task.

USER TASK:
${originalPrompt}

APPROVED IMPLEMENTATION PLAN:
${approvedPlan}

RULES:
1. Follow the approved plan.
2. Work only inside the provided project workspace.
3. Do not modify files outside this workspace.
4. Do not change the approved requirements or scope.
5. Do not commit, push, merge, or publish changes.
6. Do not access or expose credentials, secrets, or environment values.
7. Run relevant tests and checks when practical.
8. Report files changed, commands run, test results, and any unfinished work.

Implement the approved plan now.
`.trim();
  }
}
