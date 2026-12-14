import type { DatabaseSync } from "node:sqlite";
import type { Task, TaskApproval } from "../workflows/task.js";
import type { TaskStatus } from "../workflows/task-state.js";
import { calculatePlanHash } from "../workflows/plan-hash.js";
import { transitionTask } from "../workflows/task-state.js";

interface TaskRow {
  id: string;
  prompt: string;
  workspace: string;
  status: TaskStatus;
  plan: string | null;
  plan_hash: string | null;
  created_at: string;
  updated_at: string;
}

interface ApprovalRow {
  decision: "approved" | "rejected";
  decided_at: string;
}

export class TaskRepository {
  constructor(private readonly db: DatabaseSync) { }

  transition(id: string, next: TaskStatus): void {
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const row = this.db.prepare(`
      SELECT status FROM tasks WHERE id = ?
    `).get(id) as { status: TaskStatus } | undefined;

      if (!row) {
        throw new Error("Task not found.");
      }

      // Validate against the central state machine.
      transitionTask(row.status, next);

      const result = this.db.prepare(`
      UPDATE tasks
      SET status = ?, updated_at = ?
      WHERE id = ? AND status = ?
    `).run(
        next,
        new Date().toISOString(),
        id,
        row.status,
      );

      if (Number(result.changes) !== 1) {
        throw new Error("Task transition failed.");
      }

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  create(task: Task): void {
    this.db.prepare(`
      INSERT INTO tasks (
        id, prompt, workspace, status, plan,
        plan_hash, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      task.id,
      task.prompt,
      task.workspace,
      task.status,
      task.plan,
      null,
      task.createdAt,
      task.updatedAt,
    );

  }
  startPlanning(id: string): void {
    const result = this.db.prepare(`
    UPDATE tasks
    SET status = 'planning',
        updated_at = ?
    WHERE id = ? AND status = 'submitted'
  `).run(new Date().toISOString(), id);

    if (Number(result.changes) !== 1) {
      throw new Error("Task not found or not in submitted state.");
    }
  }

  findById(id: string): Task | null {
    const row = this.db.prepare(
      "SELECT * FROM tasks WHERE id = ?",
    ).get(id) as TaskRow | undefined;

    if (!row) return null;

    const approval = this.db.prepare(`
      SELECT decision, decided_at
      FROM approvals
      WHERE task_id = ?
    `).get(id) as ApprovalRow | undefined;

    const taskApproval: TaskApproval | null = approval
      ? {
        decision: approval.decision,
        decidedAt: approval.decided_at,
      }
      : null;

    return {
      id: row.id,
      prompt: row.prompt,
      workspace: row.workspace,
      status: row.status,
      plan: row.plan,
      approval: taskApproval,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  findAll(options?: { status?: TaskStatus; limit?: number }): Task[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (options?.status) {
      conditions.push("tasks.status = ?");
      params.push(options.status);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = options?.limit ? `LIMIT ${Number(options.limit)}` : "";

    const rows = this.db.prepare(`
      SELECT
        tasks.*,
        approvals.decision AS approval_decision,
        approvals.decided_at AS approval_decided_at
      FROM tasks
      LEFT JOIN approvals ON approvals.task_id = tasks.id
      ${where}
      ORDER BY tasks.updated_at DESC
      ${limit}
    `).all(...params) as unknown as Array<
      TaskRow & {
        approval_decision: "approved" | "rejected" | null;
        approval_decided_at: string | null;
      }
    >;

    return rows.map((row) => ({
      id: row.id,
      prompt: row.prompt,
      workspace: row.workspace,
      status: row.status,
      plan: row.plan,
      approval: row.approval_decision && row.approval_decided_at
        ? {
          decision: row.approval_decision,
          decidedAt: row.approval_decided_at,
        }
        : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  retry(id: string): TaskStatus {
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const row = this.db.prepare(`
        SELECT
          tasks.status,
          tasks.plan,
          tasks.plan_hash,
          approvals.decision,
          approvals.plan_hash AS approved_plan_hash
        FROM tasks
        LEFT JOIN approvals ON approvals.task_id = tasks.id
        WHERE tasks.id = ?
      `).get(id) as {
        status: TaskStatus;
        plan: string | null;
        plan_hash: string | null;
        decision: string | null;
        approved_plan_hash: string | null;
      } | undefined;

      if (!row) {
        throw new Error(`Task not found: ${id}`);
      }

      if (row.status !== "failed") {
        throw new Error(
          `Only failed tasks can be retried. Current status: ${row.status}`,
        );
      }

      const hasValidApproval =
        row.decision === "approved" &&
        Boolean(row.plan) &&
        Boolean(row.plan_hash) &&
        row.plan_hash === row.approved_plan_hash &&
        calculatePlanHash(row.plan!) === row.plan_hash;

      const nextStatus: TaskStatus = hasValidApproval ? "approved" : "submitted";
      transitionTask(row.status, nextStatus);

      this.db.prepare(`
        UPDATE tasks
        SET status = ?,
            updated_at = ?
        WHERE id = ? AND status = 'failed'
      `).run(nextStatus, new Date().toISOString(), id);

      this.db.exec("COMMIT");
      return nextStatus;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  claimExecution(id: string): void {
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const row = this.db.prepare(`
      SELECT
        tasks.status,
        tasks.plan,
        tasks.plan_hash,
        approvals.decision,
        approvals.plan_hash AS approved_plan_hash
      FROM tasks
      LEFT JOIN approvals ON approvals.task_id = tasks.id
      WHERE tasks.id = ?
    `).get(id) as {
        status: TaskStatus;
        plan: string | null;
        plan_hash: string | null;
        decision: string | null;
        approved_plan_hash: string | null;
      } | undefined;

      if (
        !row ||
        row.status !== "approved" ||
        row.decision !== "approved" ||
        !row.plan ||
        !row.plan_hash ||
        row.plan_hash !== row.approved_plan_hash ||
        calculatePlanHash(row.plan) !== row.plan_hash
      ) {
        throw new Error(
          "Execution denied: valid approval for the current plan is required.",
        );
      }

      const result = this.db.prepare(`
      UPDATE tasks
      SET status = 'executing',
          updated_at = ?
      WHERE id = ? AND status = 'approved'
    `).run(new Date().toISOString(), id);

      if (Number(result.changes) !== 1) {
        throw new Error("Task execution could not be claimed.");
      }

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  submitPlan(id: string, plan: string): void {
    if (!plan.trim()) {
      throw new Error("Plan cannot be empty.");
    }

    const result = this.db.prepare(`
      UPDATE tasks
      SET plan = ?,
          plan_hash = ?,
          status = 'awaiting_approval',
          updated_at = ?
      WHERE id = ? AND status = 'planning'
    `).run(
      plan,
      calculatePlanHash(plan),
      new Date().toISOString(),
      id,
    );

    if (Number(result.changes) !== 1) {
      throw new Error("Task not found or not in planning state.");
    }
  }

  recordDecision(
    id: string,
    decision: "approved" | "rejected",
  ): void {
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const row = this.db.prepare(`
        SELECT status, plan, plan_hash
        FROM tasks
        WHERE id = ?
      `).get(id) as {
        status: TaskStatus;
        plan: string | null;
        plan_hash: string | null;
      } | undefined;

      if (
        !row ||
        row.status !== "awaiting_approval" ||
        !row.plan ||
        !row.plan_hash
      ) {
        throw new Error("Task is not awaiting approval.");
      }

      if (calculatePlanHash(row.plan) !== row.plan_hash) {
        throw new Error("Plan integrity verification failed.");
      }

      const now = new Date().toISOString();

      this.db.prepare(`
        INSERT INTO approvals (
          task_id, decision, plan_hash, decided_at
        )
        VALUES (?, ?, ?, ?)
      `).run(id, decision, row.plan_hash, now);

      this.db.prepare(`
        UPDATE tasks
        SET status = ?, updated_at = ?
        WHERE id = ? AND status = 'awaiting_approval'
      `).run(decision, now, id);

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  assertExecutionAllowed(id: string): void {
    const row = this.db.prepare(`
      SELECT
        tasks.status,
        tasks.plan,
        tasks.plan_hash,
        approvals.decision,
        approvals.plan_hash AS approved_plan_hash
      FROM tasks
      LEFT JOIN approvals ON approvals.task_id = tasks.id
      WHERE tasks.id = ?
    `).get(id) as {
      status: TaskStatus;
      plan: string | null;
      plan_hash: string | null;
      decision: string | null;
      approved_plan_hash: string | null;
    } | undefined;

    if (
      !row ||
      row.status !== "approved" ||
      row.decision !== "approved" ||
      !row.plan ||
      !row.plan_hash ||
      row.plan_hash !== row.approved_plan_hash ||
      calculatePlanHash(row.plan) !== row.plan_hash
    ) {
      throw new Error(
        "Execution denied: valid approval for the current plan is required.",
      );
    }
  }
}
