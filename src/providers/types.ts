export interface AgentContext {
  workspace: string;
  taskId: string;
  timeoutMs?: number;
}

export interface AgentResult {
  provider: string;
  success: boolean;
  output: string;
  rawOutput?: string;
  error?: string;
  exitCode: number | null;
  durationMs: number;
}

export interface AgentProvider {
  readonly name: string;
  checkAvailability(): Promise<boolean>;
  execute(prompt: string, context: AgentContext): Promise<AgentResult>;
}
