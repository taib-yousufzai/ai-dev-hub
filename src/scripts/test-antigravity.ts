
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { AntigravityProvider } from "../providers/antigravity/antigravity.provider.js";

async function main() {
  const workspace = "/tmp/ai-dev-hub-agy-test";

  if (!existsSync(workspace)) {
    throw new Error(`Test workspace does not exist: ${workspace}`);
  }

  // Verify that this is an isolated Git repository.
  execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: workspace,
    stdio: "ignore",
  });

  const antigravity = new AntigravityProvider("agy", "accept-edits");

  console.log("Checking Antigravity...");
  if (!(await antigravity.checkAvailability())) {
    throw new Error("Antigravity is unavailable.");
  }

  console.log("Sending test task...\n");

  const result = await antigravity.execute(
    [
      "Create exactly one file named AGY_SMOKE_TEST.md in this workspace.",
      "The file must contain a heading: # AI Dev Hub Smoke Test",
      "Add one sentence explaining that Antigravity execution was successful.",
      "Do not modify or delete any other files.",
      "Do not run commands or access files outside this workspace.",
    ].join("\n"),
    {
      workspace,
      taskId: "agy-smoke-test",
      timeoutMs: 180_000,
    },
  );

  console.log("Execution result:");
  console.log("Success:", result.success);
  console.log("Exit code:", result.exitCode);
  console.log("Duration:", `${result.durationMs}ms`);

  if (result.error) {
    console.error("Error:", result.error);
  }

  console.log("\nAgent output:\n", result.output);

  const testFile = `${workspace}/AGY_SMOKE_TEST.md`;

  if (existsSync(testFile)) {
    console.log("\nCreated file contents:\n");
    console.log(readFileSync(testFile, "utf8"));
  } else {
    console.error("\nExpected test file was not created.");
  }

  if (!result.success || !existsSync(testFile)) {
    process.exitCode = 1;
    return;
  }

  console.log("\nAntigravity execution test passed.");
}

main().catch((error) => {
  console.error("Smoke test failed:", error);
  process.exitCode = 1;
});
