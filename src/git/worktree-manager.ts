
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  realpath,
  mkdir,
  access,
} from "node:fs/promises";
import { resolve, dirname } from "node:path";

const execFileAsync = promisify(execFile);

export interface WorktreeInfo {
  taskId: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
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
