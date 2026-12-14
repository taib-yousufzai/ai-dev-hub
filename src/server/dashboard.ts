import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Database } from "../database/database.js";
import { initializeSchema } from "../database/schema.js";
import { TaskRepository } from "../database/task-repository.js";
import { ExecutionRepository } from "../database/execution-repository.js";
import { TaskWorkspaceRepository } from "../database/task-workspace-repository.js";
import { ReviewRepository } from "../database/review-repository.js";
import { WorktreeManager } from "../git/worktree-manager.js";
import { ProviderRegistry } from "../core/provider-registry.js";
import { WorkflowOrchestrator } from "../workflows/workflow-orchestrator.js";
import { ExecutionCoordinator } from "../workflows/execution-coordinator.js";
import { ReviewCoordinator } from "../workflows/review-coordinator.js";
import { MergeCoordinator } from "../workflows/merge-coordinator.js";
import type { TaskStatus } from "../workflows/task-state.js";
import { ObsidianMemory } from "../memory/obsidian-memory.js";

export interface DashboardServerOptions {
  databasePath: string;
  worktreeRoot: string;
  createPlanningRegistry: () => ProviderRegistry;
  createExecutionRegistry: () => ProviderRegistry;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
  });
  res.end(html);
}

async function readJsonBody<T extends Record<string, unknown>>(
  req: IncomingMessage,
): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const maxBytes = 1024 * 1024;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;

    if (totalBytes > maxBytes) {
      throw new Error("Request body too large.");
    }

    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {} as T;

  return JSON.parse(raw) as T;
}

function withRepos<T>(
  databasePath: string,
  fn: (repos: {
    tasks: TaskRepository;
    executions: ExecutionRepository;
    workspaces: TaskWorkspaceRepository;
    reviews: ReviewRepository;
  }) => Promise<T> | T,
): Promise<T> {
  const database = new Database(databasePath);

  return (async () => {
    try {
      initializeSchema(database.db);
      return await fn({
        tasks: new TaskRepository(database.db),
        executions: new ExecutionRepository(database.db),
        workspaces: new TaskWorkspaceRepository(database.db),
        reviews: new ReviewRepository(database.db),
      });
    } finally {
      database.close();
    }
  })();
}

export function createDashboardServer(options: DashboardServerOptions): Server {
  return createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;

    try {
      if (method === "GET" && path === "/") {
        sendHtml(res, DASHBOARD_HTML);
        return;
      }

      if (method === "GET" && path === "/api/providers") {
        const planning = await options.createPlanningRegistry().checkAll();
        const execution = await options.createExecutionRegistry().checkAll();
        const memory = new ObsidianMemory();
        sendJson(res, 200, {
          planning,
          execution,
          obsidian: { enabled: memory.isEnabled() },
        });
        return;
      }

      if (method === "GET" && path === "/api/tasks") {
        const statusParam = url.searchParams.get("status") as TaskStatus | null;
        const items = await withRepos(options.databasePath, ({ tasks, reviews, workspaces }) => {
          const list = tasks.findAll(statusParam ? { status: statusParam } : undefined);
          return list.map((task) => ({
            ...task,
            latestReview: reviews.findLatestByTaskId(task.id),
            workspaceInfo: workspaces.findByTaskId(task.id),
          }));
        });
        sendJson(res, 200, { tasks: items });
        return;
      }

      if (method === "POST" && path === "/api/tasks") {
        const body = await readJsonBody<{
          prompt?: string;
          workspace?: string;
          provider?: string;
        }>(req);
        const prompt = body.prompt?.trim();
        const workspace = body.workspace?.trim();
        const provider = body.provider?.trim();

        if (!prompt || !workspace) {
          sendJson(res, 400, { error: "Both prompt and workspace are required." });
          return;
        }

        const absoluteWorkspace = resolve(workspace);
        if (!existsSync(absoluteWorkspace) || !statSync(absoluteWorkspace).isDirectory()) {
          sendJson(res, 400, { error: `Invalid workspace directory: ${absoluteWorkspace}` });
          return;
        }

        const task = await withRepos(options.databasePath, async ({ tasks, executions }) => {
          const orchestrator = new WorkflowOrchestrator(
            tasks,
            executions,
            options.createPlanningRegistry(),
            provider || "codex",
            new ObsidianMemory(),
          );
          return orchestrator.planTask(prompt, absoluteWorkspace);
        });

        sendJson(res, 201, { task });
        return;
      }

      const taskMatch = path.match(/^\/api\/tasks\/([^/]+)(?:\/([^/]+))?$/);
      if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]!);
        const action = taskMatch[2];

        if (method === "GET" && !action) {
          const details = await withRepos(
            options.databasePath,
            ({ tasks, executions, workspaces, reviews }) => {
              const task = tasks.findById(taskId);
              if (!task) return null;
              return {
                task,
                workspace: workspaces.findByTaskId(taskId),
                executions: executions.findByTaskId(taskId),
                reviews: reviews.findByTaskId(taskId),
              };
            },
          );

          if (!details) {
            sendJson(res, 404, { error: `Task not found: ${taskId}` });
            return;
          }

          sendJson(res, 200, details);
          return;
        }

        if (method === "GET" && action === "diff") {
          const diffPayload = await withRepos(
            options.databasePath,
            async ({ tasks, workspaces }) => {
              const task = tasks.findById(taskId);
              if (!task) return null;
              const workspace = workspaces.findByTaskId(taskId);
              if (!workspace) {
                return { available: false, reason: "No worktree created yet." };
              }
              if (workspace.cleanedAt) {
                return { available: false, reason: "Worktree has been cleaned up." };
              }
              try {
                const changes = await new WorktreeManager().inspectChanges(
                  workspace.worktreePath,
                  workspace.baseCommit,
                );
                return { available: true, ...changes };
              } catch (err) {
                return {
                  available: false,
                  reason: err instanceof Error ? err.message : String(err),
                };
              }
            },
          );

          if (!diffPayload) {
            sendJson(res, 404, { error: `Task not found: ${taskId}` });
            return;
          }

          sendJson(res, 200, diffPayload);
          return;
        }

        if (method === "POST" && (action === "approve" || action === "reject")) {
          const decision = action === "approve" ? "approved" : "rejected";
          const task = await withRepos(options.databasePath, ({ tasks }) => {
            tasks.recordDecision(taskId, decision);
            return tasks.findById(taskId);
          });
          sendJson(res, 200, { task });
          return;
        }

        if (method === "POST" && action === "execute") {
          const body = await readJsonBody<{ provider?: string }>(req);
          const result = await withRepos(
            options.databasePath,
            async ({ tasks, executions, workspaces }) => {
              const coordinator = new ExecutionCoordinator(
                tasks,
                executions,
                workspaces,
                options.createExecutionRegistry(),
                new WorktreeManager(),
                {
                  worktreeRoot: options.worktreeRoot,
                  ...(body.provider?.trim()
                    ? { implementationProvider: body.provider.trim() }
                    : {}),
                },
              );
              const execResult = await coordinator.executeTask(taskId);
              return {
                result: execResult,
                task: tasks.findById(taskId),
              };
            },
          );
          sendJson(res, 200, result);
          return;
        }

        if (method === "POST" && action === "review") {
          const body = await readJsonBody<{ provider?: string }>(req);
          const review = await withRepos(
            options.databasePath,
            async ({ tasks, executions, workspaces, reviews }) => {
              const coordinator = new ReviewCoordinator(
                tasks,
                executions,
                workspaces,
                reviews,
                options.createPlanningRegistry(),
                new WorktreeManager(),
                {
                  ...(body.provider?.trim()
                    ? { reviewProvider: body.provider.trim() }
                    : {}),
                  memory: new ObsidianMemory(),
                },
              );
              return coordinator.reviewTask(taskId);
            },
          );
          sendJson(res, 200, { review });
          return;
        }

        if (method === "POST" && action === "revise") {
          const body = await readJsonBody<{
            maxRounds?: number;
            execProvider?: string;
            reviewProvider?: string;
          }>(req);
          const outcome = await withRepos(
            options.databasePath,
            async ({ tasks, executions, workspaces, reviews }) => {
              const worktrees = new WorktreeManager();
              const execCoordinator = new ExecutionCoordinator(
                tasks,
                executions,
                workspaces,
                options.createExecutionRegistry(),
                worktrees,
                {
                  worktreeRoot: options.worktreeRoot,
                  ...(body.execProvider?.trim()
                    ? { implementationProvider: body.execProvider.trim() }
                    : {}),
                },
              );
              const reviewCoordinator = new ReviewCoordinator(
                tasks,
                executions,
                workspaces,
                reviews,
                options.createPlanningRegistry(),
                worktrees,
                {
                  ...(body.reviewProvider?.trim()
                    ? { reviewProvider: body.reviewProvider.trim() }
                    : {}),
                  memory: new ObsidianMemory(),
                },
              );
              return reviewCoordinator.runRevisionLoop(taskId, execCoordinator, {
                ...(typeof body.maxRounds === "number" ? { maxRounds: body.maxRounds } : {}),
              });
            },
          );
          sendJson(res, 200, outcome);
          return;
        }

        if (method === "POST" && action === "merge") {
          const body = await readJsonBody<{ force?: boolean }>(req);
          const merged = await withRepos(
            options.databasePath,
            async ({ tasks, workspaces, reviews }) => {
              const coordinator = new MergeCoordinator(
                tasks,
                workspaces,
                reviews,
                new WorktreeManager(),
                new ObsidianMemory(),
              );
              return coordinator.mergeTask(taskId, {
                ...(body.force !== undefined ? { force: body.force } : {}),
              });
            },
          );
          sendJson(res, 200, merged);
          return;
        }

        if (method === "POST" && action === "sync-memory") {
          const memory = new ObsidianMemory();
          if (!memory.isEnabled()) {
            sendJson(res, 400, {
              error: "OBSIDIAN_VAULT_PATH is not configured.",
            });
            return;
          }
          const notePath = await withRepos(
            options.databasePath,
            ({ tasks, workspaces, reviews }) => {
              const task = tasks.findById(taskId);
              if (!task) {
                throw new Error(`Task not found: ${taskId}`);
              }
              return memory.syncTask(task, {
                reviews: reviews.findByTaskId(taskId),
                workspace: workspaces.findByTaskId(taskId),
              });
            },
          );
          sendJson(res, 200, { notePath });
          return;
        }

        if (method === "POST" && action === "retry") {
          const task = await withRepos(options.databasePath, ({ tasks }) => {
            tasks.retry(taskId);
            return tasks.findById(taskId);
          });
          sendJson(res, 200, { task });
          return;
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${path}` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.includes("not found") ? 404 : 400;
      sendJson(res, status, { error: message });
    }
  });
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AI Dev Hub — Dashboard</title>
  <style>
    :root {
      --bg: #0b0e14;
      --surface-1: #111622;
      --surface-2: #171d2c;
      --surface-hover: #1d2538;
      --border: #242d40;
      --border-strong: #313d56;
      --text: #e6ebf5;
      --muted: #8b96ad;
      --dim: #5e6980;
      --accent: #5b8cff;
      --accent-soft: rgba(91, 140, 255, 0.14);
      --ok: #3fb950;
      --ok-soft: rgba(63, 185, 80, 0.14);
      --warn: #d29922;
      --warn-soft: rgba(210, 153, 34, 0.14);
      --err: #f85149;
      --err-soft: rgba(248, 81, 73, 0.14);
      --purple: #a371f7;
      --purple-soft: rgba(163, 113, 247, 0.14);
      --radius: 10px;
      --radius-sm: 6px;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    * { box-sizing: border-box; }

    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      font-size: 14px;
      -webkit-font-smoothing: antialiased;
    }

    ::-webkit-scrollbar { width: 8px; height: 8px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: var(--border); border-radius: 999px; }
    ::-webkit-scrollbar-thumb:hover { background: var(--border-strong); }

    .app {
      display: grid;
      grid-template-columns: 360px 1fr;
      height: 100vh;
      overflow: hidden;
    }

    aside {
      background: var(--surface-1);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .brand {
      padding: 16px 18px 14px;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .brand-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .brand-title {
      display: flex;
      align-items: center;
      gap: 9px;
      font-weight: 700;
      font-size: 15px;
      letter-spacing: -0.01em;
    }

    .brand-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: var(--accent);
      box-shadow: 0 0 10px var(--accent);
    }

    .icon-btn {
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--muted);
      border-radius: var(--radius-sm);
      padding: 5px 9px;
      font-size: 12px;
      cursor: pointer;
      transition: all 0.15s ease;
    }

    .icon-btn:hover { color: var(--text); border-color: var(--border-strong); background: var(--surface-hover); }

    .providers {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 500;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--muted);
    }

    .pill .dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--dim);
    }

    .pill.ok { color: var(--ok); border-color: rgba(63, 185, 80, 0.35); background: var(--ok-soft); }
    .pill.ok .dot { background: var(--ok); }
    .pill.bad { color: var(--err); border-color: rgba(248, 81, 73, 0.35); background: var(--err-soft); }
    .pill.bad .dot { background: var(--err); }
    .pill.obsidian { color: var(--purple); border-color: rgba(163, 113, 247, 0.35); background: var(--purple-soft); }
    .pill.obsidian .dot { background: var(--purple); }

    .header-actions { display: flex; align-items: center; gap: 6px; }
    .icon-btn.live-on { color: var(--ok); border-color: rgba(63, 185, 80, 0.45); background: var(--ok-soft); }

    .composer {
      padding: 14px 16px;
      border-bottom: 1px solid var(--border);
      display: grid;
      gap: 8px;
      background: rgba(255, 255, 255, 0.01);
    }

    .composer-row {
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 8px;
    }

    input, textarea, select {
      font: inherit;
      color: var(--text);
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 8px 10px;
      font-size: 13px;
      outline: none;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }

    input:focus, textarea:focus, select:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 2px var(--accent-soft);
    }

    textarea { resize: vertical; min-height: 58px; }

    button {
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      color: var(--text);
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      padding: 8px 13px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      transition: all 0.15s ease;
    }

    button:hover:not(:disabled) { background: var(--surface-hover); transform: translateY(-0.5px); }
    button:active:not(:disabled) { transform: translateY(0); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }

    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button.primary:hover:not(:disabled) { background: #4a7df2; }
    button.ok { background: #238636; border-color: #2ea043; color: #fff; }
    button.ok:hover:not(:disabled) { background: #2ea043; }
    button.danger { background: rgba(248, 81, 73, 0.15); border-color: rgba(248, 81, 73, 0.45); color: #ff7b72; }
    button.danger:hover:not(:disabled) { background: rgba(248, 81, 73, 0.25); }
    button.ghost { background: transparent; border-color: var(--border); color: var(--muted); padding: 4px 8px; font-size: 12px; font-weight: 500; }
    button.ghost:hover:not(:disabled) { color: var(--text); border-color: var(--border-strong); }

    .filters {
      padding: 10px 16px;
      border-bottom: 1px solid var(--border);
      display: grid;
      grid-template-columns: 1fr 130px;
      gap: 8px;
    }

    .summary-strip {
      padding: 8px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      gap: 12px;
      font-size: 11px;
      color: var(--muted);
    }

    .summary-strip strong { color: var(--text); }

    .task-list {
      overflow-y: auto;
      flex: 1;
    }

    .task-item {
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      cursor: pointer;
      transition: background 0.12s ease;
      border-left: 3px solid transparent;
    }

    .task-item:hover { background: var(--surface-2); }
    .task-item.active {
      background: var(--surface-hover);
      border-left-color: var(--accent);
    }

    .task-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 5px;
    }

    .task-meta-left {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
    }

    .repo-tag {
      font-family: inherit;
      background: var(--bg);
      border: 1px solid var(--border);
      padding: 1px 6px;
      border-radius: 4px;
      font-size: 11px;
      color: var(--muted);
      max-width: 110px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 10px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 999px;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      background: var(--surface-2);
      color: var(--muted);
      border: 1px solid var(--border);
    }

    .badge.completed, .badge.approved { color: var(--ok); background: var(--ok-soft); border-color: rgba(63, 185, 80, 0.3); }
    .badge.failed, .badge.rejected { color: var(--err); background: var(--err-soft); border-color: rgba(248, 81, 73, 0.3); }
    .badge.reviewing, .badge.awaiting_approval { color: var(--warn); background: var(--warn-soft); border-color: rgba(210, 153, 34, 0.3); }
    .badge.executing, .badge.planning { color: var(--accent); background: var(--accent-soft); border-color: rgba(91, 140, 255, 0.3); }
    .badge.executing::before, .badge.planning::before {
      content: "";
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--accent);
      animation: pulse 1.4s ease-in-out infinite;
    }

    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.4; transform: scale(0.8); }
    }

    .prompt-preview {
      font-size: 13px;
      color: var(--text);
      line-height: 1.35;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }

    main {
      overflow-y: auto;
      padding: 24px 28px 48px;
      background: radial-gradient(circle at 20% 0%, rgba(91, 140, 255, 0.05), transparent 45%), var(--bg);
    }

    .tabs {
      display: flex;
      gap: 4px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 16px;
    }

    .tab-btn {
      background: transparent;
      border: none;
      border-bottom: 2px solid transparent;
      border-radius: 0;
      padding: 9px 14px;
      font-size: 13px;
      font-weight: 600;
      color: var(--muted);
      cursor: pointer;
    }

    .tab-btn:hover { color: var(--text); background: transparent; transform: none; }
    .tab-btn.active { color: var(--accent); border-bottom-color: var(--accent); }

    .md-body {
      font-size: 13.5px;
      line-height: 1.6;
      color: var(--text);
    }

    .md-body h1, .md-body h2, .md-body h3 {
      margin: 14px 0 8px;
      color: #fff;
      font-weight: 700;
      line-height: 1.3;
    }
    .md-body h1 { font-size: 17px; }
    .md-body h2 { font-size: 15px; }
    .md-body h3 { font-size: 13.5px; color: var(--accent); }
    .md-body p { margin: 0 0 10px; }
    .md-body ul, .md-body ol { margin: 0 0 10px; padding-left: 20px; }
    .md-body li { margin-bottom: 4px; }
    .md-body code {
      font-family: var(--mono);
      font-size: 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      padding: 1px 5px;
      border-radius: 4px;
      color: #c9d4ea;
    }
    .md-body pre { margin: 8px 0 12px; }

    .diff-box {
      font-family: var(--mono);
      font-size: 12px;
      line-height: 1.5;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      overflow-x: auto;
      max-height: 540px;
      overflow-y: auto;
    }
    .diff-line { padding: 0 12px; white-space: pre; }
    .diff-add { background: rgba(63, 185, 80, 0.14); color: #7ee787; }
    .diff-del { background: rgba(248, 81, 73, 0.14); color: #ffa198; }
    .diff-hunk { background: rgba(91, 140, 255, 0.12); color: #79c0ff; }
    .diff-file { background: var(--surface-2); color: #fff; font-weight: 700; padding: 4px 12px; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); }

    .empty-state {
      max-width: 520px;
      margin: 64px auto;
      text-align: center;
      padding: 32px;
      border: 1px dashed var(--border-strong);
      border-radius: var(--radius);
      background: var(--surface-1);
      color: var(--muted);
    }

    .empty-state h2 { margin: 0 0 8px; color: var(--text); font-size: 18px; }
    .empty-state p { margin: 0; line-height: 1.5; }

    .detail-header {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 18px;
    }

    .detail-title {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .detail-title-row {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }

    .detail-id {
      font-family: var(--mono);
      font-size: 13px;
      color: var(--muted);
      background: var(--surface-1);
      border: 1px solid var(--border);
      padding: 3px 8px;
      border-radius: var(--radius-sm);
    }

    .detail-sub {
      font-size: 12px;
      color: var(--muted);
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
    }

    .stepper {
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      gap: 8px;
      margin-bottom: 18px;
    }

    .step {
      background: var(--surface-1);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 8px 10px;
      font-size: 12px;
      color: var(--dim);
      display: flex;
      align-items: center;
      gap: 7px;
    }

    .step-num {
      width: 18px;
      height: 18px;
      border-radius: 50%;
      background: var(--surface-2);
      border: 1px solid var(--border);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 10px;
      font-weight: 700;
    }

    .step.done { color: var(--ok); border-color: rgba(63, 185, 80, 0.35); background: var(--ok-soft); }
    .step.done .step-num { background: var(--ok); border-color: var(--ok); color: #08120a; }
    .step.current { color: var(--text); border-color: var(--accent); background: var(--accent-soft); }
    .step.current .step-num { background: var(--accent); border-color: var(--accent); color: #fff; }
    .step.error { color: var(--err); border-color: rgba(248, 81, 73, 0.35); background: var(--err-soft); }

    .action-bar {
      background: var(--surface-1);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 12px 14px;
      margin-bottom: 18px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }

    .card {
      background: var(--surface-1);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      margin-bottom: 16px;
      overflow: hidden;
    }

    .card-head {
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: rgba(255, 255, 255, 0.015);
    }

    .card-head h2 {
      margin: 0;
      font-size: 12px;
      font-weight: 700;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }

    .card-body {
      padding: 16px;
    }

    .kv-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 10px;
      margin-bottom: 14px;
    }

    .kv {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 8px 10px;
    }

    .kv-label {
      font-size: 11px;
      color: var(--muted);
      margin-bottom: 3px;
    }

    .kv-val {
      font-family: var(--mono);
      font-size: 12px;
      color: var(--text);
      word-break: break-all;
    }

    pre {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
      font-family: var(--mono);
      font-size: 12.5px;
      line-height: 1.55;
      color: #d6deed;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 12px 14px;
      max-height: 440px;
      overflow-y: auto;
    }

    .review-card {
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 12px 14px;
      background: var(--bg);
      margin-bottom: 10px;
    }

    .review-card:last-child { margin-bottom: 0; }

    .review-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }

    .review-summary {
      font-size: 13px;
      color: var(--text);
      margin-bottom: 8px;
      line-height: 1.4;
    }

    .exec-item {
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
      padding: 10px 12px;
      margin-bottom: 8px;
    }

    .exec-item:last-child { margin-bottom: 0; }

    .exec-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 12.5px;
    }

    .exec-meta {
      display: flex;
      align-items: center;
      gap: 8px;
    }

    details {
      margin-top: 8px;
    }

    summary {
      cursor: pointer;
      font-size: 12px;
      color: var(--muted);
      user-select: none;
    }

    summary:hover { color: var(--text); }

    .toast-wrap {
      position: fixed;
      bottom: 20px;
      right: 20px;
      display: grid;
      gap: 8px;
      z-index: 50;
      max-width: 380px;
    }

    .toast {
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      color: var(--text);
      padding: 10px 14px;
      border-radius: var(--radius-sm);
      font-size: 13px;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
    }

    .toast.ok { border-left: 3px solid var(--ok); }
    .toast.err { border-left: 3px solid var(--err); }

    @media (max-width: 900px) {
      .app { grid-template-columns: 1fr; grid-template-rows: 46vh 1fr; }
      aside { border-right: none; border-bottom: 1px solid var(--border); }
      .stepper { grid-template-columns: 1fr 1fr; }
    }
  </style>
</head>
<body>
  <div class="app">
    <aside>
      <div class="brand">
        <div class="brand-row">
          <div class="brand-title">
            <span class="brand-dot"></span>
            <span>AI Dev Hub</span>
          </div>
          <div class="header-actions">
            <button class="icon-btn" id="liveBtn" title="Toggle 5s auto-refresh">Live: Off</button>
            <button class="icon-btn" id="refreshBtn" title="Refresh tasks & providers (R)">Refresh</button>
          </div>
        </div>
        <div class="providers" id="providers">Checking providers...</div>
      </div>

      <form class="composer" id="newTaskForm">
        <input id="workspaceInput" list="workspaceOptions" placeholder="Workspace path (e.g. /home/user/repo)" required />
        <datalist id="workspaceOptions"></datalist>
        <textarea id="promptInput" rows="2" placeholder="Describe the task to plan..." required></textarea>
        <div class="composer-row">
          <select id="planProviderSelect" title="Planning provider">
            <option value="codex">Plan: codex</option>
            <option value="claude">Plan: claude</option>
          </select>
          <button type="submit" class="primary" id="createTaskBtn">Create &amp; Plan</button>
        </div>
      </form>

      <div class="filters">
        <input id="searchInput" type="search" placeholder="Search tasks... (Ctrl+K)" />
        <select id="statusFilter">
          <option value="">All statuses</option>
          <option value="awaiting_approval">awaiting_approval</option>
          <option value="approved">approved</option>
          <option value="executing">executing</option>
          <option value="reviewing">reviewing</option>
          <option value="completed">completed</option>
          <option value="failed">failed</option>
          <option value="rejected">rejected</option>
        </select>
      </div>

      <div class="summary-strip" id="summaryStrip">Loading...</div>
      <div class="task-list" id="taskList"></div>
    </aside>

    <main id="detailPane">
      <div class="empty-state">
        <h2>AI Dev Hub Workspace</h2>
        <p>Select a task from the sidebar or create a new task to generate an implementation plan, run it in an isolated Git worktree, review changes, and sync notes to Obsidian.</p>
      </div>
    </main>
  </div>

  <div class="toast-wrap" id="toastWrap"></div>

  <script>
    var selectedTaskId = null;
    var activeTab = "overview";
    var liveTimer = null;
    var cachedTasks = [];
    var providerState = { planning: {}, execution: {}, obsidian: { enabled: false } };

    function esc(str) {
      return String(str == null ? "" : str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function shortRepo(path) {
      if (!path) return "repo";
      var parts = String(path).replace(/\\/+$/, "").split("/");
      return parts[parts.length - 1] || path;
    }

    function fmtTime(iso) {
      if (!iso) return "";
      try {
        return new Date(iso).toLocaleString();
      } catch (e) {
        return iso;
      }
    }

    function toast(msg, kind) {
      var wrap = document.getElementById("toastWrap");
      var el = document.createElement("div");
      el.className = "toast " + (kind || "ok");
      el.textContent = msg;
      wrap.appendChild(el);
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 4200);
    }

    async function copyText(text, label) {
      try {
        await navigator.clipboard.writeText(text);
        toast("Copied " + label + " to clipboard", "ok");
      } catch (e) {
        toast("Failed to copy " + label, "err");
      }
    }

    async function api(url, method, body) {
      var res = await fetch(url, {
        method: method || "GET",
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || "Request failed");
      return data;
    }

    function populateProviderSelect(selectEl, map, prefix, preferred) {
      if (!selectEl) return;
      var keys = Object.keys(map || {});
      if (!keys.length) return;
      var current = selectEl.value || preferred;
      selectEl.innerHTML = keys.map(function (k) {
        var avail = map[k] ? "" : " (unavailable)";
        return '<option value="' + esc(k) + '">' + esc(prefix + k + avail) + "</option>";
      }).join("");
      if (current && keys.indexOf(current) !== -1) {
        selectEl.value = current;
      }
    }

    async function loadProviders() {
      try {
        var data = await api("/api/providers");
        providerState = data;
        var pills = [];
        for (var pk in (data.planning || {})) {
          var okP = data.planning[pk];
          pills.push('<span class="pill ' + (okP ? "ok" : "bad") + '"><span class="dot"></span>plan: ' + esc(pk) + "</span>");
        }
        for (var ek in (data.execution || {})) {
          var okE = data.execution[ek];
          pills.push('<span class="pill ' + (okE ? "ok" : "bad") + '"><span class="dot"></span>exec: ' + esc(ek) + "</span>");
        }
        var obsEnabled = data.obsidian && data.obsidian.enabled;
        pills.push('<span class="pill ' + (obsEnabled ? "obsidian" : "") + '"><span class="dot"></span>obsidian: ' + (obsEnabled ? "on" : "off") + "</span>");
        document.getElementById("providers").innerHTML = pills.join("");
        populateProviderSelect(document.getElementById("planProviderSelect"), data.planning, "Plan: ", "codex");
      } catch (e) {
        document.getElementById("providers").textContent = e.message;
      }
    }

    function renderTaskList() {
      var query = (document.getElementById("searchInput").value || "").trim().toLowerCase();
      var listEl = document.getElementById("taskList");
      var filtered = cachedTasks.filter(function (t) {
        if (!query) return true;
        return (
          t.id.toLowerCase().indexOf(query) !== -1 ||
          t.prompt.toLowerCase().indexOf(query) !== -1 ||
          t.workspace.toLowerCase().indexOf(query) !== -1
        );
      });

      var counts = { total: cachedTasks.length, pending: 0, done: 0, failed: 0 };
      var seenWorkspaces = {};
      for (var i = 0; i < cachedTasks.length; i++) {
        var st = cachedTasks[i].status;
        if (cachedTasks[i].workspace) seenWorkspaces[cachedTasks[i].workspace] = true;
        if (st === "completed") counts.done++;
        else if (st === "failed" || st === "rejected") counts.failed++;
        else counts.pending++;
      }
      var dl = document.getElementById("workspaceOptions");
      if (dl) {
        dl.innerHTML = Object.keys(seenWorkspaces).map(function (w) {
          return '<option value="' + esc(w) + '"></option>';
        }).join("");
      }
      document.getElementById("summaryStrip").innerHTML =
        "<span>Total <strong>" + counts.total + "</strong></span>" +
        "<span>Active <strong>" + counts.pending + "</strong></span>" +
        "<span>Done <strong>" + counts.done + "</strong></span>" +
        "<span>Failed <strong>" + counts.failed + "</strong></span>";

      if (!filtered.length) {
        listEl.innerHTML = '<div class="task-item" style="color:var(--muted);cursor:default">No matching tasks.</div>';
        return;
      }

      listEl.innerHTML = filtered.map(function (t) {
        var active = t.id === selectedTaskId ? "active" : "";
        return '<div class="task-item ' + active + '" onclick="selectTask(\\'' + esc(t.id) + '\\')">' +
          '<div class="task-top">' +
            '<div class="task-meta-left">' +
              "<span>" + esc(t.id.slice(0, 8)) + "</span>" +
              '<span class="repo-tag" title="' + esc(t.workspace) + '">' + esc(shortRepo(t.workspace)) + "</span>" +
            "</div>" +
            '<span class="badge ' + esc(t.status) + '">' + esc(t.status) + "</span>" +
          "</div>" +
          '<div class="prompt-preview">' + esc(t.prompt) + "</div>" +
        "</div>";
      }).join("");
    }

    async function loadTasks() {
      var filter = document.getElementById("statusFilter").value;
      var url = filter ? "/api/tasks?status=" + encodeURIComponent(filter) : "/api/tasks";
      var data = await api(url);
      cachedTasks = data.tasks || [];
      renderTaskList();
    }

    async function selectTask(id) {
      selectedTaskId = id;
      renderTaskList();
      var data = await api("/api/tasks/" + encodeURIComponent(id));
      renderDetail(data);
    }

    async function runAction(action, body, btnEl) {
      if (!selectedTaskId) return;
      var prevText = btnEl ? btnEl.textContent : "";
      var allButtons = document.querySelectorAll("#detailPane button");
      for (var i = 0; i < allButtons.length; i++) allButtons[i].disabled = true;
      if (btnEl) btnEl.textContent = "Running " + action + "...";
      try {
        var res = await api("/api/tasks/" + encodeURIComponent(selectedTaskId) + "/" + action, "POST", body);
        if (action === "sync-memory" && res.notePath) {
          toast("Synced to Obsidian: " + res.notePath, "ok");
        } else {
          toast("Action \\"" + action + "\\" completed", "ok");
        }
        await loadTasks();
        await selectTask(selectedTaskId);
      } catch (e) {
        toast("Error: " + e.message, "err");
        for (var j = 0; j < allButtons.length; j++) allButtons[j].disabled = false;
        if (btnEl) btnEl.textContent = prevText;
      }
    }

    function runWithProvider(action, selectId, body, btnEl) {
      var sel = document.getElementById(selectId);
      var payload = Object.assign({}, body || {});
      if (sel && sel.value) payload.provider = sel.value;
      return runAction(action, payload, btnEl);
    }

    function runRevise(btnEl) {
      var execSel = document.getElementById("reviseExecProvider");
      var revSel = document.getElementById("reviseReviewProvider");
      return runAction("revise", {
        maxRounds: 3,
        execProvider: execSel ? execSel.value : undefined,
        reviewProvider: revSel ? revSel.value : undefined,
      }, btnEl);
    }

    function buildStepper(status) {
      var steps = [
        { key: "plan", label: "Plan" },
        { key: "approve", label: "Approve" },
        { key: "execute", label: "Execute" },
        { key: "review", label: "Review" },
        { key: "merge", label: "Completed" },
      ];
      var activeIdx = 0;
      if (status === "planning") activeIdx = 0;
      else if (status === "awaiting_approval") activeIdx = 1;
      else if (status === "approved" || status === "executing") activeIdx = 2;
      else if (status === "reviewing") activeIdx = 3;
      else if (status === "completed") activeIdx = 5;
      else if (status === "failed" || status === "rejected") activeIdx = -1;

      return '<div class="stepper">' + steps.map(function (s, idx) {
        var cls = "step";
        if (activeIdx === -1) {
          if (idx === 0) cls += " error";
        } else if (idx < activeIdx) {
          cls += " done";
        } else if (idx === activeIdx) {
          cls += " current";
        }
        return '<div class="' + cls + '"><span class="step-num">' + (idx + 1) + "</span><span>" + s.label + "</span></div>";
      }).join("") + "</div>";
    }

    function renderMarkdown(md) {
      if (!md) return '<span style="color:var(--muted)">No plan generated.</span>';
      var text = String(md);
      var codeBlocks = [];
      var fenceRe = new RegExp("\\x60\\x60\\x60([a-zA-Z0-9_-]*)\\n([\\s\\S]*?)\\x60\\x60\\x60", "g");
      text = text.replace(fenceRe, function (_m, _lang, code) {
        var idx = codeBlocks.length;
        codeBlocks.push("<pre>" + esc(code.trimEnd()) + "</pre>");
        return "@@CODEBLOCK_" + idx + "@@";
      });
      var lines = text.split(/\r?\n/);
      var out = [];
      var inList = false;
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        var cbMatch = line.match(/^@@CODEBLOCK_(\d+)@@$/);
        if (cbMatch) {
          if (inList) { out.push("</ul>"); inList = false; }
          out.push(codeBlocks[Number(cbMatch[1])]);
          continue;
        }
        var h3 = line.match(/^###\s+(.*)$/);
        var h2 = line.match(/^##\s+(.*)$/);
        var h1 = line.match(/^#\s+(.*)$/);
        var li = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)$/);
        if (h3 || h2 || h1) {
          if (inList) { out.push("</ul>"); inList = false; }
          var tag = h1 ? "h1" : (h2 ? "h2" : "h3");
          var content = (h1 || h2 || h3)[1];
          out.push("<" + tag + ">" + formatInline(content) + "</" + tag + ">");
        } else if (li) {
          if (!inList) { out.push("<ul>"); inList = true; }
          out.push("<li>" + formatInline(li[1]) + "</li>");
        } else if (!line.trim()) {
          if (inList) { out.push("</ul>"); inList = false; }
        } else {
          if (inList) { out.push("</ul>"); inList = false; }
          out.push("<p>" + formatInline(line) + "</p>");
        }
      }
      if (inList) out.push("</ul>");
      return '<div class="md-body">' + out.join("") + "</div>";
    }

    function formatInline(str) {
      var s = esc(str);
      var inlineCodeRe = new RegExp("\\x60([^\\x60]+)\\x60", "g");
      s = s.replace(inlineCodeRe, "<code>$1</code>");
      s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
      return s;
    }

    function renderDiffHtml(diffText) {
      if (!diffText || !diffText.trim()) {
        return '<div style="padding:16px;color:var(--muted)">No tracked file diff.</div>';
      }
      var lines = diffText.split(/\r?\n/);
      return '<div class="diff-box">' + lines.map(function (line) {
        var cls = "diff-line";
        if (line.indexOf("diff --git ") === 0) cls = "diff-file";
        else if (line.indexOf("+++") === 0 || line.indexOf("---") === 0) cls += " diff-hunk";
        else if (line.indexOf("@@") === 0) cls += " diff-hunk";
        else if (line.indexOf("+") === 0) cls += " diff-add";
        else if (line.indexOf("-") === 0) cls += " diff-del";
        return '<div class="' + cls + '">' + esc(line || " ") + "</div>";
      }).join("") + "</div>";
    }

    async function loadTaskDiff(taskId) {
      var container = document.getElementById("diffContainer");
      if (!container) return;
      container.innerHTML = '<div style="color:var(--muted)">Loading worktree diff...</div>';
      try {
        var d = await api("/api/tasks/" + encodeURIComponent(taskId) + "/diff");
        if (!d.available) {
          container.innerHTML = '<div style="color:var(--muted)">' + esc(d.reason || "Diff unavailable.") + "</div>";
          return;
        }
        if (!d.hasChanges) {
          container.innerHTML = '<div style="color:var(--muted)">Worktree is clean — no changes from base commit.</div>';
          return;
        }
        var parts = [];
        if (d.statusOutput) {
          parts.push('<div style="margin-bottom:12px"><div class="kv-label">Changed Files</div><pre>' + esc(d.statusOutput) + "</pre></div>");
        }
        if (d.diffOutput) {
          parts.push('<div style="margin-bottom:12px"><div class="kv-label">Git Diff</div>' + renderDiffHtml(d.diffOutput) + "</div>");
        }
        if (d.untrackedFiles && d.untrackedFiles.length) {
          parts.push('<div><div class="kv-label">New Untracked Files (' + d.untrackedFiles.length + ")</div>" +
            d.untrackedFiles.map(function (f) {
              return '<details open style="margin-top:8px"><summary>' + esc(f.path) + '</summary><pre style="margin-top:6px">' + esc(f.content) + "</pre></details>";
            }).join("") + "</div>");
        }
        container.innerHTML = parts.join("");
      } catch (err) {
        container.innerHTML = '<div style="color:var(--err)">Failed to load diff: ' + esc(err.message) + "</div>";
      }
    }

    function switchTab(tabName) {
      activeTab = tabName;
      var btns = document.querySelectorAll(".tab-btn");
      for (var i = 0; i < btns.length; i++) {
        btns[i].classList.toggle("active", btns[i].getAttribute("data-tab") === tabName);
      }
      var panels = document.querySelectorAll(".tab-panel");
      for (var j = 0; j < panels.length; j++) {
        panels[j].style.display = panels[j].getAttribute("data-panel") === tabName ? "block" : "none";
      }
      if (tabName === "diff" && selectedTaskId) {
        loadTaskDiff(selectedTaskId);
      }
    }

    function renderDetail(data) {
      var task = data.task;
      var workspace = data.workspace;
      var executions = data.executions || [];
      var reviews = data.reviews || [];

      var actionControls = [];
      if (task.status === "awaiting_approval") {
        actionControls.push('<button class="ok" onclick="runAction(\\'approve\\', null, this)">Approve Plan</button>');
        actionControls.push('<button class="danger" onclick="runAction(\\'reject\\', null, this)">Reject Plan</button>');
      }
      if (task.status === "approved") {
        actionControls.push('<select id="execProviderSelect"></select>');
        actionControls.push('<button class="primary" onclick="runWithProvider(\\'execute\\', \\'execProviderSelect\\', null, this)">Execute in Worktree</button>');
      }
      if (task.status === "reviewing") {
        actionControls.push('<select id="reviewProviderSelect"></select>');
        actionControls.push('<button class="primary" onclick="runWithProvider(\\'review\\', \\'reviewProviderSelect\\', null, this)">Run Review</button>');
        actionControls.push('<select id="reviseExecProvider" title="Revision executor"></select>');
        actionControls.push('<select id="reviseReviewProvider" title="Revision reviewer"></select>');
        actionControls.push('<button onclick="runRevise(this)">Run Revision Loop</button>');
        actionControls.push('<button class="ok" onclick="runAction(\\'merge\\', null, this)">Merge &amp; Cleanup</button>');
      }
      if (task.status === "failed") {
        actionControls.push('<button class="primary" onclick="runAction(\\'retry\\', null, this)">Retry Task</button>');
      }

      var rightActions = [];
      if (providerState.obsidian && providerState.obsidian.enabled) {
        rightActions.push('<button class="ghost" onclick="runAction(\\'sync-memory\\', null, this)">Sync to Obsidian</button>');
      }

      var reviewsHtml = reviews.length
        ? reviews.map(function (r) {
            return '<div class="review-card">' +
              '<div class="review-head">' +
                '<strong>Round ' + r.round + " · " + esc(r.provider) + "</strong>" +
                '<span class="badge ' + (r.verdict === "approved" ? "approved" : "rejected") + '">' + esc(r.verdict) + "</span>" +
              "</div>" +
              '<div class="review-summary">' + esc(r.summary) + "</div>" +
              (r.feedback ? "<pre>" + esc(r.feedback) + "</pre>" : "") +
            "</div>";
          }).join("")
        : '<div style="color:var(--muted);font-size:13px">No reviews recorded yet.</div>';

      var execHtml = executions.length
        ? executions.map(function (e) {
            return '<div class="exec-item">' +
              '<div class="exec-row">' +
                '<div class="exec-meta">' +
                  '<span class="badge ' + (e.success ? "completed" : "failed") + '">' + (e.success ? "success" : "failed") + "</span>" +
                  "<strong>" + esc(e.stage) + "</strong>" +
                  '<span style="color:var(--muted)">' + esc(e.provider) + "</span>" +
                "</div>" +
                '<span style="color:var(--muted);font-family:var(--mono)">' + (e.durationMs || 0) + "ms · exit " + (e.exitCode == null ? "null" : e.exitCode) + "</span>" +
              "</div>" +
              (e.error ? '<pre style="color:var(--err);margin-top:8px">' + esc(e.error) + "</pre>" : "") +
              (e.output ? "<details><summary>View output</summary><pre style=\\"margin-top:8px\\">" + esc(e.output) + "</pre></details>" : "") +
            "</div>";
          }).join("")
        : '<div style="color:var(--muted);font-size:13px">No executions recorded yet.</div>';

      var pane = document.getElementById("detailPane");
      pane.innerHTML =
        '<div class="detail-header">' +
          '<div class="detail-title">' +
            '<div class="detail-title-row">' +
              '<span class="detail-id">' + esc(task.id) + "</span>" +
              '<span class="badge ' + esc(task.status) + '">' + esc(task.status) + "</span>" +
            "</div>" +
            '<div class="detail-sub">' +
              "<span>Created: " + esc(fmtTime(task.createdAt)) + "</span>" +
              "<span>Updated: " + esc(fmtTime(task.updatedAt)) + "</span>" +
            "</div>" +
          "</div>" +
        "</div>" +
        buildStepper(task.status) +
        '<div class="action-bar">' +
          '<div class="actions">' + (actionControls.length ? actionControls.join("") : '<span style="color:var(--muted);font-size:13px">No pending actions for status "' + esc(task.status) + '".</span>') + "</div>" +
          '<div class="actions">' + rightActions.join("") + "</div>" +
        "</div>" +
        '<div class="tabs">' +
          '<button class="tab-btn" data-tab="overview" onclick="switchTab(\\'overview\\')">Overview &amp; Plan</button>' +
          '<button class="tab-btn" data-tab="diff" onclick="switchTab(\\'diff\\')">Worktree Diff</button>' +
          '<button class="tab-btn" data-tab="reviews" onclick="switchTab(\\'reviews\\')">Reviews (' + reviews.length + ")</button>" +
          '<button class="tab-btn" data-tab="history" onclick="switchTab(\\'history\\')">History (' + executions.length + ")</button>" +
        "</div>" +
        '<div class="tab-panel" data-panel="overview">' +
          '<div class="card">' +
            '<div class="card-head"><h2>Task Overview</h2></div>' +
            '<div class="card-body">' +
              '<div class="kv-grid">' +
                '<div class="kv"><div class="kv-label">Workspace</div><div class="kv-val">' + esc(task.workspace) + "</div></div>" +
                (workspace ? '<div class="kv"><div class="kv-label">Worktree Branch</div><div class="kv-val">' + esc(workspace.branchName) + (workspace.cleanedAt ? " (cleaned)" : "") + "</div></div>" : "") +
                (workspace ? '<div class="kv"><div class="kv-label">Worktree Path</div><div class="kv-val">' + esc(workspace.worktreePath) + "</div></div>" : "") +
              "</div>" +
              "<pre>" + esc(task.prompt) + "</pre>" +
            "</div>" +
          "</div>" +
          '<div class="card">' +
            '<div class="card-head"><h2>Implementation Plan</h2><button class="ghost" id="copyPlanBtn">Copy Plan</button></div>' +
            '<div class="card-body">' + renderMarkdown(task.plan) + "</div>" +
          "</div>" +
        "</div>" +
        '<div class="tab-panel" data-panel="diff" style="display:none">' +
          '<div class="card">' +
            '<div class="card-head"><h2>Worktree Changes</h2><button class="ghost" onclick="loadTaskDiff(\\'' + esc(task.id) + '\\')">Reload Diff</button></div>' +
            '<div class="card-body" id="diffContainer"><div style="color:var(--muted)">Select Diff tab to load changes...</div></div>' +
          "</div>" +
        "</div>" +
        '<div class="tab-panel" data-panel="reviews" style="display:none">' +
          '<div class="card">' +
            '<div class="card-head"><h2>Code Reviews (' + reviews.length + ")</h2></div>" +
            '<div class="card-body">' + reviewsHtml + "</div>" +
          "</div>" +
        "</div>" +
        '<div class="tab-panel" data-panel="history" style="display:none">' +
          '<div class="card">' +
            '<div class="card-head"><h2>Execution History (' + executions.length + ")</h2></div>" +
            '<div class="card-body">' + execHtml + "</div>" +
          "</div>" +
        "</div>";

      switchTab(activeTab);

      populateProviderSelect(document.getElementById("execProviderSelect"), providerState.execution, "Exec: ", "antigravity");
      populateProviderSelect(document.getElementById("reviewProviderSelect"), providerState.planning, "Review: ", "codex");
      populateProviderSelect(document.getElementById("reviseExecProvider"), providerState.execution, "Exec: ", "antigravity");
      populateProviderSelect(document.getElementById("reviseReviewProvider"), providerState.planning, "Review: ", "codex");

      var copyPlanBtn = document.getElementById("copyPlanBtn");
      if (copyPlanBtn) {
        copyPlanBtn.addEventListener("click", function () {
          copyText(task.plan || "", "plan");
        });
      }
    }

    document.getElementById("newTaskForm").addEventListener("submit", async function (e) {
      e.preventDefault();
      var workspace = document.getElementById("workspaceInput").value.trim();
      var prompt = document.getElementById("promptInput").value.trim();
      var provider = document.getElementById("planProviderSelect").value;
      var btn = document.getElementById("createTaskBtn");
      btn.disabled = true;
      btn.textContent = "Planning...";
      try {
        var data = await api("/api/tasks", "POST", { workspace: workspace, prompt: prompt, provider: provider });
        document.getElementById("promptInput").value = "";
        toast("Plan generated with " + provider, "ok");
        await loadTasks();
        await selectTask(data.task.id);
      } catch (err) {
        toast("Planning failed: " + err.message, "err");
      } finally {
        btn.disabled = false;
        btn.textContent = "Create & Plan";
      }
    });

    document.getElementById("statusFilter").addEventListener("change", loadTasks);
    document.getElementById("searchInput").addEventListener("input", renderTaskList);
    document.getElementById("refreshBtn").addEventListener("click", function () {
      loadProviders();
      loadTasks();
      if (selectedTaskId) selectTask(selectedTaskId);
    });

    document.getElementById("liveBtn").addEventListener("click", function () {
      var btn = document.getElementById("liveBtn");
      if (liveTimer) {
        clearInterval(liveTimer);
        liveTimer = null;
        btn.textContent = "Live: Off";
        btn.classList.remove("live-on");
      } else {
        liveTimer = setInterval(function () {
          loadTasks();
          if (selectedTaskId && activeTab !== "diff") {
            api("/api/tasks/" + encodeURIComponent(selectedTaskId)).then(renderDetail).catch(function () {});
          }
        }, 5000);
        btn.textContent = "Live: 5s";
        btn.classList.add("live-on");
      }
    });

    document.addEventListener("keydown", function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        document.getElementById("searchInput").focus();
      } else if (e.key === "Escape" && document.activeElement === document.getElementById("searchInput")) {
        document.getElementById("searchInput").value = "";
        renderTaskList();
        document.getElementById("searchInput").blur();
      }
    });

    loadProviders();
    loadTasks();
  </script>
</body>
</html>`;

