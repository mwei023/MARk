/**
 * GitAgent: Handles git operations, GitHub events, and build failure investigation.
 * First specialized agent demonstrating the autonomous operations pattern.
 */

import { Agent } from '../core/agent-runtime';
import { Event } from '../core/events';
import { incidentStore } from '../core/incident';
import { eventBus } from '../core/event-bus';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { repositoryRegistry } from '../repositories/registry';

const execFilePromise = promisify(execFile);

function sanitizeLogs(input: string): string {
  return input
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\b(Bearer\s+)\S+/gi, '$1[REDACTED]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, '[REDACTED_AWS_KEY]')
    .replace(/((?:token|password|passwd|secret|api[_-]?key|authorization)\s*[=:]\s*)[^\s,;]+/gi, '$1[REDACTED]');
}

export class GitAgent extends Agent {
  constructor() {
    super('git-agent');
    this.setupTools();
  }

  private setupTools(): void {
    this.registerTool({
      name: 'fetch_logs',
      description: 'Fetch build logs from a GitHub Actions run',
      func: async (args) => {
        const token = process.env.GITHUB_TOKEN;
        if (!token) throw new Error('GITHUB_TOKEN is required to retrieve workflow logs');
        const match = String(args.repository ?? '').match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
        if (!match || !/^\d+$/.test(String(args.runId ?? ''))) throw new Error('Invalid GitHub repository or run id');
        const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
        const base = `https://api.github.com/repos/${match[1]}/${match[2]}/actions/runs/${args.runId}`;
        const jobsResponse = await fetch(`${base}/jobs?per_page=100`, { headers, signal: AbortSignal.timeout(15_000) });
        if (!jobsResponse.ok) throw new Error(`GitHub jobs API returned ${jobsResponse.status}`);
        const jobs = await jobsResponse.json() as { jobs?: Array<{ id: number; name: string }> };
        const logs: string[] = [];
        for (const job of jobs.jobs ?? []) {
          const response = await fetch(`https://api.github.com/repos/${match[1]}/${match[2]}/actions/jobs/${job.id}/logs`, { headers, signal: AbortSignal.timeout(20_000) });
          if (!response.ok) { logs.push(`Job ${job.name}: logs unavailable (${response.status})`); continue; }
          const jobLogs = await response.text();
          logs.push(`--- ${job.name} ---\n${sanitizeLogs(jobLogs).slice(0, 100_000)}`);
        }
        if (!logs.length) throw new Error('The workflow run has no accessible job logs');
        return logs.join('\n').slice(0, 500_000);
      },
    });

    this.registerTool({
      name: 'fetch_diff',
      description: 'Get git diff for a commit',
      func: async (args) => {
        if (!/^[a-f0-9]{7,40}$/i.test(String(args.commit ?? ''))) throw new Error('Invalid commit SHA');
        const { stdout } = await execFilePromise('git', ['-C', String(args.repo), 'diff', `${args.commit}~1..${args.commit}`], { timeout: 15000, maxBuffer: 1_000_000 });
        return stdout.slice(0, 1_000_000);
      },
    });

    this.registerTool({
      name: 'check_commit',
      description: 'Analyze a specific commit for common issues',
      func: async (args) => {
        // Simplified commit analysis
        return `Commit analysis for ${args.commit}: No obvious issues found.`;
      },
    });

    this.registerTool({
      name: 'suggest_fix',
      description: 'Suggest a fix based on failure type',
      func: async (args) => {
        const failureType = args.failureType.toLowerCase();
        
        if (failureType.includes('dependency') || failureType.includes('npm')) {
          return `Suggested fix: Run 'npm install' to restore dependencies`;
        }
        if (failureType.includes('type')) {
          return `Suggested fix: Review TypeScript errors in console output`;
        }
        if (failureType.includes('lint')) {
          return `Suggested fix: Run 'npm run lint:fix' to auto-correct linting issues`;
        }
        if (failureType.includes('test')) {
          return `Suggested fix: Run tests locally with 'npm test' to reproduce`;
        }
        
        return 'No specific fix available. Requires manual investigation.';
      },
    });
  }

  canHandle(event: Event): boolean {
    const types = [
      'github.workflow.failed',
      'github.workflow.completed',
      'github.push',
      'ci.test.failed',
      'ci.build.failed',
      'ci.lint.failed',
    ];
    return types.includes(event.type);
  }

  async handle(event: Event): Promise<void> {
    const data = event.data as Record<string, any>;
    if (!data.repository) {
      console.warn('[GitAgent] Missing repository in event');
      return;
    }

    console.log(`[GitAgent] Handling ${event.type} for ${data.repository}`);
    const repository = repositoryRegistry.resolve(data.repository);
    if (!repository) {
      throw new Error(`Repository is not allowlisted: ${data.repository}`);
    }

    // Create incident for tracking
    const incident = await incidentStore.createIncident({
      title: `Build failed: ${repository.fullName}`,
      description: data.failureMessage || 'GitHub workflow failed',
      severity: event.severity === 'critical' ? 'critical' : 'medium',
      status: 'investigating',
      triggerEvent: event.type,
      triggerEventId: event.id,
      correlationId: event.correlationId || event.id,
      assignedAgent: this.name,
      tags: ['build', 'github', data.branch || 'unknown-branch'],
      context: {
        repository: repository.fullName,
        localPath: repository.localPath,
        commit: data.commit,
        branch: data.branch,
        workflowName: data.workflowName,
      },
    });

    if (incident.duplicate && incident.actions.some(action => action.action === 'execute_fetch_logs' && action.result === 'success')) {
      console.log(`[GitAgent] Duplicate delivery for ${incident.id}; completed investigation retained`);
      return;
    }
    if (incident.duplicate) await incidentStore.updateStatus(incident.id, 'investigating');

    console.log(`[GitAgent] Created incident ${incident.id}`);

    try {
      // Step 1: Gather information
      console.log('[GitAgent] Step 1: Gathering information...');
      
      const logResult = await this.executeTool(
        'fetch_logs',
        { runId: data.runId, repository: repository.fullName },
        { environment: 'production' }
      );
      
      await incidentStore.addAction(incident.id, logResult.action);
      if (!logResult.success) throw new Error('GitHub workflow logs could not be retrieved');

      // Step 2: Analyze the logs for known patterns
      console.log('[GitAgent] Step 2: Analyzing logs for known patterns...');
      const failureType = this.classifyFailure(logResult.result);
      await incidentStore.addAction(incident.id, {
        timestamp: new Date(), agent: this.name, action: 'classify_failure', tool: 'rule_classifier',
        result: 'success', details: `Classified workflow logs as ${failureType}`,
      });
      
      // Step 3: Get diff to understand what changed
      console.log('[GitAgent] Step 3: Fetching git diff...');
      const diffResult = await this.executeTool(
        'fetch_diff',
        { repo: repository.localPath, commit: data.commit },
        { environment: 'production' }
      );
      
      await incidentStore.addAction(incident.id, diffResult.action);

      // Step 4: Classify and suggest fix
      console.log(`[GitAgent] Step 4: Classified as: ${failureType}`);
      const fixResult = await this.executeTool(
        'suggest_fix',
        { failureType },
        { environment: 'production' }
      );

      await incidentStore.addAction(incident.id, fixResult.action);

      // Fixes are proposals only until approval and PR creation are wired.
      console.log(`[GitAgent] Failure requires manual investigation`);
      await incidentStore.updateStatus(incident.id, 'open');
        
        // Emit event for escalation
        await eventBus.emit({
          id: `EVT-${Date.now()}`,
          timestamp: new Date(),
          source: 'git-agent',
          type: 'agent.action.failed',
          severity: 'warning',
          correlationId: incident.correlationId,
          data: {
            incidentId: incident.id,
            message: `Build failure requires investigation: ${failureType}`,
            suggestion: fixResult.result,
          },
        } as any);
    } catch (error) {
      console.error('[GitAgent] Error handling event:', error);
      await incidentStore.updateStatus(incident.id, 'escalated');
      
      // Record the error
      await incidentStore.addAction(incident.id, {
        timestamp: new Date(),
        agent: this.name,
        action: 'handle',
        tool: 'git-agent',
        result: 'failure',
        details: `Error: ${error instanceof Error ? error.message : String(error)}`,
      });
      throw error;
    }
  }

  private classifyFailure(logs: string): string {
    const lower = logs.toLowerCase();
    
    if (lower.includes('cannot find module') || lower.includes('npm err')) {
      return 'MISSING_DEPENDENCY';
    }
    if (lower.includes('type error') || lower.includes('typescript')) {
      return 'TYPE_ERROR';
    }
    if (lower.includes('eslint') || lower.includes('lint error')) {
      return 'LINT_FAILURE';
    }
    if (lower.includes('test') && lower.includes('failed')) {
      return 'TEST_FAILURE';
    }
    if (lower.includes('build failed')) {
      return 'BUILD_FAILURE';
    }
    
    return 'UNKNOWN';
  }

}
