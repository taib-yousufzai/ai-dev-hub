
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { WorktreeManager } from "./worktree-manager.js";

const execFileAsync = promisify(execFile);

describe("WorktreeManager", () => {
  let root: string;
  let repository: string;
  let manager: WorktreeManager;

  async function git(cwd: string, args: string[]) {
    return execFileAsync("git", args, { cwd });
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-dev-hub-test-"));
    repository = join(root, "repository");
    await mkdir(repository);

    await git(repository, ["init", "-b", "master"]);
    await git(repository, ["config", "user.name", "Test User"]);
    await git(repository, ["config", "user.email", "test@example.com"]);

    await writeFile(join(repository, "README.md"), "# Test repository\n");
    await git(repository, ["add", "README.md"]);
    await git(repository, ["commit", "-m", "Initial commit"]);

    manager = new WorktreeManager();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("creates an isolated worktree from the current commit", async () => {
    const destination = join(root, "worktrees", "task-1");

    const result = await manager.create(
      repository,
      destination,
      "task-1",
    );

    expect(result.taskId).toBe("task-1");
    expect(result.branchName).toBe("task/task-1");
    expect(result.worktreePath).toBe(destination);
    expect(result.baseCommit).toBeTruthy();

    await manager.verify(
      destination,
      result.baseCommit,
      result.branchName,
    );
  });

  it("rejects a dirty main repository", async () => {
    await writeFile(join(repository, "untracked.txt"), "dirty");

    await expect(
      manager.create(
        repository,
        join(root, "worktrees", "task-2"),
        "task-2",
      ),
    ).rejects.toThrow("uncommitted changes");
  });

  it("rejects an existing destination", async () => {
    const destination = join(root, "worktrees", "task-3");
    await mkdir(destination, { recursive: true });

    await expect(
      manager.create(repository, destination, "task-3"),
    ).rejects.toThrow("destination already exists");
  });

  it("rejects a worktree with an unexpected branch", async () => {
    const destination = join(root, "worktrees", "task-4");

    const result = await manager.create(
      repository,
      destination,
      "task-4",
    );

    await expect(
      manager.verify(
        destination,
        result.baseCommit,
        "wrong-branch",
      ),
    ).rejects.toThrow("branch does not match");
  });

  it("removes a registered worktree", async () => {
    const destination = join(root, "worktrees", "task-5");

    await manager.create(repository, destination, "task-5");
    await manager.remove(destination);

    const result = await git(repository, ["worktree", "list", "--porcelain"]);

    expect(result.stdout).not.toContain(destination);
  });
});
