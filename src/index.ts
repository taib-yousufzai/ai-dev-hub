
import { Command } from "commander";
import { existsSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline/promises";

import { Database } from "./database/database.js";
import { initializeSchema } from "./database/schema.js";
import { TaskRepository } from "./database/task-repository.js";
import { ExecutionRepository } from "./database/execution-repository.js";

import { ProviderRegistry } from "./core/provider-registry.js";
import { CodexProvider } from "./providers/codex/codex.provider.js";
import { AntigravityProvider } from "./providers/antigravity/antigravity.provider.js";
import { ClaudeProvider } from "./providers/claude/claude.provider.js";
import { ObsidianMemory } from "./memory/obsidian-memory.js";

import { WorkflowOrchestrator } from "./workflows/workflow-orchestrator.js";

import { TaskWorkspaceRepository } from "./database/task-workspace-repository.js";
import { ReviewRepository } from "./database/review-repository.js";
import { WorktreeManager } from "./git/worktree-manager.js";
import { ExecutionCoordinator } from "./workflows/execution-coordinator.js";
import { ReviewCoordinator } from "./workflows/review-coordinator.js";
import { MergeCoordinator } from "./workflows/merge-coordinator.js";
import type { TaskStatus } from "./workflows/task-state.js";
import { createDashboardServer } from "./server/dashboard.js";

function createRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();

  registry.register(new CodexProvider());
  registry.register(new AntigravityProvider());
  registry.register(
    new ClaudeProvider(process.env.CLAUDE_BIN ?? "claude", "plan"),
  );

  return registry;
}
function createExecutionRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();

  registry.register(
    new AntigravityProvider(
      process.env.AGY_BIN ?? "agy",
      "accept-edits",
    ),
  );
  registry.register(
    new ClaudeProvider(process.env.CLAUDE_BIN ?? "claude", "accept-edits"),
  );

  return registry;
}

function createMemory(vaultPath?: string): ObsidianMemory {
  return new ObsidianMemory(
    vaultPath !== undefined ? { vaultPath } : undefined,
  );
}
async function withDatabase<T>(
  operation: (
    tasks: TaskRepository,
    executions: ExecutionRepository,
    workspaces: TaskWorkspaceRepository,
    reviews: ReviewRepository,
  ) => Promise<T> | T,
): Promise<T> {
  const database = new Database(
    join(process.cwd(), "data", "ai-dev-hub.db"),
  );

  try {
    initializeSchema(database.db);

    const tasks = new TaskRepository(database.db);
    const executions = new ExecutionRepository(database.db);
    const workspaces = new TaskWorkspaceRepository(database.db);
    const reviews = new ReviewRepository(database.db);

    return await operation(tasks, executions, workspaces, reviews);
  } finally {
    database.close();
  }
}

async function checkProviders(): Promise<void> {
  const registry = createRegistry();

  console.log("Checking provider availability...\n");

  const results = await registry.checkAll();

  for (const [name, available] of Object.entries(results)) {
    console.log(`${name}: ${available ? "Available" : "Unavailable"}`);
  }

  if (Object.values(results).some((available) => !available)) {
    process.exitCode = 1;
  }
}

async function planTask(
  prompt: string,
  workspace: string,
  planningProvider = "codex",
): Promise<void> {
  const absoluteWorkspace = resolve(workspace);

  if (!existsSync(absoluteWorkspace)) {
    throw new Error(`Workspace does not exist: ${absoluteWorkspace}`);
  }

  if (!statSync(absoluteWorkspace).isDirectory()) {
    throw new Error(`Workspace is not a directory: ${absoluteWorkspace}`);
  }

  const registry = createRegistry();

  if (!(await registry.get(planningProvider).checkAvailability())) {
    throw new Error(`Provider "${planningProvider}" is unavailable.`);
  }

  const database = new Database(
    join(process.cwd(), "data", "ai-dev-hub.db"),
  );

  try {
    initializeSchema(database.db);

    const tasks = new TaskRepository(database.db);
    const executions = new ExecutionRepository(database.db);
    const memory = createMemory();

    const orchestrator = new WorkflowOrchestrator(
      tasks,
      executions,
      registry,
      planningProvider,
      memory,
    );

    console.log("\nCreating task...");
    console.log(`Workspace: ${absoluteWorkspace}`);
    console.log(`\nGenerating plan with ${planningProvider}...\n`);

    const task = await orchestrator.planTask(prompt, absoluteWorkspace);

    console.log("========================================");
    console.log("PLAN GENERATED");
    console.log("========================================");
    console.log(`\nTask ID: ${task.id}`);
    console.log(`Status: ${task.status}`);
    console.log("\nImplementation plan:\n");
    console.log(task.plan);

    console.log("\nWaiting for explicit user approval.");
    console.log("No implementation has been started.");
  } finally {
    database.close();
  }
}

async function showTask(taskId: string): Promise<void> {
  await withDatabase((tasks, executions, workspaces, reviews) => {
    const task = tasks.findById(taskId);

    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    console.log("\n========================================");
    console.log("TASK DETAILS");
    console.log("========================================");
    console.log(`ID: ${task.id}`);
    console.log(`Status: ${task.status}`);
    console.log(`Workspace: ${task.workspace}`);
    console.log(`Created: ${task.createdAt}`);
    console.log(`Updated: ${task.updatedAt}`);

    console.log("\nPrompt:\n");
    console.log(task.prompt);

    console.log("\nPlan:\n");
    console.log(task.plan ?? "No plan generated.");

    console.log("\nApproval:");
    console.log(task.approval
      ? `${task.approval.decision} at ${task.approval.decidedAt}`
      : "No decision recorded.");

    const workspace = workspaces.findByTaskId(taskId);

    if (workspace) {
      console.log("\nExecution worktree:");
      console.log(`Path: ${workspace.worktreePath}`);
      console.log(`Branch: ${workspace.branchName}`);
      console.log(`Base commit: ${workspace.baseCommit}`);
      console.log(`Cleaned: ${workspace.cleanedAt ?? "No"}`);
    }

    const reviewHistory = reviews.findByTaskId(taskId);
    console.log("\nCode reviews:");
    if (reviewHistory.length === 0) {
      console.log("No reviews recorded.");
    } else {
      for (const review of reviewHistory) {
        console.log(
          `- Round ${review.round} | ${review.provider} | ${review.verdict} | ${review.summary}`,
        );
      }
    }

    console.log("\nExecution history:");

    const history = executions.findByTaskId(taskId);

    if (history.length === 0) {
      console.log("No executions recorded.");
    } else {
      for (const execution of history) {
        console.log(
          `- ${execution.stage} | ${execution.provider} | ` +
          `${execution.success ? "Success" : "Failure"} | ` +
          `${execution.durationMs}ms`,
        );
      }
    }
  });
}

async function decideTask(
  taskId: string,
  decision: "approved" | "rejected",
): Promise<void> {
  await withDatabase(async (tasks) => {
    const task = tasks.findById(taskId);

    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    if (task.status !== "awaiting_approval" || !task.plan) {
      throw new Error(
        `Task cannot be decided. Current status: ${task.status}`,
      );
    }

    console.log("\n========================================");
    console.log(`TASK ${decision.toUpperCase()}`);
    console.log("========================================");
    console.log(`Task ID: ${task.id}`);
    console.log(`Workspace: ${task.workspace}`);
    console.log("\nSaved implementation plan:\n");
    console.log(task.plan);

    const expectedAnswer = decision === "approved" ? "approve" : "reject";

    const readline = createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    let answer: string;

    try {
      answer = await readline.question(
        `\nType "${expectedAnswer}" to confirm: `,
      );
    } finally {
      readline.close();
    }

    if (answer.trim().toLowerCase() !== expectedAnswer) {
      console.log("\nDecision cancelled. No changes made.");
      return;
    }

    tasks.recordDecision(taskId, decision);

    console.log(`\nTask ${decision} successfully.`);
    console.log(`New status: ${decision}`);
    console.log("No implementation has been started.");
  });
}

async function executeTask(
  taskId: string,
  options: { provider?: string } = {},
): Promise<void> {
  await withDatabase(async (tasks, executions, workspaces) => {
    const registry = createExecutionRegistry();
    const worktrees = new WorktreeManager();
    const worktreeRoot = join(process.cwd(), "data", "worktrees");

    const coordinator = new ExecutionCoordinator(
      tasks,
      executions,
      workspaces,
      registry,
      worktrees,
      {
        worktreeRoot,
        ...(options.provider ? { implementationProvider: options.provider } : {}),
      },
    );

    console.log(`\nExecuting task ${taskId} in isolated worktree...`);

    const result = await coordinator.executeTask(taskId);
    const updatedTask = tasks.findById(taskId);
    const workspace = workspaces.findByTaskId(taskId);

    console.log("\n========================================");
    console.log(result.success ? "EXECUTION COMPLETED" : "EXECUTION FAILED");
    console.log("========================================");
    console.log(`Task ID: ${taskId}`);
    console.log(`Status: ${updatedTask?.status ?? "unknown"}`);

    if (workspace) {
      console.log(`Worktree: ${workspace.worktreePath}`);
      console.log(`Branch: ${workspace.branchName}`);
      console.log(`Base commit: ${workspace.baseCommit}`);
    }

    console.log(`Provider: ${result.provider}`);
    console.log(`Exit code: ${result.exitCode ?? "null"}`);
    console.log(`Duration: ${result.durationMs}ms`);

    if (result.output.trim()) {
      console.log("\nOutput:\n");
      console.log(result.output);
    }

    if (result.error) {
      console.error("\nError:\n");
      console.error(result.error);
    }

    if (!result.success) {
      process.exitCode = 1;
    }
  });
}

async function listTasks(options: { status?: string }): Promise<void> {
  await withDatabase((tasks) => {
    const filterStatus = options.status as TaskStatus | undefined;
    const allTasks = tasks.findAll(
      filterStatus ? { status: filterStatus } : undefined,
    );

    if (allTasks.length === 0) {
      console.log("No tasks found.");
      return;
    }

    console.log("\nTasks:\n");
    for (const task of allTasks) {
      const preview =
        task.prompt.length > 60
          ? `${task.prompt.slice(0, 57)}...`
          : task.prompt;
      console.log(
        `${task.id} | ${task.status.padEnd(17)} | ${task.updatedAt} | ${preview}`,
      );
    }
  });
}

async function reviewTask(
  taskId: string,
  options: { provider?: string } = {},
): Promise<void> {
  await withDatabase(async (tasks, executions, workspaces, reviews) => {
    const reviewProvider = options.provider ?? "codex";
    const coordinator = new ReviewCoordinator(
      tasks,
      executions,
      workspaces,
      reviews,
      createRegistry(),
      new WorktreeManager(),
      {
        reviewProvider,
        memory: createMemory(),
      },
    );

    console.log(`\nRunning ${reviewProvider} code review for task ${taskId}...`);
    const review = await coordinator.reviewTask(taskId);

    console.log("\n========================================");
    console.log(`REVIEW ROUND ${review.round}: ${review.verdict.toUpperCase()}`);
    console.log("========================================");
    console.log(`Summary: ${review.summary}`);
    console.log("\nFeedback:\n");
    console.log(review.feedback);

    if (review.verdict !== "approved") {
      process.exitCode = 1;
    }
  });
}

async function reviseTask(
  taskId: string,
  options: {
    maxRounds?: string;
    execProvider?: string;
    reviewProvider?: string;
  },
): Promise<void> {
  const maxRounds = options.maxRounds ? Number(options.maxRounds) : 3;

  if (!Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new Error("--max-rounds must be a positive integer.");
  }

  await withDatabase(async (tasks, executions, workspaces, reviews) => {
    const worktrees = new WorktreeManager();
    const worktreeRoot = join(process.cwd(), "data", "worktrees");
    const memory = createMemory();

    const execCoordinator = new ExecutionCoordinator(
      tasks,
      executions,
      workspaces,
      createExecutionRegistry(),
      worktrees,
      {
        worktreeRoot,
        ...(options.execProvider
          ? { implementationProvider: options.execProvider }
          : {}),
      },
    );

    const reviewCoordinator = new ReviewCoordinator(
      tasks,
      executions,
      workspaces,
      reviews,
      createRegistry(),
      worktrees,
      {
        ...(options.reviewProvider
          ? { reviewProvider: options.reviewProvider }
          : {}),
        memory,
      },
    );

    console.log(
      `\nStarting review & revision loop for ${taskId} (max ${maxRounds} rounds)...`,
    );

    const outcome = await reviewCoordinator.runRevisionLoop(
      taskId,
      execCoordinator,
      { maxRounds },
    );

    console.log("\n========================================");
    console.log(`REVISION LOOP FINISHED (${outcome.roundsExecuted} revisions)`);
    console.log("========================================");
    console.log(`Final verdict: ${outcome.review.verdict}`);
    console.log(`Summary: ${outcome.review.summary}`);
    console.log("\nFeedback:\n");
    console.log(outcome.review.feedback);

    if (outcome.review.verdict !== "approved") {
      process.exitCode = 1;
    }
  });
}

async function mergeTask(
  taskId: string,
  options: { force?: boolean; yes?: boolean },
): Promise<void> {
  await withDatabase(async (tasks, _executions, workspaces, reviews) => {
    const task = tasks.findById(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    if (!options.yes) {
      const readline = createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      let answer: string;
      try {
        answer = await readline.question(
          `\nMerge task ${taskId} into ${task.workspace} and remove worktree? Type "merge" to confirm: `,
        );
      } finally {
        readline.close();
      }

      if (answer.trim().toLowerCase() !== "merge") {
        console.log("\nMerge cancelled. No changes made.");
        return;
      }
    }

    const coordinator = new MergeCoordinator(
      tasks,
      workspaces,
      reviews,
      new WorktreeManager(),
      createMemory(),
    );

    const merged = await coordinator.mergeTask(taskId, {
      ...(options.force !== undefined ? { force: options.force } : {}),
    });

    console.log("\n========================================");
    console.log("MERGE & CLEANUP COMPLETED");
    console.log("========================================");
    console.log(`Task ID: ${merged.taskId}`);
    console.log(`Merged branch: ${merged.branchName}`);
    console.log(`Commit: ${merged.mergedCommit}`);
  });
}

async function retryTask(taskId: string): Promise<void> {
  await withDatabase((tasks) => {
    const nextStatus = tasks.retry(taskId);
    console.log(`\nTask ${taskId} reset to "${nextStatus}".`);
  });
}

async function resumeTask(taskId: string): Promise<void> {
  await withDatabase(async (tasks, executions, workspaces) => {
    const coordinator = new ExecutionCoordinator(
      tasks,
      executions,
      workspaces,
      createExecutionRegistry(),
      new WorktreeManager(),
      { worktreeRoot: join(process.cwd(), "data", "worktrees") },
    );

    console.log(`\nResuming task ${taskId}...`);
    const result = await coordinator.resumeTask(taskId);
    const updatedTask = tasks.findById(taskId);

    console.log(`\nTask ${taskId} status: ${updatedTask?.status ?? "unknown"}`);
    if (!result.success) {
      console.error(result.error ?? "Resume failed.");
      process.exitCode = 1;
    }
  });
}

async function startDashboard(options: { port?: string }): Promise<void> {
  const port = options.port ? Number(options.port) : 4173;

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("--port must be a valid TCP port (1-65535).");
  }

  const server = createDashboardServer({
    databasePath: join(process.cwd(), "data", "ai-dev-hub.db"),
    worktreeRoot: join(process.cwd(), "data", "worktrees"),
    createPlanningRegistry: createRegistry,
    createExecutionRegistry,
  });

  await new Promise<void>((resolveListen) => {
    server.listen(port, "127.0.0.1", () => {
      console.log(`AI Dev Hub dashboard listening on http://127.0.0.1:${port}`);
      resolveListen();
    });
  });
}

async function syncMemory(
  taskId: string | undefined,
  options: { vault?: string },
): Promise<void> {
  const memory = createMemory(options.vault);

  if (!memory.isEnabled()) {
    throw new Error(
      "Obsidian vault path is required. Set OBSIDIAN_VAULT_PATH or pass --vault <path>.",
    );
  }

  await withDatabase((tasks, _executions, workspaces, reviews) => {
    const targets = taskId
      ? [tasks.findById(taskId)].filter((t): t is NonNullable<typeof t> => Boolean(t))
      : tasks.findAll();

    if (taskId && targets.length === 0) {
      throw new Error(`Task not found: ${taskId}`);
    }

    if (targets.length === 0) {
      console.log("No tasks to sync.");
      return;
    }

    for (const task of targets) {
      const notePath = memory.syncTask(task, {
        reviews: reviews.findByTaskId(task.id),
        workspace: workspaces.findByTaskId(task.id),
      });
      console.log(`Synced ${task.id} -> ${notePath}`);
    }
  });
}

const program = new Command();

program
  .name("ai-dev-hub")
  .description("Local-first AI coding workflow orchestrator")
  .version("1.0.0");

program
  .command("providers")
  .description("Check available AI providers")
  .action(checkProviders);

program
  .command("plan")
  .description("Create a task and generate an implementation plan")
  .argument("<prompt>", "Task description")
  .requiredOption("-w, --workspace <path>", "Project workspace directory")
  .option("-p, --provider <provider>", "Planning provider (codex or claude)", "codex")
  .action((prompt: string, options: { workspace: string; provider: string }) => {
    return planTask(prompt, options.workspace, options.provider);
  });

program
  .command("task")
  .description("Inspect a task and its execution history")
  .argument("<task-id>", "Task ID")
  .action(showTask);

program
  .command("approve")
  .description("Approve a saved implementation plan")
  .argument("<task-id>", "Task ID")
  .action((taskId: string) => decideTask(taskId, "approved"));

program
  .command("reject")
  .description("Reject a saved implementation plan")
  .argument("<task-id>", "Task ID")
  .action((taskId: string) => decideTask(taskId, "rejected"));

program
  .command("execute")
  .description("Execute an approved task in an isolated Git worktree")
  .argument("<task-id>", "Task ID")
  .option("-p, --provider <provider>", "Execution provider (antigravity or claude)", "antigravity")
  .action(executeTask);

program
  .command("list")
  .description("List all tasks")
  .option("-s, --status <status>", "Filter by task status")
  .action(listTasks);

program
  .command("review")
  .description("Run automated code review on an implemented task")
  .argument("<task-id>", "Task ID")
  .option("-p, --provider <provider>", "Review provider (codex or claude)", "codex")
  .action(reviewTask);

program
  .command("revise")
  .description("Run automated review and revision loop")
  .argument("<task-id>", "Task ID")
  .option("-m, --max-rounds <count>", "Maximum revision rounds", "3")
  .option("--exec-provider <provider>", "Execution provider (antigravity or claude)", "antigravity")
  .option("--review-provider <provider>", "Review provider (codex or claude)", "codex")
  .action(reviseTask);

program
  .command("merge")
  .description("Merge a reviewed task branch into the main repository and clean up")
  .argument("<task-id>", "Task ID")
  .option("-f, --force", "Merge even without an approved review")
  .option("-y, --yes", "Skip interactive confirmation")
  .action(mergeTask);

program
  .command("retry")
  .description("Reset a failed task so it can be re-executed or re-planned")
  .argument("<task-id>", "Task ID")
  .action(retryTask);

program
  .command("resume")
  .description("Resume an interrupted or failed task")
  .argument("<task-id>", "Task ID")
  .action(resumeTask);

program
  .command("dashboard")
  .description("Start the AI Dev Hub web dashboard")
  .option("-p, --port <port>", "Port to listen on", "4173")
  .action(startDashboard);

const memoryCmd = program
  .command("memory")
  .description("Sync AI Dev Hub tasks to Obsidian memory");

memoryCmd
  .command("sync")
  .description("Export one task or all tasks to your Obsidian vault")
  .argument("[task-id]", "Optional task ID")
  .option("-v, --vault <path>", "Obsidian vault path (defaults to OBSIDIAN_VAULT_PATH)")
  .action(syncMemory);

program.parseAsync(process.argv).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);

  console.error(`\nError: ${message}`);
  process.exitCode = 1;
});
