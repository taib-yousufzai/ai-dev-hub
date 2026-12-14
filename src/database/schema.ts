import type { DatabaseSync } from "node:sqlite";

export function initializeSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      prompt TEXT NOT NULL,
      workspace TEXT NOT NULL,
      status TEXT NOT NULL,
      plan TEXT,
      plan_hash TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    
    CREATE TABLE IF NOT EXISTS task_workspaces (
    task_id TEXT PRIMARY KEY,
    worktree_path TEXT NOT NULL,
    branch_name TEXT NOT NULL UNIQUE,
    base_commit TEXT NOT NULL,
    created_at TEXT NOT NULL,
    cleaned_at TEXT,
    FOREIGN KEY (task_id) REFERENCES tasks(id)
    );

    CREATE TABLE IF NOT EXISTS approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL UNIQUE,
      decision TEXT NOT NULL CHECK (
        decision IN ('approved', 'rejected')
      ),
      plan_hash TEXT NOT NULL,
      decided_at TEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );

    CREATE TABLE IF NOT EXISTS executions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      stage TEXT NOT NULL,
      success INTEGER NOT NULL,
      output TEXT,
      error TEXT,
      exit_code INTEGER,
      duration_ms INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      round INTEGER NOT NULL,
      verdict TEXT NOT NULL CHECK (
        verdict IN ('approved', 'changes_requested')
      ),
      summary TEXT NOT NULL,
      feedback TEXT NOT NULL,
      raw_output TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
  `);
}
