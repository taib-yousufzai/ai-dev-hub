import { describe, expect, it } from "vitest";
import {
  approveTask,
  completeTask,
  createTask,
  failTask,
  rejectTask,
  startExecution,
  startPlanning,
  startReview,
  submitPlan,
} from "./task.js";

function createPendingTask() {
  return startPlanning(
    createTask(
      "Build a REST API",
      "/tmp/test-project",
    ),
  );
}

function createAwaitingApprovalTask() {
  return submitPlan(
    createPendingTask(),
    "1. Inspect project\n2. Implement API\n3. Add tests",
  );
}

describe("Task model", () => {
  it("creates a task with initial values", () => {
    const task = createTask("Build an API", "/tmp/project");

    expect(task.id).toBeTruthy();
    expect(task.status).toBe("submitted");
    expect(task.plan).toBeNull();
    expect(task.approval).toBeNull();
  });

  it("rejects empty prompts and workspaces", () => {
    expect(() => createTask("", "/tmp/project")).toThrow();
    expect(() => createTask("Build API", " ")).toThrow();
  });

  it("starts planning", () => {
    const task = startPlanning(
      createTask("Build API", "/tmp/project"),
    );

    expect(task.status).toBe("planning");
  });

  it("submits a plan for approval", () => {
    const task = createAwaitingApprovalTask();

    expect(task.status).toBe("awaiting_approval");
    expect(task.plan).toContain("Implement API");
  });

  it("rejects empty plans", () => {
    expect(() => submitPlan(createPendingTask(), " ")).toThrow();
  });

  it("records explicit approval", () => {
    const task = approveTask(createAwaitingApprovalTask());

    expect(task.status).toBe("approved");
    expect(task.approval?.decision).toBe("approved");
    expect(task.approval?.decidedAt).toBeTruthy();
  });

  it("records rejection", () => {
    const task = rejectTask(createAwaitingApprovalTask());

    expect(task.status).toBe("rejected");
    expect(task.approval?.decision).toBe("rejected");
  });

  it("does not execute an unapproved task", () => {
    const task = createAwaitingApprovalTask();

    expect(() => startExecution(task)).toThrow(
      "Execution requires explicit user approval.",
    );
  });

  it("does not execute a rejected task", () => {
    const task = rejectTask(createAwaitingApprovalTask());

    expect(() => startExecution(task)).toThrow();
  });

  it("executes an approved task", () => {
    const approved = approveTask(createAwaitingApprovalTask());
    const executing = startExecution(approved);

    expect(executing.status).toBe("executing");
  });

  it("supports the review and completion lifecycle", () => {
    const approved = approveTask(createAwaitingApprovalTask());
    const executing = startExecution(approved);
    const reviewing = startReview(executing);
    const completed = completeTask(reviewing);

    expect(completed.status).toBe("completed");
  });

  it("supports failure during execution", () => {
    const approved = approveTask(createAwaitingApprovalTask());
    const executing = startExecution(approved);
    const failed = failTask(executing);

    expect(failed.status).toBe("failed");
  });
});
