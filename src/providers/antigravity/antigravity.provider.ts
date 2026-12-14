
import { spawn } from "node:child_process";
import type {
    AgentContext,
    AgentProvider,
    AgentResult,
} from "../types.js";

type AntigravityMode = "plan" | "accept-edits";

export class AntigravityProvider implements AgentProvider {
    readonly name = "antigravity";

    private readonly executable: string;
    private readonly mode: AntigravityMode;
    private readonly model: string;

    constructor(
        executable = process.env.AGY_BIN ?? "agy",
        mode: AntigravityMode = "plan",
        model = process.env.AGY_MODEL ?? "gemini-4-hydrogen-low",
    ) {
        this.executable = executable;
        this.mode = mode;
        this.model = model;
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
                "--model",
                this.model,
                "--prompt",
                prompt,
                "--output-format",
                "text",
                "--mode",
                this.mode,
                ...(this.mode === "accept-edits"
                    ? ["--dangerously-skip-permissions"]
                    : []),
                "--project",
                context.workspace,
            ];

            const child = spawn(this.executable, args, {
                cwd: context.workspace,
                stdio: ["ignore", "pipe", "pipe"],
            });

            let output = "";
            let error = "";
            let timedOut = false;
            let settled = false;

            let timeout: ReturnType<typeof setTimeout>;
            let forceKill: ReturnType<typeof setTimeout> | undefined;

            const finish = (exitCode: number | null) => {
                if (settled) return;
                settled = true;

                clearTimeout(timeout);
                if (forceKill) clearTimeout(forceKill);

                const hasOutput = output.trim().length > 0;
                const success = exitCode === 0 && !timedOut && hasOutput;
                const errorMessage = timedOut
                    ? "Antigravity execution timed out."
                    : error
                        ? error
                        : !hasOutput && exitCode === 0
                            ? "Antigravity produced no output."
                            : undefined;

                resolve({
                    provider: this.name,
                    success,
                    output,
                    ...(errorMessage ? { error: errorMessage } : {}),
                    exitCode,
                    durationMs: Date.now() - start,
                });
            };

            timeout = setTimeout(() => {
                timedOut = true;
                child.kill("SIGTERM");

                forceKill = setTimeout(() => {
                    child.kill("SIGKILL");
                }, 5000);
            }, context.timeoutMs ?? 600_000);

            child.stdout.setEncoding("utf8");
            child.stderr.setEncoding("utf8");

            child.stdout.on("data", (chunk: string) => {
                output += chunk;
            });

            child.stderr.on("data", (chunk: string) => {
                error += chunk;
            });

            child.once("error", (err) => {
                error = err.message;
                finish(null);
            });

            child.once("close", (code) => {
                finish(code);
            });
        });
    }
}
