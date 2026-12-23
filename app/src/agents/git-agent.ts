/**
 * GitAgent currently records authenticated GitHub workflow failures only.
 * Remediation stays disabled until repository access, action policy, and rollback
 * behavior have a separately reviewed implementation.
 */

import { Agent } from '../core/agent-runtime';
import { Event } from '../core/events';
import { incidentStore } from '../core/incident';

export class GitAgent extends Agent {
  constructor() {
    super('git-agent');
  }

  canHandle(event: Event): boolean {
    return event.type === 'github.workflow.failed';
  }

  async handle(event: Event): Promise<void> {
    if (event.type !== 'github.workflow.failed') return;

    const { repository, workflowName, commit, branch, runId, conclusion } = event.data;
    if (![repository, workflowName, commit, branch, runId, conclusion].every(value => typeof value === 'string' && value.length > 0)) {
      throw new Error('Workflow failure event is missing required string fields');
    }

    await incidentStore.createIncident({
      title: `Workflow failed: ${workflowName} (${repository})`,
      description: `GitHub Actions run ${runId} concluded with ${conclusion}. Automated remediation is disabled.`,
      severity: event.severity === 'critical' ? 'critical' : 'high',
      status: 'open',
      triggerEvent: event.type,
      triggerEventId: event.id,
      correlationId: event.correlationId || event.id,
      assignedAgent: this.name,
      tags: ['github', 'workflow-failure'],
      context: { repository, workflowName, commit, branch, runId, conclusion },
    });
  }
}
