import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import type { Task } from "../workflows/task.js";
import type { ReviewRecord } from "../database/review-repository.js";
import type { TaskWorkspace } from "../database/task-workspace-repository.js";

const DEFAULT_SUBFOLDER = "ai-dev-hub";
const MAX_PROJECT_MEMORY_CHARS = 12_000;

export interface ObsidianSyncDetails {
  reviews?: ReviewRecord[];
  workspace?: TaskWorkspace | null;
  mergedCommit?: string;
}

export interface ObsidianMemoryOptions {
  vaultPath?: string | undefined;
  subfolder?: string | undefined;
}

function sanitizeSlug(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return cleaned || fallback;
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

export class ObsidianMemory {
  private readonly vaultPath: string | undefined;
  private readonly subfolder: string;

  constructor(options: ObsidianMemoryOptions = {}) {
    const rawVault = options.vaultPath ?? process.env.OBSIDIAN_VAULT_PATH;
    this.vaultPath = rawVault?.trim() ? resolve(rawVault.trim()) : undefined;
    this.subfolder = sanitizeSlug(
      options.subfolder ?? process.env.OBSIDIAN_SUBFOLDER ?? DEFAULT_SUBFOLDER,
      DEFAULT_SUBFOLDER,
    );
  }

  isEnabled(): boolean {
    return this.vaultPath !== undefined;
  }

  getRootDir(): string | null {
    if (!this.vaultPath) {
      return null;
    }

    return join(this.vaultPath, this.subfolder);
  }

  getProjectNotePath(workspacePath: string): string | null {
    const root = this.getRootDir();
    if (!root) {
      return null;
    }

    const projectName = basename(resolve(workspacePath)) || "project";
    const slug = sanitizeSlug(projectName, "project");
    return join(root, "projects", `${slug}.md`);
  }

  getTaskNotePath(taskId: string): string | null {
    const root = this.getRootDir();
    if (!root) {
      return null;
    }

    const slug = sanitizeSlug(taskId, "task");
    return join(root, "tasks", `${slug}.md`);
  }

  readProjectMemory(workspacePath: string): string | null {
    const notePath = this.getProjectNotePath(workspacePath);
    if (!notePath || !existsSync(notePath)) {
      return null;
    }

    const content = readFileSync(notePath, "utf8").trim();
    if (!content) {
      return null;
    }

    if (content.length <= MAX_PROJECT_MEMORY_CHARS) {
      return content;
    }

    return `${content.slice(0, MAX_PROJECT_MEMORY_CHARS)}\n\n... [truncated]`;
  }

  appendProjectLearning(workspacePath: string, entry: string): string | null {
    const notePath = this.getProjectNotePath(workspacePath);
    if (!notePath) {
      return null;
    }

    const trimmedEntry = entry.trim();
    if (!trimmedEntry) {
      return notePath;
    }

    const projectName = basename(resolve(workspacePath)) || "project";
    mkdirSync(join(notePath, ".."), { recursive: true });

    let existing = existsSync(notePath) ? readFileSync(notePath, "utf8") : "";
    if (!existing.trim()) {
      existing = [
        "---",
        `project: ${yamlQuote(projectName)}`,
        `workspace: ${yamlQuote(resolve(workspacePath))}`,
        "tags: [ai-dev-hub, project-memory]",
        "---",
        "",
        `# ${projectName} Memory`,
        "",
        "## Learnings & Pitfalls",
        "",
      ].join("\n");
    }

    const date = new Date().toISOString().slice(0, 10);
    const separator = existing.endsWith("\n") ? "" : "\n";
    const updated = `${existing}${separator}- **${date}**: ${trimmedEntry}\n`;

    writeFileSync(notePath, updated, "utf8");
    return notePath;
  }

  syncTask(task: Task, details: ObsidianSyncDetails = {}): string | null {
    const notePath = this.getTaskNotePath(task.id);
    if (!notePath) {
      return null;
    }

    mkdirSync(join(notePath, ".."), { recursive: true });

    const projectName = basename(resolve(task.workspace)) || "project";
    const projectSlug = sanitizeSlug(projectName, "project");
    const reviews = details.reviews ?? [];

    const lines: string[] = [
      "---",
      `task_id: ${yamlQuote(task.id)}`,
      `status: ${yamlQuote(task.status)}`,
      `project: ${yamlQuote(projectName)}`,
      `workspace: ${yamlQuote(task.workspace)}`,
      `created_at: ${yamlQuote(task.createdAt)}`,
      `updated_at: ${yamlQuote(task.updatedAt)}`,
      ...(details.mergedCommit
        ? [`merged_commit: ${yamlQuote(details.mergedCommit)}`]
        : []),
      "tags: [ai-dev-hub, task]",
      "---",
      "",
      `# Task ${task.id}`,
      "",
      `- **Project**: [[${this.subfolder}/projects/${projectSlug}|${projectName}]]`,
      `- **Status**: \`${task.status}\``,
      `- **Workspace**: \`${task.workspace}\``,
    ];

    if (task.approval) {
      lines.push(
        `- **Approval**: ${task.approval.decision} (${task.approval.decidedAt})`,
      );
    }

    if (details.workspace) {
      lines.push(
        `- **Branch**: \`${details.workspace.branchName}\``,
        `- **Base Commit**: \`${details.workspace.baseCommit}\``,
      );
    }

    if (details.mergedCommit) {
      lines.push(`- **Merged Commit**: \`${details.mergedCommit}\``);
    }

    lines.push("", "## Prompt", "", task.prompt.trim());

    if (task.plan) {
      lines.push("", "## Implementation Plan", "", task.plan.trim());
    }

    if (reviews.length > 0) {
      lines.push("", "## Reviews");
      for (const review of reviews) {
        lines.push(
          "",
          `### Round ${review.round} (${review.provider}) — \`${review.verdict}\``,
          "",
          `**Summary:** ${review.summary}`,
        );
        if (review.feedback.trim()) {
          lines.push("", review.feedback.trim());
        }
      }
    }

    lines.push("");
    writeFileSync(notePath, lines.join("\n"), "utf8");
    return notePath;
  }
}
