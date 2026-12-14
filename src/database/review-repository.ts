import type { DatabaseSync } from "node:sqlite";

export type ReviewVerdict = "approved" | "changes_requested";

export interface ReviewRecord {
  id: number;
  taskId: string;
  provider: string;
  round: number;
  verdict: ReviewVerdict;
  summary: string;
  feedback: string;
  rawOutput: string | null;
  createdAt: string;
}

export interface NewReview {
  taskId: string;
  provider: string;
  round: number;
  verdict: ReviewVerdict;
  summary: string;
  feedback: string;
  rawOutput?: string;
}

interface ReviewRow {
  id: number;
  task_id: string;
  provider: string;
  round: number;
  verdict: ReviewVerdict;
  summary: string;
  feedback: string;
  raw_output: string | null;
  created_at: string;
}

export class ReviewRepository {
  constructor(private readonly db: DatabaseSync) {}

  record(review: NewReview): ReviewRecord {
    const createdAt = new Date().toISOString();

    const result = this.db.prepare(`
      INSERT INTO reviews (
        task_id,
        provider,
        round,
        verdict,
        summary,
        feedback,
        raw_output,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      review.taskId,
      review.provider,
      review.round,
      review.verdict,
      review.summary,
      review.feedback,
      review.rawOutput ?? null,
      createdAt,
    );

    return {
      id: Number(result.lastInsertRowid),
      taskId: review.taskId,
      provider: review.provider,
      round: review.round,
      verdict: review.verdict,
      summary: review.summary,
      feedback: review.feedback,
      rawOutput: review.rawOutput ?? null,
      createdAt,
    };
  }

  findByTaskId(taskId: string): ReviewRecord[] {
    const rows = this.db.prepare(`
      SELECT *
      FROM reviews
      WHERE task_id = ?
      ORDER BY round ASC, id ASC
    `).all(taskId) as unknown as ReviewRow[];

    return rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      provider: row.provider,
      round: row.round,
      verdict: row.verdict,
      summary: row.summary,
      feedback: row.feedback,
      rawOutput: row.raw_output,
      createdAt: row.created_at,
    }));
  }

  findLatestByTaskId(taskId: string): ReviewRecord | null {
    const row = this.db.prepare(`
      SELECT *
      FROM reviews
      WHERE task_id = ?
      ORDER BY round DESC, id DESC
      LIMIT 1
    `).get(taskId) as ReviewRow | undefined;

    if (!row) return null;

    return {
      id: row.id,
      taskId: row.task_id,
      provider: row.provider,
      round: row.round,
      verdict: row.verdict,
      summary: row.summary,
      feedback: row.feedback,
      rawOutput: row.raw_output,
      createdAt: row.created_at,
    };
  }

  nextRound(taskId: string): number {
    const row = this.db.prepare(`
      SELECT MAX(round) AS max_round
      FROM reviews
      WHERE task_id = ?
    `).get(taskId) as { max_round: number | null } | undefined;

    return (row?.max_round ?? 0) + 1;
  }
}

