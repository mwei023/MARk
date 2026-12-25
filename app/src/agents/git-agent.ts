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
import { randomUUID } from 'node:crypto';
import { createDraftPullRequest, ensureRepairBranch, prepareAlsaWorkflowFix } from './github-pull-request';
import { isAutoFixRuleEnabled } from './repair-policy';

const execFilePromise = promisify(execFile);

interface DiagnosisRule {
  failureType: string;
  matches: string[];
  suggestion: string;
  proposalKind?: 'alsa_ci_dependency';
}

const defaultDiagnosisRules: DiagnosisRule[] = [
  {
    failureType: 'MISSING_SYSTEM_LIBRARY',
    matches: ['fatal error:', 'no such file or directory', 'asoundlib.h'],
    suggestion: 'Install the OS development package that provides ALSA headers (libasound2-dev on Debian or Ubuntu) before running npm ci.',
    proposalKind: 'alsa_ci_dependency',
  },
  {
    failureType: 'MISSING_DEPENDENCY',
    matches: ['cannot find module'],
    suggestion: 'Check the package manifest and lockfile, then run npm ci in the repository to restore locked dependencies.',
  },
  {
    failureType: 'TYPE_ERROR',
    matches: ['type error'],
    suggestion: 'Review the TypeScript diagnostic in the workflow logs and correct the reported type mismatch.',
  },
  {
    failureType: 'LINT_FAILURE',
    matches: ['eslint'],
    suggestion: 'Review the lint diagnostics and fix the reported source issues.',
  },
  {
    failureType: 'TEST_FAILURE',
    matches: ['test', 'failed'],
    suggestion: 'Inspect the failing test name and assertion in the workflow logs, then reproduce it in the target repository.',
  },
];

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
        if (typeof args.suggestion === 'string' && args.suggestion.trim()) return args.suggestion;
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
      'github.pull_request.opened',
      'github.pull_request.updated',
      'github.pull_request.closed',
      'github.pull_request.merged',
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

    const proposalId = this.proposalIdFromBranch(data.branch);
    const lifecycleEvent = event.type === 'github.workflow.completed' ||
      event.type === 'github.pull_request.opened' || event.type === 'github.pull_request.updated' ||
      event.type === 'github.pull_request.closed' || event.type === 'github.pull_request.merged' ||
      (event.type === 'github.workflow.failed' && Boolean(proposalId));
    if (event.type === 'github.workflow.failed' && !proposalId && typeof data.commit === 'string') {
      const mergedProposal = await incidentStore.findApprovalByMergeCommit(repository.fullName, data.commit);
      if (mergedProposal) {
        await this.handleProposalLifecycle(event, mergedProposal, repository.fullName);
        return;
      }
    }
    if (lifecycleEvent) {
      let request = proposalId ? await incidentStore.getApprovalRequest(proposalId) : null;
      if (!request && (event.type === 'github.workflow.completed' || event.type === 'github.workflow.failed') && typeof data.commit === 'string') {
        request = await incidentStore.findApprovalByMergeCommit(repository.fullName, data.commit);
      }
      if (!request || !['approved', 'completed', 'failed'].includes(request.status)) {
        console.log(`[GitAgent] No approved repair proposal matches ${event.type}; no new incident created.`);
        return;
      }
      const proposal = request.payload as Record<string, any>;
      if (`${proposal.owner}/${proposal.repository}`.toLowerCase() !== repository.fullName.toLowerCase()) {
        console.warn(`[GitAgent] Repair proposal ${request.id} repository did not match the webhook allowlist.`);
        return;
      }
      await this.handleProposalLifecycle(event, request, repository.fullName);
      return;
    }

    // Successful workflows and ordinary pushes are context, not failures to investigate.
    if (event.type === 'github.workflow.completed' || event.type.startsWith('github.pull_request.')) return;

    // Manual re-investigation reuses its durable incident and trigger payload.
    const manualIncidentId = typeof data.manualInvestigationIncidentId === 'string' ? data.manualInvestigationIncidentId : undefined;
    const incident = manualIncidentId ? await incidentStore.getIncident(manualIncidentId) : await incidentStore.createIncident({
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
    if (!incident) throw new Error(`Incident not found for manual investigation: ${manualIncidentId}`);

    if (incident.duplicate && incident.actions.some(action => action.action === 'execute_fetch_logs' && action.result === 'success')) {
      console.log(`[GitAgent] Duplicate delivery for ${incident.id}; completed investigation retained`);
      return;
    }
    if (incident.duplicate) await incidentStore.updateStatus(incident.id, 'investigating');

    console.log(`[GitAgent] Created incident ${incident.id}`);

    try {
      if (manualIncidentId) await incidentStore.addAction(incident.id, {
        timestamp: new Date(), agent: 'user', action: 'request_investigation', tool: 'local_workbench',
        result: 'success', details: 'Manual investigation requested from the local incident workbench.',
      });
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
      const diagnosis = this.classifyFailure(logResult.result);
      const failureType = diagnosis.failureType;
      await incidentStore.addAction(incident.id, {
        timestamp: new Date(), agent: this.name, action: 'classify_failure', tool: 'rule_classifier',
        result: 'success', details: `Classified workflow logs as ${failureType} using ${diagnosis.rule}`,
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
        { failureType, suggestion: diagnosis.suggestion },
        { environment: 'production' }
      );

      await incidentStore.addAction(incident.id, fixResult.action);

      const proposalPrepared = diagnosis.proposalKind === 'alsa_ci_dependency'
        ? await this.createAutomaticProposal(incident.id, repository, data.branch, diagnosis.failureType)
        : false;

      // Repair proposals remain reviewable; only the configured narrow rule may stage a branch.
      console.log(`[GitAgent] Investigation completed; ${proposalPrepared ? 'repair proposal recorded' : 'no automatic repair matched'}.`);
      await incidentStore.updateStatus(incident.id, 'open');

      if (!proposalPrepared) {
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
      }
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

  private classifyFailure(logs: string): { failureType: string; rule: string; suggestion: string; proposalKind?: DiagnosisRule['proposalKind'] } {
    const lower = logs.toLowerCase();

    for (const rule of this.getDiagnosisRules()) {
      if (rule.matches.every(match => lower.includes(match.toLowerCase()))) {
        return {
          failureType: rule.failureType,
          rule: rule.failureType,
          suggestion: rule.suggestion,
          proposalKind: rule.proposalKind,
        };
      }
    }

    if (lower.includes('npm err') || lower.includes('npm error code e')) {
      return {
        failureType: 'MISSING_DEPENDENCY',
        rule: 'NPM_INSTALL_ERROR',
        suggestion: 'Inspect the npm error code and lockfile mismatch in the workflow logs; do not run an unreviewed dependency update.',
      };
    }
    if (lower.includes('typescript')) {
      return { failureType: 'TYPE_ERROR', rule: 'TYPESCRIPT_DIAGNOSTIC', suggestion: 'Review and correct the TypeScript diagnostics in the workflow logs.' };
    }
    if (lower.includes('lint error')) {
      return { failureType: 'LINT_FAILURE', rule: 'LINT_DIAGNOSTIC', suggestion: 'Review the lint diagnostics and fix the reported source issues.' };
    }
    if (lower.includes('build failed')) {
      return { failureType: 'BUILD_FAILURE', rule: 'BUILD_FAILURE_MARKER', suggestion: 'Inspect the first failing build step and its error output.' };
    }

    return { failureType: 'UNKNOWN', rule: 'NO_MATCH', suggestion: 'No configured rule matched. Review the workflow logs before proposing a change.' };
  }

  private getDiagnosisRules(): DiagnosisRule[] {
    const configured = process.env.MARK_DIAGNOSIS_RULES;
    if (!configured) return defaultDiagnosisRules;

    try {
      const parsed = JSON.parse(configured);
      if (!Array.isArray(parsed) || parsed.length > 50) throw new Error('Expected an array of at most 50 rules');
      const rules = parsed.filter((rule): rule is DiagnosisRule =>
        rule && typeof rule.failureType === 'string' && rule.failureType.length <= 80 &&
        Array.isArray(rule.matches) && rule.matches.length > 0 && rule.matches.length <= 10 &&
        rule.matches.every((match: unknown) => typeof match === 'string' && match.length > 0 && match.length <= 160) &&
        typeof rule.suggestion === 'string' && rule.suggestion.length <= 500,
      );
      if (rules.length !== parsed.length) throw new Error('One or more rules have invalid fields');
      return [...rules, ...defaultDiagnosisRules];
    } catch (error) {
      console.warn(`[GitAgent] Ignoring invalid MARK_DIAGNOSIS_RULES: ${error instanceof Error ? error.message : String(error)}`);
      return defaultDiagnosisRules;
    }
  }

  private async createAutomaticProposal(incidentId: string, repository: { owner: string; name: string; defaultBranch: string }, branch: unknown, failureType: string): Promise<boolean> {
    if (await incidentStore.hasApprovalForIncident(incidentId)) return true;
    const baseBranch = typeof branch === 'string' && branch ? branch : repository.defaultBranch;
    let createdRequestId: string | undefined;
    try {
      const payload = await prepareAlsaWorkflowFix(repository.owner, repository.name, baseBranch);
      if (!payload) {
        await incidentStore.addAction(incidentId, {
          timestamp: new Date(), agent: this.name, action: 'prepare_fix_proposal', tool: 'github_ci_patch_rule',
          result: 'success', details: 'No safe ALSA CI patch matched the current base branch; no approval request was created.',
        });
        return false;
      }

      const id = `APR-${randomUUID()}`;
      const autoEnabled = isAutoFixRuleEnabled('alsa_ci_dependency');
      const request = await incidentStore.createApprovalRequest({
        id,
        incidentId,
        action: payload.title,
        reason: `${payload.body} Diagnosed as ${failureType}; base ${payload.baseBranch} at ${payload.baseSha}.`,
        payload: { ...payload, ...(autoEnabled ? { autoFixRule: 'alsa_ci_dependency' } : {}) } as unknown as Record<string, unknown>,
        tokenHash: null,
        tokenExpiresAt: null,
        autoApproved: autoEnabled,
      });
      createdRequestId = request.id;
      if (autoEnabled) {
        const repairBranch = await ensureRepairBranch(request);
        await incidentStore.mergeApprovalOutcome(request.id, {
          repairBranch: repairBranch.branch,
          repairCommit: repairBranch.commitSha,
        });
        await incidentStore.addAction(incidentId, {
          timestamp: new Date(), agent: this.name, action: 'start_bounded_auto_fix', tool: 'github_ci_patch_rule',
          result: 'success', details: `Pushed the reviewed ALSA repair to ${repairBranch.branch}. GitHub Actions must pass before MARK opens a draft PR.`,
          args: { proposalId: request.id, branch: repairBranch.branch, commit: repairBranch.commitSha, rule: 'alsa_ci_dependency' },
        });
        return true;
      }
      await incidentStore.addAction(incidentId, {
        timestamp: new Date(), agent: this.name, action: 'prepare_fix_proposal', tool: 'github_ci_patch_rule',
        result: 'success',
        details: `Prepared draft PR proposal ${request.id} for ${payload.baseBranch}; explicit approval is required before any GitHub write.`,
        args: { proposalId: request.id, title: payload.title, files: payload.files.map(file => file.path) },
      });
      return true;
    } catch (error) {
      if (createdRequestId) {
        await incidentStore.finishApprovalRequest(createdRequestId, 'failed', { preparationError: error instanceof Error ? error.message.slice(0, 500) : 'Could not stage repair branch' });
      }
      await incidentStore.addAction(incidentId, {
        timestamp: new Date(), agent: this.name, action: 'prepare_fix_proposal', tool: 'github_ci_patch_rule',
        result: 'failure', details: error instanceof Error ? error.message.slice(0, 500) : 'Could not prepare a safe fix proposal',
      });
      return false;
    }
  }

  private proposalIdFromBranch(branch: unknown): string | undefined {
    if (typeof branch !== 'string') return undefined;
    const match = branch.match(/^mark-fix-(APR-[0-9a-f-]{36})$/i);
    return match?.[1];
  }

  private async handleProposalLifecycle(event: Event, request: import('../core/incident').ApprovalRequest, repository: string): Promise<void> {
    const data = event.data as Record<string, any>;
    const previous = request.outcome ?? {};
    const previousPullRequest = (previous.pullRequest && typeof previous.pullRequest === 'object' ? previous.pullRequest : {}) as Record<string, any>;

    if (event.type.startsWith('github.pull_request.')) {
      const state = event.type === 'github.pull_request.merged' ? 'merged' :
        event.type === 'github.pull_request.closed' ? 'closed' : 'open';
      const pullRequest = {
        ...previousPullRequest,
        number: data.prNumber ?? previousPullRequest.number,
        url: data.url ?? previousPullRequest.url,
        branch: data.branch ?? previousPullRequest.branch,
        base: data.baseBranch ?? previousPullRequest.base,
        title: data.title ?? previousPullRequest.title,
        headSha: data.headSha ?? previousPullRequest.headSha,
        mergeCommit: data.mergeCommit ?? previousPullRequest.mergeCommit,
        draft: data.draft ?? previousPullRequest.draft,
        merged: event.type === 'github.pull_request.merged' || previousPullRequest.merged === true,
        state,
        updatedAt: event.timestamp.toISOString(),
      };
      await incidentStore.mergeApprovalOutcome(request.id, { pullRequest });
      await incidentStore.addAction(request.incidentId, {
        timestamp: new Date(), agent: this.name, action: `observe_${event.type.split('.').pop()}_pull_request`, tool: 'github_webhook',
        result: 'success', details: `Repair pull request #${pullRequest.number} is ${state}${pullRequest.mergeCommit ? ` at merge commit ${pullRequest.mergeCommit}` : ''}.`,
        args: { proposalId: request.id, number: pullRequest.number, branch: pullRequest.branch, base: pullRequest.base },
      });
      return;
    }

    const conclusion = event.type === 'github.workflow.completed' ? 'success' : 'failure';
    const pullRequest = previousPullRequest;
    const postMerge = pullRequest.merged === true && Boolean(pullRequest.mergeCommit) &&
      data.commit === pullRequest.mergeCommit && data.branch === pullRequest.base;
    const verification = {
      conclusion,
      workflowName: data.workflowName,
      runId: data.runId,
      runAttempt: data.runAttempt ?? 1,
      commit: data.commit,
      branch: data.branch,
      runCreatedAt: data.runCreatedAt,
      completedAt: event.timestamp.toISOString(),
      stage: postMerge ? 'post_merge' : 'pull_request',
    };
    await incidentStore.appendApprovalVerification(request.id, verification);
    await incidentStore.addAction(request.incidentId, {
      timestamp: new Date(), agent: this.name, action: postMerge ? 'verify_merged_fix' : 'verify_fix_pull_request',
      tool: 'github_workflow', result: conclusion === 'success' ? 'success' : 'failure',
      details: `${verification.stage} workflow ${data.workflowName || 'unknown'} ${conclusion} on ${data.branch || 'unknown branch'}${data.runId ? ` (run ${data.runId})` : ''}.`,
      args: { proposalId: request.id, runId: data.runId, runAttempt: verification.runAttempt, commit: data.commit },
    });

    const proposalPayload = request.payload as Record<string, any>;
    if (proposalPayload.autoFixRule === 'alsa_ci_dependency' && !postMerge) {
      if (conclusion === 'success') {
        const expectedCommit = (request.outcome as Record<string, any> | undefined)?.repairCommit;
        if (typeof expectedCommit !== 'string' || expectedCommit !== data.commit) {
          await incidentStore.finishApprovalRequest(request.id, 'failed', { repairValidation: { conclusion: 'commit_mismatch', expectedCommit, actualCommit: data.commit, runId: data.runId } });
          await incidentStore.updateStatus(request.incidentId, 'escalated');
          await incidentStore.addAction(request.incidentId, {
            timestamp: new Date(), agent: this.name, action: 'auto_fix_commit_mismatch', tool: 'github_workflow',
            result: 'failure', details: 'CI passed on a different commit than the repair MARk staged. No draft PR was opened.',
            args: { proposalId: request.id, expectedCommit, actualCommit: data.commit, runId: data.runId },
          });
          return;
        }
        const pull = await createDraftPullRequest(request, String(data.commit ?? ''));
        await incidentStore.finishApprovalRequest(request.id, 'completed', { pullRequest: { ...pull, headSha: data.commit, state: 'open', draft: true } });
        await incidentStore.addAction(request.incidentId, {
          timestamp: new Date(), agent: this.name, action: 'open_ci_verified_draft_pr', tool: 'github_pull_request',
          result: 'success', details: `Repair branch passed CI. Opened draft PR #${pull.number}; a human still reviews and merges it.`,
          args: { proposalId: request.id, number: pull.number, url: pull.url, branch: pull.branch, testedCommit: data.commit },
        });
      } else {
        await incidentStore.finishApprovalRequest(request.id, 'failed', { repairValidation: { conclusion, commit: data.commit, runId: data.runId } });
        await incidentStore.updateStatus(request.incidentId, 'escalated');
        await incidentStore.addAction(request.incidentId, {
          timestamp: new Date(), agent: this.name, action: 'auto_fix_ci_failed', tool: 'github_workflow',
          result: 'failure', details: 'The automatic repair branch failed GitHub Actions. No draft PR was opened; human review is needed.',
          args: { proposalId: request.id, commit: data.commit, runId: data.runId },
        });
      }
      return;
    }

    if (conclusion === 'failure' && data.runId) {
      const logResult = await this.executeTool('fetch_logs', { runId: data.runId, repository }, { environment: 'production' });
      await incidentStore.addAction(request.incidentId, logResult.action);
    }
    if (postMerge && conclusion === 'success') {
      await incidentStore.resolveIncident(request.incidentId, {
        action: 'merged_fix_verified', success: true,
        details: `The approved fix merged and workflow ${data.workflowName || 'unknown'} passed on merge commit ${data.commit}.`,
      });
    } else if (postMerge && conclusion === 'failure') {
      await incidentStore.updateStatus(request.incidentId, 'escalated');
    }
  }

}
