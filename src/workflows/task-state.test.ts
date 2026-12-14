import { describe, expect, it } from "vitest";
import {
  canTransition,
  transitionTask,
} from "./task-state.js";

describe("Task state machine", () => {
  it("allows the normal workflow", () => {
    const states = [
      "submitted",
      "planning",
      "awaiting_approval",
      "approved",
      "executing",
      "reviewing",
      "completed",
    ] as const;

    for (let i = 0; i < states.length - 1; i++) {
      expect(
        canTransition(states[i]!, states[i + 1]!),
      ).toBe(true);
    }
  });

  it("allows rejection before execution", () => {
    expect(
      canTransition("awaiting_approval", "rejected"),
    ).toBe(true);
  });

  it("does not allow execution without approval", () => {
    expect(canTransition("planning", "executing")).toBe(false);
    expect(
      canTransition("awaiting_approval", "executing"),
    ).toBe(false);
  });

  it("does not allow execution after rejection", () => {
    expect(canTransition("rejected", "executing")).toBe(false);
  });

  it("allows failures during execution stages", () => {
    expect(canTransition("planning", "failed")).toBe(true);
    expect(canTransition("executing", "failed")).toBe(true);
    expect(canTransition("reviewing", "failed")).toBe(true);
  });

  it("rejects invalid transitions", () => {
    expect(() => {
      transitionTask("submitted", "completed");
    }).toThrow("Invalid task transition: submitted -> completed");
  });

  it("returns the new state after a valid transition", () => {
    expect(
      transitionTask("submitted", "planning"),
    ).toBe("planning");
  });

  it("does not allow changes to terminal states", () => {
    expect(canTransition("completed", "planning")).toBe(false);
    expect(canTransition("failed", "planning")).toBe(false);
    expect(canTransition("rejected", "planning")).toBe(false);
  });
});
