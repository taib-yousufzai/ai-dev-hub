
import type { AgentProvider } from "../providers/types.js";

export class ProviderRegistry {
    private readonly providers = new Map<string, AgentProvider>();

    register(provider: AgentProvider): void {
        if (this.providers.has(provider.name)) {
            throw new Error(`Provider "${provider.name}" is already registered.`);
        }

        this.providers.set(provider.name, provider);
    }

    get(name: string): AgentProvider {
        const provider = this.providers.get(name);

        if (!provider) {
            throw new Error(`Provider "${name}" is not registered.`);
        }

        return provider;
    }

    list(): string[] {
        return [...this.providers.keys()];
    }

    async checkAll(): Promise<Record<string, boolean>> {
        const results: Record<string, boolean> = {};

        for (const [name, provider] of this.providers) {
            results[name] = await provider.checkAvailability();
        }

        return results;
    }
}
