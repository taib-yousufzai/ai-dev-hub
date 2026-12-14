
import { CodexProvider } from "../providers/codex/codex.provider.js";

async function main() {
  const workspace = process.cwd();
  const codex = new CodexProvider();

  console.log("Checking Codex...");

  if (!(await codex.checkAvailability())) {
    throw new Error("Codex is unavailable.");
  }

  console.log("Sending planning task...\n");

  const result = await codex.execute(
    [
      "Act as a senior software architect.",
      "Inspect the existing project before proposing a plan.",
      "You may use read-only shell commands to inspect files and directories.",
      "You may read package.json, TypeScript configuration, source files and Git status.",
      "Do not create, modify, delete or overwrite files.",
      "Do not install packages.",
      "Do not run commands that modify the workspace.",
      "Return a concise, project-specific implementation plan in Markdown.",
    ].join("\n"),
    {
      workspace,
      taskId: "codex-planning-smoke-test",
      timeoutMs: 180_000,
    },
  );

  console.log("Success:", result.success);
  console.log("Exit code:", result.exitCode);
  console.log("Duration:", `${result.durationMs}ms`);
  console.log("\nCodex output:\n");
  console.log("\nRaw JSONL retained:", Boolean(result.rawOutput));
  console.log(result.output);

  if (result.error) {
    console.error("\nCodex error:", result.error);
  }

  if (!result.success) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("Codex smoke test failed:", error);
  process.exitCode = 1;
});
