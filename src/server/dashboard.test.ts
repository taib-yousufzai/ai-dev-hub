import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { Database } from "../database/database.js";
import { initializeSchema } from "../database/schema.js";
import { TaskRepository } from "../database/task-repository.js";
import { createTask } from "../workflows/task.js";
import { ProviderRegistry } from "../core/provider-registry.js";
import { createDashboardServer } from "./dashboard.js";

describe("Dashboard server", () => {
  let tempDir: string;
  let dbPath: string;
  let server: ReturnType<typeof createDashboardServer>;
  let baseUrl: string;
  let taskId: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "ai-dev-hub-dash-"));
    dbPath = join(tempDir, "test.db");

    const database = new Database(dbPath);
    initializeSchema(database.db);
    const tasks = new TaskRepository(database.db);
    const task = createTask("Test dashboard task", "/tmp/repo");
    taskId = task.id;
    tasks.create(task);
    tasks.startPlanning(taskId);
    tasks.submitPlan(taskId, "1. Add test.");
    database.close();

    const makeRegistry = () => {
      const reg = new ProviderRegistry();
      reg.register({
        name: "mock",
        checkAvailability: async () => true,
        execute: async () => ({
          provider: "mock",
          success: true,
          output: "ok",
          exitCode: 0,
          durationMs: 1,
        }),
      });
      return reg;
    };

    server = createDashboardServer({
      databasePath: dbPath,
      worktreeRoot: join(tempDir, "worktrees"),
      createPlanningRegistry: makeRegistry,
      createExecutionRegistry: makeRegistry,
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });

    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("serves dashboard HTML, provider info, and task API endpoints", async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("AI Dev Hub");
    expect(html).toContain("planProviderSelect");

    const providersRes = await fetch(`${baseUrl}/api/providers`);
    expect(providersRes.status).toBe(200);
    const providersData = (await providersRes.json()) as {
      planning: Record<string, boolean>;
      execution: Record<string, boolean>;
      obsidian: { enabled: boolean };
    };
    expect(providersData.planning.mock).toBe(true);
    expect(typeof providersData.obsidian.enabled).toBe("boolean");

    const listRes = await fetch(`${baseUrl}/api/tasks`);
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as { tasks: Array<{ id: string }> };
    expect(listData.tasks).toHaveLength(1);
    expect(listData.tasks[0]?.id).toBe(taskId);

    const approveRes = await fetch(`${baseUrl}/api/tasks/${taskId}/approve`, {
      method: "POST",
    });
    expect(approveRes.status).toBe(200);
    const approveData = (await approveRes.json()) as { task: { status: string } };
    expect(approveData.task.status).toBe("approved");

    const diffRes = await fetch(`${baseUrl}/api/tasks/${taskId}/diff`);
    expect(diffRes.status).toBe(200);
    const diffData = (await diffRes.json()) as { available: boolean; reason?: string };
    expect(diffData.available).toBe(false);
    expect(diffData.reason).toContain("No worktree");
  });
});

