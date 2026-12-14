import { describe, expect, it } from "vitest";
import { parseCodexOutput } from "./codex-output.js";

describe("parseCodexOutput", () => {
  it("extracts completed agent messages", () => {
    const raw = [
      JSON.stringify({
        type: "item.completed",
        item: {
          type: "agent_message",
          text: "Implementation plan",
        },
      }),
      JSON.stringify({ type: "turn.completed" }),
    ].join("\n");

    const result = parseCodexOutput(raw);

    expect(result.messages).toEqual(["Implementation plan"]);
    expect(result.rawOutput).toBe(raw);
    expect(result.malformedLines).toEqual([]);
  });

  it("ignores non-agent events", () => {
    const raw = [
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "item.completed",
        item: {
          type: "command_execution",
          command: "ls",
        },
      }),
    ].join("\n");

    const result = parseCodexOutput(raw);

    expect(result.messages).toEqual([]);
  });

  it("extracts multiple agent messages", () => {
    const raw = [
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "First message" },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "Second message" },
      }),
    ].join("\n");

    const result = parseCodexOutput(raw);

    expect(result.messages).toEqual([
      "First message",
      "Second message",
    ]);
  });

  it("records malformed JSON lines", () => {
    const raw = [
      "not valid JSON",
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "Valid message" },
      }),
    ].join("\n");

    const result = parseCodexOutput(raw);

    expect(result.messages).toEqual(["Valid message"]);
    expect(result.malformedLines).toEqual(["not valid JSON"]);
  });

  it("handles empty output", () => {
    const result = parseCodexOutput("");

    expect(result.messages).toEqual([]);
    expect(result.malformedLines).toEqual([]);
  });
});
