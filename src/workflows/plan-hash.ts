import { createHash } from "node:crypto";

export function calculatePlanHash(plan: string): string {
  return createHash("sha256")
    .update(plan, "utf8")
    .digest("hex");
}
