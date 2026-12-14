import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AntigravityProvider } from "./antigravity.provider.js";

const spawnMock = vi.fn();

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

interface MockStream extends EventEmitter {
  setEncoding: ReturnType<typeof vi.fn>;
}

function createMockChild() {
  const stdout = new EventEmitter() as MockStream;
  stdout.setEncoding = vi.fn();

  const stderr = new EventEmitter() as MockStream;
  stderr.setEncoding = vi.fn();

  const child = new EventEmitter() as EventEmitter & {
    stdout: MockStream;
    stderr: MockStream;
    kill: ReturnType<typeof vi.fn>;
  };

  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = vi.fn();

  return child;
}

describe("AntigravityProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("passes --dangerously-skip-permissions in accept-edits mode", async () => {
    const child = createMockChild();
    spawnMock.mockReturnValue(child);

    const provider = new AntigravityProvider("agy", "accept-edits");
    const promise = provider.execute("Implement feature", {
      workspace: "/tmp/worktree",
      taskId: "task-1",
    });

    child.stdout.emit("data", "Done.");
    child.emit("close", 0);

    const result = await promise;

    expect(spawnMock).toHaveBeenCalledWith(
      "agy",
      [
        "--model",
        "gemini-4-hydrogen-low",
        "--prompt",
        "Implement feature",
        "--output-format",
        "text",
        "--mode",
        "accept-edits",
        "--dangerously-skip-permissions",
        "--project",
        "/tmp/worktree",
      ],
      expect.objectContaining({ cwd: "/tmp/worktree" }),
    );
    expect(result.success).toBe(true);
    expect(result.output).toBe("Done.");
  });

  it("does not pass --dangerously-skip-permissions in plan mode", async () => {
    const child = createMockChild();
    spawnMock.mockReturnValue(child);

    const provider = new AntigravityProvider("agy", "plan");
    const promise = provider.execute("Create plan", {
      workspace: "/tmp/repo",
      taskId: "task-2",
    });

    child.stdout.emit("data", "1. Step one");
    child.emit("close", 0);

    const result = await promise;

    expect(spawnMock).toHaveBeenCalledWith(
      "agy",
      [
        "--model",
        "gemini-4-hydrogen-low",
        "--prompt",
        "Create plan",
        "--output-format",
        "text",
        "--mode",
        "plan",
        "--project",
        "/tmp/repo",
      ],
      expect.objectContaining({ cwd: "/tmp/repo" }),
    );
    expect(result.success).toBe(true);
  });

  it("marks execution failed when exit code is 0 but output is empty and stderr has an error", async () => {
    const child = createMockChild();
    spawnMock.mockReturnValue(child);

    const provider = new AntigravityProvider("agy", "accept-edits");
    const promise = provider.execute("Implement feature", {
      workspace: "/tmp/worktree",
      taskId: "task-3",
    });

    child.stderr.emit("data", "jetski: no output produced — permission denied");
    child.emit("close", 0);

    const result = await promise;

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.error).toContain("jetski: no output produced");
  });

  it("marks execution failed with a default error when exit code is 0 and both stdout and stderr are empty", async () => {
    const child = createMockChild();
    spawnMock.mockReturnValue(child);

    const provider = new AntigravityProvider("agy", "accept-edits");
    const promise = provider.execute("Implement feature", {
      workspace: "/tmp/worktree",
      taskId: "task-4",
    });

    child.emit("close", 0);

    const result = await promise;

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.error).toBe("Antigravity produced no output.");
  });
});

