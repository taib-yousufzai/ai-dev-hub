import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeProvider } from "./claude.provider.js";

const spawnMock = vi.fn();

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

interface MockStream extends EventEmitter {
  setEncoding: ReturnType<typeof vi.fn>;
}

interface MockWritable extends EventEmitter {
  write: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
}

function createMockChild() {
  const stdin = new EventEmitter() as MockWritable;
  stdin.write = vi.fn();
  stdin.end = vi.fn();

  const stdout = new EventEmitter() as MockStream;
  stdout.setEncoding = vi.fn();

  const stderr = new EventEmitter() as MockStream;
  stderr.setEncoding = vi.fn();

  const child = new EventEmitter() as EventEmitter & {
    stdin: MockWritable;
    stdout: MockStream;
    stderr: MockStream;
    kill: ReturnType<typeof vi.fn>;
  };

  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = vi.fn();

  return child;
}

describe("ClaudeProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses plan permission mode without dangerously-skip-permissions in plan mode", async () => {
    const child = createMockChild();
    spawnMock.mockReturnValue(child);

    const provider = new ClaudeProvider("claude", "plan", "claude-sonnet-4-6");
    const promise = provider.execute("Create plan", {
      workspace: "/tmp/repo",
      taskId: "task-1",
    });

    child.stdout.emit("data", "1. Step one\n");
    child.emit("close", 0);

    const result = await promise;

    expect(spawnMock).toHaveBeenCalledWith(
      "claude",
      [
        "-p",
        "--output-format",
        "text",
        "--permission-mode",
        "plan",
        "--model",
        "claude-sonnet-4-6",
      ],
      expect.objectContaining({ cwd: "/tmp/repo" }),
    );
    expect(child.stdin.write).toHaveBeenCalledWith("Create plan");
    expect(child.stdin.end).toHaveBeenCalled();
    expect(result.success).toBe(true);
    expect(result.output).toBe("1. Step one");
  });

  it("passes acceptEdits and --dangerously-skip-permissions in accept-edits mode", async () => {
    const child = createMockChild();
    spawnMock.mockReturnValue(child);

    const provider = new ClaudeProvider("claude", "accept-edits");
    const promise = provider.execute("Implement feature", {
      workspace: "/tmp/worktree",
      taskId: "task-2",
    });

    child.stdout.emit("data", "Implemented.");
    child.emit("close", 0);

    const result = await promise;

    expect(spawnMock).toHaveBeenCalledWith(
      "claude",
      [
        "-p",
        "--output-format",
        "text",
        "--permission-mode",
        "acceptEdits",
        "--dangerously-skip-permissions",
      ],
      expect.objectContaining({ cwd: "/tmp/worktree" }),
    );
    expect(result.success).toBe(true);
    expect(result.output).toBe("Implemented.");
  });

  it("returns failure when claude exits non-zero", async () => {
    const child = createMockChild();
    spawnMock.mockReturnValue(child);

    const provider = new ClaudeProvider("claude", "plan");
    const promise = provider.execute("Plan", {
      workspace: "/tmp/repo",
      taskId: "task-3",
    });

    child.stderr.emit("data", "auth required");
    child.emit("close", 1);

    const result = await promise;

    expect(result.success).toBe(false);
    expect(result.error).toBe("auth required");
  });

  it("checks availability via --version", async () => {
    const child = createMockChild();
    spawnMock.mockReturnValue(child);

    const provider = new ClaudeProvider("claude");
    const promise = provider.checkAvailability();

    child.emit("close", 0);

    await expect(promise).resolves.toBe(true);
    expect(spawnMock).toHaveBeenCalledWith(
      "claude",
      ["--version"],
      { stdio: "ignore" },
    );
  });
});

