
export interface CodexEvent {
  type?: string;
  item?: {
    type?: string;
    text?: string;
  };
}

export interface ParsedCodexOutput {
  messages: string[];
  rawOutput: string;
  malformedLines: string[];
}

export function parseCodexOutput(rawOutput: string): ParsedCodexOutput {
  const messages: string[] = [];
  const malformedLines: string[] = [];

  for (const line of rawOutput.split(/\r?\n/)) {
    const trimmed = line.trim();

    if (!trimmed) continue;

    try {
      const event = JSON.parse(trimmed) as CodexEvent;

      if (
        event.type === "item.completed" &&
        event.item?.type === "agent_message" &&
        typeof event.item.text === "string"
      ) {
        messages.push(event.item.text);
      }
    } catch {
      malformedLines.push(trimmed);
    }
  }

  return {
    messages,
    rawOutput,
    malformedLines,
  };
}
