export interface Capability {
  id: string;
  name: string;
  provides: string[];
  canHandle(input: string): boolean;
  execute(input: string): Promise<string>;
}

/** Ordered, injectable capability registry used by the command runtime. */
export class CapabilityRegistry {
  private readonly capabilities = new Map<string, Capability>();

  register(capability: Capability): void { this.capabilities.set(capability.id, capability); }
  list(): Capability[] { return [...this.capabilities.values()]; }
  find(input: string): Capability | undefined { return this.list().find(capability => capability.canHandle(input)); }
  async execute(input: string): Promise<string | undefined> {
    const capability = this.find(input);
    return capability ? capability.execute(input) : undefined;
  }
}

export const capabilityRegistry = new CapabilityRegistry();
