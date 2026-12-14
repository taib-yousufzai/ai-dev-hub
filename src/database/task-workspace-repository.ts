
import type { DatabaseSync } from "node:sqlite";

export interface TaskWorkspace {
  taskId: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
  createdAt: string;
  cleanedAt: string | null;
}

export interface NewTaskWorkspace {
  taskId: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
}

interface TaskWorkspaceRow {
  task_id: string;
  worktree_path: string;
  branch_name: string;
  base_commit: string;
  created_at: string;
  cleaned_at: string | null;
}

export class TaskWorkspaceRepository {
  constructor(private readonly db: DatabaseSync) {}

  create(workspace: NewTaskWorkspace): TaskWorkspace {
    this.db.prepare(`
      INSERT INTO task_workspaces (
        task_id,
        worktree_path,
        branch_name,
        base_commit,
        created_at
      )
      VALUES (?, ?, ?, ?, ?)
    `).run(
      workspace.taskId,
      workspace.worktreePath,
      workspace.branchName,
      workspace.baseCommit,
      new Date().toISOString(),
    );

    const saved = this.findByTaskId(workspace.taskId);

    if (!saved) {
      throw new Error("Failed to save task workspace.");
    }

    return saved;
  }

  findByTaskId(taskId: string): TaskWorkspace | null {
    const row = this.db.prepare(`
      SELECT *
      FROM task_workspaces
      WHERE task_id = ?
    `).get(taskId) as TaskWorkspaceRow | undefined;

    if (!row) return null;

    return {
      taskId: row.task_id,
      worktreePath: row.worktree_path,
      branchName: row.branch_name,
      baseCommit: row.base_commit,
      createdAt: row.created_at,
      cleanedAt: row.cleaned_at,
    };
  }

  markCleaned(taskId: string): void {
    const result = this.db.prepare(`
      UPDATE task_workspaces
      SET cleaned_at = ?
      WHERE task_id = ?
        AND cleaned_at IS NULL
    `).run(new Date().toISOString(), taskId);

    if (Number(result.changes) === 0) {
      throw new Error(
        `No active workspace found for task: ${taskId}`,
      );
    }
  }
}
