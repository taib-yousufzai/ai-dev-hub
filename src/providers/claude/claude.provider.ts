import { spawn } from "node:child_process";
import type {
  AgentContext,
  AgentProvider,
  AgentResult,
} from "../types.js";

export type ClaudeMode = "plan" | "accept-edits";

const MAX_OUTPUT_BYTES = 5 * 1024 * 1024;
const MAX_STDERR_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 600_000;

export class ClaudeProvider implements AgentProvider {
  readonly name = "claude";

  private readonly executable: string;
  private readonly mode: ClaudeMode;
  private readonly model: string | undefined;

  constructor(
    executable = process.env.CLAUDE_BIN ?? "claude",
    mode: ClaudeMode = "plan",
    model = process.env.CLAUDE_MODEL,
  ) {
    this.executable = executable;
    this.mode = mode;
    this.model = model?.trim() ? model.trim() : undefined;
  }

  async checkAvailability(): Promise<boolean> {
    return new Promise((resolve) => {
      const child = spawn(this.executable, ["--version"], {
        stdio: "ignore",
      });

      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
    });
  }

  async execute(
    prompt: string,
    context: AgentContext,
  ): Promise<AgentResult> {
    const start = Date.now();

    return new Promise((resolve) => {
      const args = [
        "-p",
        "--output-format",
        "text",
        "--permission-mode",
        this.mode === "plan" ? "plan" : "acceptEdits",
        ...(this.mode === "accept-edits"
          ? ["--dangerously-skip-permissions"]
          : []),
        ...(this.model ? ["--model", this.model] : []),
      ];

      const child = spawn(this.executable, args, {
        cwd: context.workspace,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let output = "";
      let stderr = "";
      let outputBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      let outputLimitExceeded = false;
      let settled = false;
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

      const timeout = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");

        forceKillTimer = setTimeout(() => {
          child.kill("SIGKILL");
        }, 5000);
      }, context.timeoutMs ?? DEFAULT_TIMEOUT_MS);

      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;

        clearTimeout(timeout);
        if (forceKillTimer) {
          clearTimeout(forceKillTimer);
        }

        const hasOutput = output.trim().length > 0;
        const success =
          exitCode === 0 &&
          !timedOut &&
          !outputLimitExceeded &&
          hasOutput;

        const errorMessage = timedOut
          ? "Claude execution timed out."
          : outputLimitExceeded
            ? "Claude output exceeded the 5 MB limit."
            : exitCode !== 0
              ? stderr.trim() || `Claude exited with code ${exitCode}.`
              : !hasOutput
                ? stderr.trim() || "Claude produced no output."
                : undefined;

        resolve({
          provider: this.name,
          success,
          output: output.trim(),
          ...(errorMessage ? { error: errorMessage } : {}),
          exitCode,
          durationMs: Date.now() - start,
        });
      };

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");

      child.stdout.on("data", (chunk: string) => {
        const chunkBytes = Buffer.byteLength(chunk, "utf8");

        if (outputBytes + chunkBytes > MAX_OUTPUT_BYTES) {
          outputLimitExceeded = true;
          child.kill("SIGTERM");
          return;
        }

        outputBytes += chunkBytes;
        output += chunk;
      });

      child.stderr.on("data", (chunk: string) => {
        const chunkBytes = Buffer.byteLength(chunk, "utf8");

        if (stderrBytes + chunkBytes <= MAX_STDERR_BYTES) {
          stderrBytes += chunkBytes;
          stderr += chunk;
        }
      });

      child.once("error", (err) => {
        if (settled) return;
        settled = true;

        clearTimeout(timeout);
        if (forceKillTimer) {
          clearTimeout(forceKillTimer);
        }

        resolve({
          provider: this.name,
          success: false,
          output: "",
          error: err.message,
          exitCode: null,
          durationMs: Date.now() - start,
        });
      });

      child.once("close", finish);

      child.stdin.on("error", () => {
        // Ignore broken pipe if child exits early.
      });
      child.stdin.write(prompt);
      child.stdin.end();
    });
  }
}

