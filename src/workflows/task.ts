import { randomUUID } from "node:crypto";
import type { TaskStatus } from "./task-state.js";
import { transitionTask } from "./task-state.js";

export interface TaskApproval {
  decision: "approved" | "rejected";
  decidedAt: string;
}

export interface Task {
  id: string;
  prompt: string;
  workspace: string;
  status: TaskStatus;
  plan: string | null;
  approval: TaskApproval | null;
  createdAt: string;
  updatedAt: string;
}

export function createTask(
  prompt: string,
  workspace: string,
): Task {
  if (!prompt.trim()) {
    throw new Error("Task prompt cannot be empty.");
  }

  if (!workspace.trim()) {
    throw new Error("Task workspace cannot be empty.");
  }

  const now = new Date().toISOString();

  return {
    id: randomUUID(),
    prompt,
    workspace,
    status: "submitted",
    plan: null,
    approval: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function startPlanning(task: Task): Task {
  return updateStatus(task, "planning");
}

export function submitPlan(task: Task, plan: string): Task {
  if (!plan.trim()) {
    throw new Error("Plan cannot be empty.");
  }

  if (task.status !== "planning") {
    throw new Error("Task must be planning before submitting a plan.");
  }

  return {
    ...task,
    plan,
    status: transitionTask(task.status, "awaiting_approval"),
    updatedAt: new Date().toISOString(),
  };
}

export function approveTask(task: Task): Task {
  if (task.status !== "awaiting_approval" || !task.plan) {
    throw new Error("Task must have a pending plan before approval.");
  }

  const now = new Date().toISOString();

  return {
    ...task,
    status: transitionTask(task.status, "approved"),
    approval: {
      decision: "approved",
      decidedAt: now,
    },
    updatedAt: now,
  };
}

export function rejectTask(task: Task): Task {
  if (task.status !== "awaiting_approval" || !task.plan) {
    throw new Error("Task must have a pending plan before rejection.");
  }

  const now = new Date().toISOString();

  return {
    ...task,
    status: transitionTask(task.status, "rejected"),
    approval: {
      decision: "rejected",
      decidedAt: now,
    },
    updatedAt: now,
  };
}

export function startExecution(task: Task): Task {
  if (
    task.status !== "approved" ||
    task.approval?.decision !== "approved"
  ) {
    throw new Error("Execution requires explicit user approval.");
  }

  return updateStatus(task, "executing");
}

export function startReview(task: Task): Task {
  return updateStatus(task, "reviewing");
}

export function completeTask(task: Task): Task {
  return updateStatus(task, "completed");
}

export function failTask(task: Task): Task {
  return updateStatus(task, "failed");
}

function updateStatus(task: Task, next: TaskStatus): Task {
  return {
    ...task,
    status: transitionTask(task.status, next),
    updatedAt: new Date().toISOString(),
  };
}
