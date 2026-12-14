import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "./database.js";
import { initializeSchema } from "./schema.js";
import { TaskRepository } from "./task-repository.js";
import { createTask } from "../workflows/task.js";

describe("TaskRepository", () => {
  let directory: string;
  let database: Database;
  let repository: TaskRepository;

  it("atomically claims an approved task for execution", () => {
    const task = prepareApproval();
    repository.recordDecision(task.id, "approved");

    repository.claimExecution(task.id);

    expect(repository.findById(task.id)?.status).toBe("executing");
  });

  it("does not allow an approved task to be claimed twice", () => {
    const task = prepareApproval();
    repository.recordDecision(task.id, "approved");

    repository.claimExecution(task.id);

    expect(() => repository.claimExecution(task.id)).toThrow();
  });

  it("does not claim a task with a modified plan", () => {
    const task = prepareApproval();
    repository.recordDecision(task.id, "approved");

    database.db.prepare(`
    UPDATE tasks SET plan = ? WHERE id = ?
  `).run("Tampered plan", task.id);

    expect(() => repository.claimExecution(task.id)).toThrow(
      "Execution denied",
    );

    expect(repository.findById(task.id)?.status).toBe("approved");
  });
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "ai-dev-hub-test-"));
    database = new Database(join(directory, "test.db"));
    initializeSchema(database.db);
    repository = new TaskRepository(database.db);
  });

  afterEach(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function createPlanningTask() {
    const task = createTask("Build an API", directory);
    repository.create(task);
    repository.startPlanning(task.id);
    return task;
  }

  function prepareApproval() {
    const task = createPlanningTask();
    repository.submitPlan(task.id, "1. Build API\n2. Add tests");
    return task;
  }

  it("creates and retrieves a task", () => {
    const task = createTask("Build API", directory);
    repository.create(task);

    const retrieved = repository.findById(task.id);

    expect(retrieved?.id).toBe(task.id);
    expect(retrieved?.status).toBe("submitted");
    expect(retrieved?.prompt).toBe("Build API");
  });

  it("starts planning only from submitted state", () => {
    const task = createTask("Build API", directory);
    repository.create(task);

    repository.startPlanning(task.id);

    expect(repository.findById(task.id)?.status).toBe("planning");

    expect(() => repository.startPlanning(task.id)).toThrow();
  });

  it("stores a plan and moves task to approval", () => {
    const task = createPlanningTask();
    repository.submitPlan(task.id, "Build API");

    const retrieved = repository.findById(task.id);

    expect(retrieved?.status).toBe("awaiting_approval");
    expect(retrieved?.plan).toBe("Build API");
  });

  it("rejects approval for tasks without a pending plan", () => {
    const task = createTask("Build API", directory);
    repository.create(task);

    expect(() => {
      repository.recordDecision(task.id, "approved");
    }).toThrow();
  });

  it("records approval and permits execution authorization", () => {
    const task = prepareApproval();

    repository.recordDecision(task.id, "approved");

    expect(repository.findById(task.id)?.approval?.decision)
      .toBe("approved");

    expect(() => {
      repository.assertExecutionAllowed(task.id);
    }).not.toThrow();
  });

  it("records rejection and denies execution", () => {
    const task = prepareApproval();

    repository.recordDecision(task.id, "rejected");

    expect(repository.findById(task.id)?.status).toBe("rejected");

    expect(() => {
      repository.assertExecutionAllowed(task.id);
    }).toThrow("Execution denied");
  });

  it("denies execution if the plan is modified after approval", () => {
    const task = prepareApproval();

    repository.recordDecision(task.id, "approved");

    database.db.prepare(`
      UPDATE tasks SET plan = ? WHERE id = ?
    `).run("Modified plan", task.id);

    expect(() => {
      repository.assertExecutionAllowed(task.id);
    }).toThrow("Execution denied");
  });

  it("denies execution if the approval hash is modified", () => {
    const task = prepareApproval();

    repository.recordDecision(task.id, "approved");

    database.db.prepare(`
      UPDATE approvals SET plan_hash = ? WHERE task_id = ?
    `).run("invalid-hash", task.id);

    expect(() => {
      repository.assertExecutionAllowed(task.id);
    }).toThrow("Execution denied");
  });
  it("persists the reviewing transition", () => {
    const task = prepareApproval();
    repository.recordDecision(task.id, "approved");
    repository.claimExecution(task.id);

    repository.transition(task.id, "reviewing");

    expect(repository.findById(task.id)?.status).toBe("reviewing");
  });

  it("persists task completion", () => {
    const task = prepareApproval();
    repository.recordDecision(task.id, "approved");
    repository.claimExecution(task.id);

    repository.transition(task.id, "reviewing");
    repository.transition(task.id, "completed");

    expect(repository.findById(task.id)?.status).toBe("completed");
  });

  it("persists task failure", () => {
    const task = prepareApproval();
    repository.recordDecision(task.id, "approved");
    repository.claimExecution(task.id);

    repository.transition(task.id, "failed");

    expect(repository.findById(task.id)?.status).toBe("failed");
  });

  it("rejects invalid persisted transitions", () => {
    const task = createTask("Build API", directory);
    repository.create(task);

    expect(() => {
      repository.transition(task.id, "completed");
    }).toThrow("Invalid task transition");
  });
});
