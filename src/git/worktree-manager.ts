
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  realpath,
  mkdir,
  access,
  readFile,
} from "node:fs/promises";
import { resolve, dirname, join } from "node:path";

const execFileAsync = promisify(execFile);

export interface WorktreeInfo {
  taskId: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
}

export interface WorktreeChanges {
  statusOutput: string;
  diffOutput: string;
  untrackedFiles: Array<{ path: string; content: string }>;
  hasChanges: boolean;
}

export class WorktreeManager {
  async create(
    repositoryPath: string,
    worktreePath: string,
    taskId: string,
  ): Promise<WorktreeInfo> {
    const repository = await realpath(repositoryPath);
    const destination = resolve(worktreePath);

    if (repository === destination) {
      throw new Error("Worktree cannot be the main repository.");
    }

    await this.assertGitRepository(repository);
    await this.assertClean(repository);
    await this.assertDestinationAvailable(destination);

    const baseCommit = await this.getCurrentCommit(repository);
    const branchName = `task/${taskId}`;

    await mkdir(dirname(destination), { recursive: true });

    await this.git(repository, [
      "worktree",
      "add",
      "-b",
      branchName,
      destination,
      baseCommit,
    ]);

    const actualCommit = await this.getCurrentCommit(destination);

    if (actualCommit !== baseCommit) {
      throw new Error("Worktree base commit verification failed.");
    }

    return {
      taskId,
      worktreePath: destination,
      branchName,
      baseCommit,
    };
  }

  async verify(
    worktreePath: string,
    expectedCommit: string,
    expectedBranch: string,
  ): Promise<void> {
    const path = await realpath(worktreePath);

    await this.assertGitRepository(path);

    const actualCommit = await this.getCurrentCommit(path);
    const actualBranch = await this.getCurrentBranch(path);

    if (actualCommit !== expectedCommit) {
      throw new Error("Worktree commit does not match expected commit.");
    }

    if (actualBranch !== expectedBranch) {
      throw new Error("Worktree branch does not match expected branch.");
    }
  }

  async remove(worktreePath: string): Promise<void> {
    const path = resolve(worktreePath);

    await access(path);

    const repository = await this.getMainRepository(path);

    await this.git(repository, [
      "worktree",
      "remove",
      path,
    ]);
  }

  async inspectChanges(
    worktreePath: string,
    baseCommit: string,
  ): Promise<WorktreeChanges> {
    const path = await realpath(worktreePath);
    await this.assertGitRepository(path);

    const statusOutput = (await this.git(path, ["status", "--porcelain"])).trimEnd();
    const diffOutput = (await this.git(path, ["diff", baseCommit])).trimEnd();

    const untrackedRaw = await this.git(path, [
      "ls-files",
      "--others",
      "--exclude-standard",
    ]);

    const untrackedPaths = untrackedRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    const untrackedFiles: Array<{ path: string; content: string }> = [];
    const maxTotalBytes = 150 * 1024;
    let totalBytes = 0;

    for (const relPath of untrackedPaths) {
      if (totalBytes >= maxTotalBytes) break;

      const fullPath = join(path, relPath);

      try {
        const content = await readFile(fullPath, "utf8");
        const remaining = maxTotalBytes - totalBytes;
        const truncated =
          Buffer.byteLength(content, "utf8") > remaining
            ? `${content.slice(0, remaining)}\n...[truncated]`
            : content;

        totalBytes += Buffer.byteLength(truncated, "utf8");
        untrackedFiles.push({ path: relPath, content: truncated });
      } catch {
        untrackedFiles.push({
          path: relPath,
          content: "[unreadable or binary file]",
        });
      }
    }

    const hasChanges =
      statusOutput.length > 0 ||
      diffOutput.length > 0 ||
      untrackedFiles.length > 0;

    return {
      statusOutput,
      diffOutput,
      untrackedFiles,
      hasChanges,
    };
  }

  async mergeAndCleanup(
    repositoryPath: string,
    worktreePath: string,
    branchName: string,
    commitMessage: string,
  ): Promise<{ mergedCommit: string }> {
    const repository = await realpath(repositoryPath);
    const worktree = await realpath(worktreePath);

    await this.assertGitRepository(repository);
    await this.assertGitRepository(worktree);
    await this.assertClean(repository);

    const worktreeStatus = (
      await this.git(worktree, ["status", "--porcelain"])
    ).trim();

    if (worktreeStatus.length > 0) {
      await this.git(worktree, ["add", "-A"]);
      await this.git(worktree, ["commit", "-m", commitMessage]);
    }

    try {
      await this.git(repository, [
        "merge",
        "--no-ff",
        branchName,
        "-m",
        `Merge ${branchName}`,
      ]);
    } catch (error) {
      try {
        await this.git(repository, ["merge", "--abort"]);
      } catch {
        // Ignore abort errors if merge did not start.
      }

      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to merge branch ${branchName}: ${message}`);
    }

    const mergedCommit = await this.getCurrentCommit(repository);

    await this.remove(worktree);
    await this.git(repository, ["branch", "-d", branchName]);

    return { mergedCommit };
  }

  private async assertGitRepository(path: string): Promise<void> {
    const result = await this.git(path, [
      "rev-parse",
      "--show-toplevel",
    ]);

    const root = await realpath(result.trim());

    if (root !== path) {
      throw new Error("Path is not the expected Git repository root.");
    }
  }

  private async assertClean(path: string): Promise<void> {
    const result = await this.git(path, [
      "status",
      "--porcelain",
    ]);

    if (result.trim()) {
      throw new Error("Main repository has uncommitted changes.");
    }
  }

  private async assertDestinationAvailable(
    path: string,
  ): Promise<void> {
    try {
      await access(path);
      throw new Error("Worktree destination already exists.");
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "Worktree destination already exists."
      ) {
        throw error;
      }
    }
  }

  private async getCurrentCommit(path: string): Promise<string> {
    return (
      await this.git(path, ["rev-parse", "HEAD"])
    ).trim();
  }

  private async getCurrentBranch(path: string): Promise<string> {
    return (
      await this.git(path, ["branch", "--show-current"])
    ).trim();
  }

  private async getMainRepository(path: string): Promise<string> {
    const result = await this.git(path, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);

    const gitDirectory = resolve(path, result.trim());

    return dirname(gitDirectory);
  }

  private async git(
    cwd: string,
    args: string[],
  ): Promise<string> {
    const { stdout } = await execFileAsync(
      "git",
      args,
      {
        cwd,
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      },
    );

    return stdout;
  }
}
