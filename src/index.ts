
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

import { WorkflowOrchestrator } from "./workflows/workflow-orchestrator.js";

function createRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();

  registry.register(new CodexProvider());
  registry.register(new AntigravityProvider());

  return registry;
}

async function withDatabase<T>(
  operation: (
    tasks: TaskRepository,
    executions: ExecutionRepository,
  ) => Promise<T> | T,
): Promise<T> {
  const database = new Database(
    join(process.cwd(), "data", "ai-dev-hub.db"),
  );

  try {
    initializeSchema(database.db);

    const tasks = new TaskRepository(database.db);
    const executions = new ExecutionRepository(database.db);

    return await operation(tasks, executions);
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
): Promise<void> {
  const absoluteWorkspace = resolve(workspace);

  if (!existsSync(absoluteWorkspace)) {
    throw new Error(`Workspace does not exist: ${absoluteWorkspace}`);
  }

  if (!statSync(absoluteWorkspace).isDirectory()) {
    throw new Error(`Workspace is not a directory: ${absoluteWorkspace}`);
  }

  const registry = createRegistry();

  if (!(await registry.get("codex").checkAvailability())) {
    throw new Error("Codex CLI is unavailable.");
  }

  const database = new Database(
    join(process.cwd(), "data", "ai-dev-hub.db"),
  );

  try {
    initializeSchema(database.db);

    const tasks = new TaskRepository(database.db);
    const executions = new ExecutionRepository(database.db);

    const orchestrator = new WorkflowOrchestrator(
      tasks,
      executions,
      registry,
    );

    console.log("\nCreating task...");
    console.log(`Workspace: ${absoluteWorkspace}`);
    console.log("\nGenerating plan with Codex...\n");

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
  await withDatabase((tasks, executions) => {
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
  .action((prompt: string, options: { workspace: string }) => {
    return planTask(prompt, options.workspace);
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

program.parseAsync(process.argv).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);

  console.error(`\nError: ${message}`);
  process.exitCode = 1;
});
