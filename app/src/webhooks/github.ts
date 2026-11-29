/**
 * GitHub Webhook Handler: Receives GitHub events and converts them to internal events.
 * Integrates with Express for webhook receiver.
 */

import { Request, Response } from 'express';
import { EventBus } from '../core/event-bus';
import { Event, GitHubWorkflowFailedEvent } from '../core/events';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { incidentStore } from '../core/incident';

export class GitHubWebhookHandler {
  constructor(private eventBus: EventBus) {}

  /**
   * Express middleware to handle GitHub webhooks
   */
  handler() {
    return async (req: Request, res: Response) => {
      // GitHub sends event type in header
      const eventType = req.headers['x-github-event'] as string;
      const signature = req.headers['x-hub-signature-256'] as string;

      if (!this.verifyGitHubSignature((req as any).rawBody, signature)) {
        return res.status(401).send('Unauthorized');
      }

      const payload = req.body;

      console.log(`[GitHub Webhook] Received ${eventType} event`);

      let internalEvents: Event[];
      try {
        internalEvents = this.parseGitHubEvent(eventType, payload);
      } catch (error) {
        console.error('[GitHub Webhook] Parse error:', error);
        res.status(400).json({ error: 'Invalid payload' });
        return;
      }
      try {
        // Persist before acknowledging. GitHub expects a fast response; log
        // retrieval and diagnosis run asynchronously from the durable queue.
        for (const event of internalEvents) await incidentStore.recordEvent(event);
        res.status(202).json({ status: 'accepted', queued: internalEvents.length });
        setImmediate(() => {
          for (const event of internalEvents) {
            void this.eventBus.emit(event).catch(error => {
              console.error(`[GitHub Webhook] Queued event ${event.id} failed; retry worker will pick it up`);
            });
          }
        });
      } catch (error) {
        console.error('[GitHub Webhook] Could not persist delivery:', error);
        res.status(503).json({ error: 'Event could not be durably queued; redeliver this webhook from GitHub' });
      }
    };
  }

  private parseGitHubEvent(eventType: string, payload: any): Event[] {
    switch (eventType) {
      case 'push':
        return this.parsePushEvent(payload);

      case 'pull_request':
        return this.parsePullRequestEvent(payload);

      case 'workflow_run':
        return this.parseWorkflowRunEvent(payload);

      case 'deployment_status':
        return this.parseDeploymentStatusEvent(payload);

      case 'issues':
        return this.parseIssueEvent(payload);

      default:
        console.log(`[GitHub Webhook] Unhandled event type: ${eventType}`);
        return [];
    }
  }

  private parsePushEvent(payload: any): Event[] {
    return [{
      id: `GH-PUSH-${payload.repository.id}-${Date.now()}`,
      timestamp: new Date(),
      source: 'github',
      type: 'github.push',
      severity: 'info',
      correlationId: payload.repository.full_name,
      data: {
        repository: payload.repository.full_name,
        branch: payload.ref.split('/').pop(),
        commit: payload.head_commit?.id,
        author: payload.head_commit?.author?.name,
        message: payload.head_commit?.message,
      },
    }];
  }

  private parsePullRequestEvent(payload: any): Event[] {
    const action = payload.action;
    const pullRequest = payload.pull_request;
    const eventType = action === 'opened' ? 'github.pull_request.opened' :
      action === 'closed' && pullRequest.merged ? 'github.pull_request.merged' :
      action === 'closed' ? 'github.pull_request.closed' :
      ['synchronize', 'reopened', 'ready_for_review', 'converted_to_draft'].includes(action) ? 'github.pull_request.updated' :
      undefined;
    if (!eventType) return [];

    return [{
      id: `GH-PR-${pullRequest.id}-${action}-${pullRequest.updated_at || pullRequest.head.sha}`,
      timestamp: new Date(),
      source: 'github',
      type: eventType,
      severity: 'info',
      correlationId: payload.repository.full_name,
      data: {
        repository: payload.repository.full_name,
        prNumber: pullRequest.number,
        title: pullRequest.title,
        url: pullRequest.html_url,
        author: pullRequest.user.login,
        branch: pullRequest.head.ref,
        headSha: pullRequest.head.sha,
        baseBranch: pullRequest.base.ref,
        draft: pullRequest.draft === true,
        merged: pullRequest.merged === true,
        mergeCommit: pullRequest.merge_commit_sha,
      },
    }];
  }

  private parseWorkflowRunEvent(payload: any): Event[] {
    const conclusion = payload.workflow_run.conclusion;
    const run = payload.workflow_run;
    const runAttempt = Number.isInteger(run.run_attempt) ? run.run_attempt : 1;
    const eventId = `GH-WORKFLOW-${payload.repository.full_name}-${run.id}-attempt-${runAttempt}`;
    
    // Only care about failures and completions
    if (conclusion === 'failure' || conclusion === 'timed_out') {
      const event: GitHubWorkflowFailedEvent = {
        id: eventId,
        timestamp: new Date(),
        source: 'github',
        type: 'github.workflow.failed',
        severity: 'warning',
        correlationId: payload.repository.full_name,
        data: {
          repository: payload.repository.full_name,
          workflowName: payload.workflow.name,
          commit: payload.workflow_run.head_sha,
          branch: payload.workflow_run.head_branch,
          runId: payload.workflow_run.id,
          runAttempt,
          runCreatedAt: run.created_at,
          conclusion,
          jobsUrl: payload.workflow_run.jobs_url,
          logsUrl: payload.workflow_run.html_url,
        },
      };
      
      return [event];
    }

    if (conclusion === 'success') {
      return [{
        id: eventId,
        timestamp: new Date(),
        source: 'github',
        type: 'github.workflow.completed',
        severity: 'info',
        correlationId: payload.repository.full_name,
        data: {
          repository: payload.repository.full_name,
          workflowName: payload.workflow.name,
          commit: payload.workflow_run.head_sha,
          branch: payload.workflow_run.head_branch,
          runId: payload.workflow_run.id,
          runAttempt,
          runCreatedAt: run.created_at,
        },
      }];
    }

    return [];
  }

  private parseDeploymentStatusEvent(payload: any): Event[] {
    const state = payload.deployment_status.state;

    if (state === 'failure') {
      return [{
        id: `GH-DEPLOY-${payload.deployment.id}-${Date.now()}`,
        timestamp: new Date(),
        source: 'github',
        type: 'github.deployment.failed',
        severity: 'critical',
        correlationId: payload.repository.full_name,
        data: {
          repository: payload.repository.full_name,
          environment: payload.deployment.environment,
          commit: payload.deployment.sha,
          deploymentId: payload.deployment.id,
          reason: payload.deployment_status.description,
        },
      }];
    }

    if (state === 'success') {
      return [{
        id: `GH-DEPLOY-${payload.deployment.id}-${Date.now()}`,
        timestamp: new Date(),
        source: 'github',
        type: 'github.deployment.succeeded',
        severity: 'info',
        correlationId: payload.repository.full_name,
        data: {
          repository: payload.repository.full_name,
          environment: payload.deployment.environment,
          commit: payload.deployment.sha,
          deploymentId: payload.deployment.id,
        },
      }];
    }

    return [];
  }

  private parseIssueEvent(payload: any): Event[] {
    if (payload.action === 'opened') {
      return [{
        id: `GH-ISSUE-${payload.issue.id}-${Date.now()}`,
        timestamp: new Date(),
        source: 'github',
        type: 'github.issue.opened',
        severity: 'info',
        correlationId: payload.repository.full_name,
        data: {
          repository: payload.repository.full_name,
          issueNumber: payload.issue.number,
          title: payload.issue.title,
          author: payload.issue.user.login,
          labels: payload.issue.labels?.map((l: any) => l.name),
        },
      }];
    }

    return [];
  }

  private verifyGitHubSignature(body: Buffer | undefined, signature: string | undefined): boolean {
    const secret = process.env.GITHUB_WEBHOOK_SECRET;
    if (!secret || !body || !signature || !/^sha256=[a-f0-9]{64}$/i.test(signature)) return false;
    const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`);
    const supplied = Buffer.from(signature);
    return expected.length === supplied.length && timingSafeEqual(expected, supplied);
  }
}
