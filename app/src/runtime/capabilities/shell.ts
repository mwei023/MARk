import { executeLocal, routeLocally } from '../router';
import { Capability } from './registry';

/** Host capability exposing only MARK's fixed, locally routed read operations. */
export class LocalHostCapability implements Capability {
  id = 'host.local';
  name = 'Local host diagnostics';
  provides = ['time', 'date', 'files', 'system', 'memory'];

  canHandle(input: string): boolean { return routeLocally(input) !== null; }
  async execute(input: string): Promise<string> {
    const intent = routeLocally(input);
    if (!intent) throw new Error('Unsupported local operation');
    return executeLocal(intent);
  }
}
