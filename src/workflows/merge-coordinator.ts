import type { TaskRepository } from "../database/task-repository.js";
import type { TaskWorkspaceRepository } from "../database/task-workspace-repository.js";
import type { ReviewRepository } from "../database/review-repository.js";
import type { WorktreeManager } from "../git/worktree-manager.js";
import type { ObsidianMemory } from "../memory/obsidian-memory.js";

export interface MergeResult {
  taskId: string;
  branchName: string;
  mergedCommit: string;
}

export class MergeCoordinator {
  constructor(
    private readonly tasks: TaskRepository,
    private readonly workspaces: TaskWorkspaceRepository,
    private readonly reviews: ReviewRepository,
    private readonly worktrees: WorktreeManager,
    private readonly memory?: ObsidianMemory,
  ) {}

  async mergeTask(
    taskId: string,
    options: { force?: boolean } = {},
  ): Promise<MergeResult> {
    const task = this.tasks.findById(taskId);

    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    if (task.status !== "reviewing") {
      throw new Error(
        `Task "${taskId}" cannot be merged in status "${task.status}". Expected "reviewing".`,
      );
    }

    if (!options.force) {
      const latestReview = this.reviews.findLatestByTaskId(taskId);

      if (!latestReview) {
        throw new Error(
          `Task "${taskId}" has not been reviewed yet. Run "review ${taskId}" first or pass --force.`,
        );
      }

      if (latestReview.verdict !== "approved") {
        throw new Error(
          `Latest review verdict is "${latestReview.verdict}". Address review feedback or pass --force to merge anyway.`,
        );
      }
    }

    const workspace = this.workspaces.findByTaskId(taskId);

    if (!workspace || workspace.cleanedAt) {
      throw new Error(`No active worktree found for task: ${taskId}`);
    }

    const { mergedCommit } = await this.worktrees.mergeAndCleanup(
      task.workspace,
      workspace.worktreePath,
      workspace.branchName,
      `Implement task ${taskId}`,
    );

    this.workspaces.markCleaned(taskId);
    this.tasks.transition(taskId, "completed");

    if (this.memory) {
      const completedTask = this.tasks.findById(taskId);
      if (completedTask) {
        this.memory.syncTask(completedTask, {
          reviews: this.reviews.findByTaskId(taskId),
          workspace,
          mergedCommit,
        });
      }
    }

    return {
      taskId,
      branchName: workspace.branchName,
      mergedCommit,
    };
  }
}

