
import { spawn } from "node:child_process";
import { parseCodexOutput } from "./codex-output.js";
import type {
    AgentContext,
    AgentProvider,
    AgentResult,
} from "../types.js";

export class CodexProvider implements AgentProvider {
    readonly name = "codex";

    private executable = "codex";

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
                "exec",
                "--json",
                "--sandbox",
                "read-only",
                "--config",
                'approval_policy="never"',
                "-C",
                context.workspace,
                "-",
            ];

            const child = spawn(this.executable, args, {
                cwd: context.workspace,
                stdio: ["pipe", "pipe", "pipe"],
            });

            let rawOutput = "";
            let stderr = "";
            let outputBytes = 0;
            let timedOut = false;
            let outputLimitExceeded = false;
            let settled = false;
            let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

            const maxOutputBytes = 5 * 1024 * 1024;
            const maxStderrBytes = 1024 * 1024;

            const timeout = setTimeout(() => {
                timedOut = true;
                child.kill("SIGTERM");

                forceKillTimer = setTimeout(() => {
                    child.kill("SIGKILL");
                }, 5000);
            }, context.timeoutMs ?? 300_000);

            const finish = (exitCode: number | null) => {
                if (settled) return;
                settled = true;

                clearTimeout(timeout);

                if (forceKillTimer) {
                    clearTimeout(forceKillTimer);
                }

                const parsed = parseCodexOutput(rawOutput);
                const output = parsed.messages.join("\n\n");

                const errorMessage = timedOut
                    ? "Codex execution timed out."
                    : outputLimitExceeded
                        ? "Codex output exceeded the 5 MB limit."
                        : exitCode !== 0
                            ? stderr || `Codex exited with code ${exitCode}.`
                            : !output
                                ? "Codex completed without returning an agent message."
                                : undefined;

                resolve({
                    provider: this.name,
                    success: exitCode === 0 && !timedOut &&
                        !outputLimitExceeded && output.length > 0,
                    output,
                    rawOutput,
                    ...(errorMessage ? { error: errorMessage } : {}),
                    exitCode,
                    durationMs: Date.now() - start,
                });
            };

            child.stdout.setEncoding("utf8");
            child.stderr.setEncoding("utf8");

            child.stdout.on("data", (chunk: string) => {
                const chunkBytes = Buffer.byteLength(chunk, "utf8");

                if (outputBytes + chunkBytes > maxOutputBytes) {
                    outputLimitExceeded = true;
                    child.kill("SIGTERM");
                    return;
                }

                outputBytes += chunkBytes;
                rawOutput += chunk;
            });

            child.stderr.on("data", (chunk: string) => {
                if (Buffer.byteLength(stderr, "utf8") < maxStderrBytes) {
                    stderr += chunk;
                }
            });

            child.once("error", (err) => {
                stderr = err.message;
                finish(null);
            });

            child.once("close", (code) => {
                finish(code);
            });

            child.stdin.once("error", (err) => {
                stderr = err.message;
            });

            child.stdin.end(prompt);
        });
    }
}
