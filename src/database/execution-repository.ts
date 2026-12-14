import type { DatabaseSync } from "node:sqlite";

export type ExecutionStage =
  | "planning"
  | "implementation"
  | "review";

export interface ExecutionRecord {
  id: number;
  taskId: string;
  provider: string;
  stage: ExecutionStage;
  success: boolean;
  output: string | null;
  error: string | null;
  exitCode: number | null;
  durationMs: number | null;
  createdAt: string;
}

export interface NewExecution {
  taskId: string;
  provider: string;
  stage: ExecutionStage;
  success: boolean;
  output?: string;
  error?: string;
  exitCode: number | null;
  durationMs: number;
}

export class ExecutionRepository {
  constructor(private readonly db: DatabaseSync) {}

  record(execution: NewExecution): number {
    const result = this.db.prepare(`
      INSERT INTO executions (
        task_id,
        provider,
        stage,
        success,
        output,
        error,
        exit_code,
        duration_ms,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      execution.taskId,
      execution.provider,
      execution.stage,
      execution.success ? 1 : 0,
      execution.output ?? null,
      execution.error ?? null,
      execution.exitCode,
      execution.durationMs,
      new Date().toISOString(),
    );

    return Number(result.lastInsertRowid);
  }

  findByTaskId(taskId: string): ExecutionRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM executions
      WHERE task_id = ?
      ORDER BY id ASC
    `).all(taskId) as Array<{
      id: number;
      task_id: string;
      provider: string;
      stage: ExecutionStage;
      success: number;
      output: string | null;
      error: string | null;
      exit_code: number | null;
      duration_ms: number | null;
      created_at: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      provider: row.provider,
      stage: row.stage,
      success: row.success === 1,
      output: row.output,
      error: row.error,
      exitCode: row.exit_code,
      durationMs: row.duration_ms,
      createdAt: row.created_at,
    }));
  }
}
