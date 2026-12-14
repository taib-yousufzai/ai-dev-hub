import { describe, expect, it, vi } from "vitest";
import { ProviderRegistry } from "./provider-registry.js";
import type {
  AgentContext,
  AgentProvider,
  AgentResult,
} from "../providers/types.js";

function createProvider(name: string): AgentProvider {
  return {
    name,

    checkAvailability: vi.fn().mockResolvedValue(true),

    async execute(
      _prompt: string,
      _context: AgentContext,
    ): Promise<AgentResult> {
      return {
        provider: name,
        success: true,
        output: "Test output",
        exitCode: 0,
        durationMs: 10,
      };
    },
  };
}

describe("ProviderRegistry", () => {
  it("registers and retrieves providers", () => {
    const registry = new ProviderRegistry();
    const provider = createProvider("codex");

    registry.register(provider);

    expect(registry.get("codex")).toBe(provider);
  });

  it("rejects duplicate providers", () => {
    const registry = new ProviderRegistry();

    registry.register(createProvider("codex"));

    expect(() => {
      registry.register(createProvider("codex"));
    }).toThrow('Provider "codex" is already registered.');
  });

  it("throws when retrieving an unknown provider", () => {
    const registry = new ProviderRegistry();

    expect(() => registry.get("unknown")).toThrow(
      'Provider "unknown" is not registered.',
    );
  });

  it("lists registered providers", () => {
    const registry = new ProviderRegistry();

    registry.register(createProvider("codex"));
    registry.register(createProvider("antigravity"));

    expect(registry.list()).toEqual(["codex", "antigravity"]);
  });

  it("checks provider availability", async () => {
    const registry = new ProviderRegistry();

    registry.register(createProvider("codex"));
    registry.register(createProvider("antigravity"));

    const results = await registry.checkAll();

    expect(results).toEqual({
      codex: true,
      antigravity: true,
    });
  });
});
