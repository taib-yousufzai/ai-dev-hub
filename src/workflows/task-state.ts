export type TaskStatus =
  | "submitted"
  | "planning"
  | "awaiting_approval"
  | "approved"
  | "rejected"
  | "executing"
  | "reviewing"
  | "completed"
  | "failed";

const transitions: Record<TaskStatus, readonly TaskStatus[]> = {
  submitted: ["planning"],
  planning: ["awaiting_approval", "failed"],
  awaiting_approval: ["approved", "rejected"],
  approved: ["executing"],
  rejected: [],
  executing: ["reviewing", "failed"],
  reviewing: ["executing", "completed", "failed"],
  completed: [],
  failed: ["submitted", "approved"],
};

export function canTransition(
  current: TaskStatus,
  next: TaskStatus,
): boolean {
  return transitions[current].includes(next);
}

export function transitionTask(
  current: TaskStatus,
  next: TaskStatus,
): TaskStatus {
  if (!canTransition(current, next)) {
    throw new Error(
      `Invalid task transition: ${current} -> ${next}`,
    );
  }

  return next;
}
