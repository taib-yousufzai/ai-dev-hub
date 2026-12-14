import { z } from "zod";
import type { TaskRepository } from "../database/task-repository.js";
import type { ExecutionRepository } from "../database/execution-repository.js";
import type { TaskWorkspaceRepository } from "../database/task-workspace-repository.js";
import type {
  ReviewRecord,
  ReviewRepository,
} from "../database/review-repository.js";
import type { ProviderRegistry } from "../core/provider-registry.js";
import type { WorktreeChanges, WorktreeManager } from "../git/worktree-manager.js";
import type { ExecutionCoordinator } from "./execution-coordinator.js";
import type { ObsidianMemory } from "../memory/obsidian-memory.js";

const ReviewResponseSchema = z.object({
  verdict: z.enum(["approved", "changes_requested"]),
  summary: z.string().min(1),
  feedback: z.string(),
});

export interface ReviewCoordinatorOptions {
  reviewProvider?: string;
  timeoutMs?: number;
  memory?: ObsidianMemory;
}

export interface RevisionLoopResult {
  review: ReviewRecord;
  roundsExecuted: number;
}

export function parseReviewOutput(output: string): z.infer<typeof ReviewResponseSchema> {
  const trimmed = output.trim();

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidates: string[] = [];

  if (fenceMatch?.[1]) {
    candidates.push(fenceMatch[1].trim());
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");

  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      const validated = ReviewResponseSchema.safeParse(parsed);

      if (validated.success) {
        return validated.data;
      }
    } catch {
      // Try next candidate.
    }
  }

  return {
    verdict: "changes_requested",
    summary: "Review output was not valid structured JSON.",
    feedback: trimmed || "Reviewer returned an empty response.",
  };
}

export class ReviewCoordinator {
  private readonly reviewProvider: string;

  constructor(
    private readonly tasks: TaskRepository,
    private readonly executions: ExecutionRepository,
    private readonly workspaces: TaskWorkspaceRepository,
    private readonly reviews: ReviewRepository,
    private readonly providers: ProviderRegistry,
    private readonly worktrees: WorktreeManager,
    private readonly options: ReviewCoordinatorOptions = {},
  ) {
    this.reviewProvider = options.reviewProvider ?? "codex";
  }

  async reviewTask(taskId: string): Promise<ReviewRecord> {
    const task = this.tasks.findById(taskId);

    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    if (task.status !== "reviewing") {
      throw new Error(
        `Task "${taskId}" cannot be reviewed in status "${task.status}". Expected "reviewing".`,
      );
    }

    if (!task.plan) {
      throw new Error("Task has no implementation plan to review against.");
    }

    const workspace = this.workspaces.findByTaskId(taskId);

    if (!workspace || workspace.cleanedAt) {
      throw new Error(`No active worktree found for task: ${taskId}`);
    }

    const changes = await this.worktrees.inspectChanges(
      workspace.worktreePath,
      workspace.baseCommit,
    );

    const round = this.reviews.nextRound(taskId);

    if (!changes.hasChanges) {
      return this.reviews.record({
        taskId,
        provider: this.reviewProvider,
        round,
        verdict: "changes_requested",
        summary: "No changes were detected in the worktree.",
        feedback:
          "The isolated worktree has no modified or untracked files compared to the base commit. Implement the approved plan inside the worktree.",
      });
    }

    const provider = this.providers.get(this.reviewProvider);

    if (!(await provider.checkAvailability())) {
      throw new Error(`Provider "${provider.name}" is not available.`);
    }

    const prompt = this.buildReviewPrompt(
      task.prompt,
      task.plan,
      changes,
    );

    const result = await provider.execute(prompt, {
      workspace: workspace.worktreePath,
      taskId,
      ...(this.options.timeoutMs !== undefined
        ? { timeoutMs: this.options.timeoutMs }
        : {}),
    });

    this.executions.record({
      taskId,
      provider: provider.name,
      stage: "review",
      success: result.success,
      output: result.output,
      ...(result.error ? { error: result.error } : {}),
      exitCode: result.exitCode,
      durationMs: result.durationMs,
    });

    if (!result.success) {
      throw new Error(
        `Code review failed: ${result.error ?? "Review provider failed."}`,
      );
    }

    const parsed = parseReviewOutput(result.output);

    const record = this.reviews.record({
      taskId,
      provider: provider.name,
      round,
      verdict: parsed.verdict,
      summary: parsed.summary,
      feedback: parsed.feedback,
      rawOutput: result.output,
    });

    if (this.options.memory) {
      const updatedTask = this.tasks.findById(taskId);
      if (updatedTask) {
        this.options.memory.syncTask(updatedTask, {
          reviews: this.reviews.findByTaskId(taskId),
          workspace,
        });
      }

      if (record.verdict === "changes_requested") {
        this.options.memory.appendProjectLearning(
          task.workspace,
          `Task \`${taskId}\` review round ${record.round} (${record.provider}): ${record.summary}`,
        );
      }
    }

    return record;
  }

  async runRevisionLoop(
    taskId: string,
    executionCoordinator: ExecutionCoordinator,
    options: { maxRounds?: number } = {},
  ): Promise<RevisionLoopResult> {
    const maxRounds = options.maxRounds ?? 3;

    if (maxRounds < 1) {
      throw new Error("maxRounds must be at least 1.");
    }

    let review = await this.reviewTask(taskId);
    let roundsExecuted = 0;

    while (
      review.verdict === "changes_requested" &&
      roundsExecuted < maxRounds
    ) {
      const revision = await executionCoordinator.reviseTask(
        taskId,
        review.feedback,
      );

      roundsExecuted += 1;

      if (!revision.success) {
        throw new Error(
          `Revision round ${roundsExecuted} failed: ${revision.error ?? "Implementation failed."}`,
        );
      }

      review = await this.reviewTask(taskId);
    }

    return {
      review,
      roundsExecuted,
    };
  }

  private buildReviewPrompt(
    originalPrompt: string,
    approvedPlan: string,
    changes: WorktreeChanges,
  ): string {
    const untrackedSection =
      changes.untrackedFiles.length === 0
        ? "None"
        : changes.untrackedFiles
            .map(
              (file) =>
                `### New file: ${file.path}\n\`\`\`\n${file.content}\n\`\`\``,
            )
            .join("\n\n");

    return `
You are the automated code review agent for AI Dev Hub.
Inspect the actual changes in this worktree against the user task and approved implementation plan.
Do NOT modify any files.

USER TASK:
${originalPrompt}

APPROVED IMPLEMENTATION PLAN:
${approvedPlan}

GIT STATUS:
${changes.statusOutput || "(clean)"}

GIT DIFF (tracked changes against base commit):
${changes.diffOutput || "(no tracked diff)"}

NEW / UNTRACKED FILES:
${untrackedSection}

REVIEW CRITERIA:
1. Verify all requirements from the user task and approved plan are implemented.
2. Check correctness, edge cases, error handling, and TypeScript/code quality.
3. Verify no out-of-scope changes, secrets, or unintended modifications were introduced.

Respond ONLY with a valid JSON object matching this exact schema:
{
  "verdict": "approved" | "changes_requested",
  "summary": "Brief 1-2 sentence summary of the review.",
  "feedback": "Specific, actionable issues to fix if changes_requested, or brief confirmation notes if approved."
}
`.trim();
  }
}

