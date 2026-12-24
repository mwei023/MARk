/**
 * Mark API Server v2.0
 * Event-driven architecture with autonomous agents.
 * 
 * Routes:
 * POST /webhooks/github  - GitHub events
 * GET  /api/incidents    - List open incidents
 * GET  /api/incidents/:id - Get incident details
 * POST /api/approve      - User approves action
 * GET  /api/health       - Health check
 */

import express from 'express';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as dotenv from 'dotenv';
import { eventBus } from '../core/event-bus';
import { agentRuntime } from '../core/agent-runtime';
import { incidentStore } from '../core/incident';
import { gateway } from '../core/gateway';
import { GitAgent } from '../agents/git-agent';
import { GitHubWebhookHandler } from '../webhooks/github';
import { repositoryRegistry } from '../repositories/registry';
import { getPool } from '../db/postgres';
import { issueApprovalToken, validateApprovalToken } from '../core/approval-token';
import { createDraftPullRequest, preparePullRequestProposal } from '../agents/github-pull-request';
import { requireApiToken } from './auth';

dotenv.config({ path: '.env' });

// Explicit allowlist format: {"owner/repo":"/absolute/local/path"}.
if (process.env.MARK_REPOSITORIES) {
  const repositories = JSON.parse(process.env.MARK_REPOSITORIES) as Record<string, string>;
  for (const [fullName, localPath] of Object.entries(repositories)) {
    repositoryRegistry.registerLocal(fullName, localPath);
  }
}

const app = express();
app.use(express.json({ limit: '2mb', verify: (req, _res, buffer) => { (req as any).rawBody = Buffer.from(buffer); } }));
app.use('/ui', express.static(path.resolve(__dirname, '../../public')));
app.get('/', (_req, res) => res.redirect('/ui/'));

// ─────────────────────────────────────────────────────────────
// Setup Agents
// ─────────────────────────────────────────────────────────────
const gitAgent = new GitAgent();
agentRuntime.registerAgent(gitAgent);

// TODO: Register other agents when implemented
// const devopsAgent = new DevOpsAgent();
// agentRuntime.registerAgent(devopsAgent);

// ─────────────────────────────────────────────────────────────
// Event Bus Setup: Route events through gateway to agents
// ─────────────────────────────────────────────────────────────
eventBus.subscribeAll(async (event) => {
  await incidentStore.recordEvent(event);
  if (!await incidentStore.startEvent(event.id)) return;
  try {
  const decision = gateway.classify(event);
  
  console.log(`[Gateway] ${event.type} → ${decision.path} (agent: ${decision.agent})`);

  // Route based on decision
  if (decision.path === 'agent' && decision.agent) {
    await agentRuntime.handleEvent(event);
  } else if (decision.path === 'reasoning' && decision.needsLLM) {
    // TODO: Queue for LLM analysis
    console.log('[Gateway] Queuing for LLM reasoning');
  } else if (decision.path === 'escalate') {
    // TODO: Notify user
    console.log('[Gateway] Escalating for manual review');
  }
    await incidentStore.finishEvent(event.id);
  } catch (error) {
    await incidentStore.retryEvent(event.id, error);
    throw error;
  }
});

let drainingEvents = false;
const drainPendingEvents = async (): Promise<void> => {
  if (drainingEvents) return;
  drainingEvents = true;
  try {
    const pending = await incidentStore.getPendingEvents();
    for (const event of pending) {
      try { await eventBus.emit(event); }
      catch { /* retry/dead status is stored by the subscriber */ }
    }
  } catch {
    console.error('[Event Worker] Could not read durable queue');
  } finally {
    drainingEvents = false;
  }
};
void incidentStore.recoverInterruptedEvents().then(drainPendingEvents).catch(() => {
  console.error('[Event Worker] Could not recover interrupted events');
});
setInterval(() => { void drainPendingEvents(); }, 5000).unref();

// ─────────────────────────────────────────────────────────────
// Webhook Receivers
// ─────────────────────────────────────────────────────────────
const githubHandler = new GitHubWebhookHandler(eventBus);
app.post('/webhooks/github', githubHandler.handler());

app.use('/api', (req, res, next) => {
  if (req.path === '/health') return next();
  return requireApiToken(req, res, next);
});

// ─────────────────────────────────────────────────────────────
// API Endpoints
// ─────────────────────────────────────────────────────────────

/**
 * GET /api/incidents - List all open incidents
 */
app.get('/api/incidents', async (req, res) => {
  try {
    const incidents = await incidentStore.getOpenIncidents();
    res.json({
      success: true,
      count: incidents.length,
      incidents,
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

app.get('/api/events/recent', async (req, res) => {
  try {
    const limit = Number(req.query.limit ?? 50);
    res.json({ success: true, events: await incidentStore.getRecentEvents(Number.isFinite(limit) ? limit : 50) });
  } catch (error: any) { res.status(500).json({ success: false, error: error.message }); }
});

app.get('/api/repositories', async (_req, res) => {
  try {
    const events = await incidentStore.getRecentEvents(100);
    const incidents = await incidentStore.getOpenIncidents();
    const repositories = repositoryRegistry.list().map(repository => {
      const latest = events.find(event => event.repository === repository.fullName && String(event.type).startsWith('github.workflow.'));
      return { ...repository, health: latest?.type === 'github.workflow.failed' ? 'failing' : latest ? 'passing' : 'unknown',
        lastWorkflowAt: latest?.timestamp ?? null, openIncidents: incidents.filter(item => item.context.repository === repository.fullName).length };
    });
    res.json({ success: true, repositories });
  } catch (error: any) { res.status(500).json({ success: false, error: error.message }); }
});

app.post('/api/incidents/:id/escalate', async (req, res) => {
  try {
    const incident = await incidentStore.getIncident(req.params.id);
    if (!incident) return res.status(404).json({ success: false, error: 'Incident not found' });
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1000) : 'Escalated from the local workbench for human review.';
    await incidentStore.updateStatus(incident.id, 'escalated');
    await incidentStore.addAction(incident.id, { timestamp: new Date(), agent: 'user', action: 'escalate', tool: 'local_workbench', result: 'success', details: reason });
    res.json({ success: true, incidentId: incident.id, status: 'escalated' });
  } catch (error: any) { res.status(500).json({ success: false, error: error.message }); }
});

app.post('/api/incidents/:id/investigate', async (req, res) => {
  try {
    const incident = await incidentStore.getIncident(req.params.id);
    if (!incident) return res.status(404).json({ success: false, error: 'Incident not found' });
    if (incident.triggerEvent !== 'github.workflow.failed') return res.status(409).json({ success: false, error: 'Manual investigation currently supports GitHub workflow failures only' });
    const original = await incidentStore.getTriggerEvent(incident.id);
    if (!original) return res.status(409).json({ success: false, error: 'Original trigger event is unavailable' });
    const event = { ...original, id: `MANUAL-${randomUUID()}`, timestamp: new Date(), source: 'api' as const,
      correlationId: incident.correlationId, data: { ...original.data, manualInvestigationIncidentId: incident.id } };
    await eventBus.emit(event);
    res.status(202).json({ success: true, incidentId: incident.id, eventId: event.id, message: 'Investigation completed or queued; refresh the incident timeline shortly.' });
  } catch (error: any) { res.status(500).json({ success: false, error: error.message }); }
});

/**
 * GET /api/incidents/:id - Get incident details
 */
app.get('/api/incidents/:id', async (req, res) => {
  try {
    const incident = await incidentStore.getIncident(req.params.id);
    if (!incident) {
      return res.status(404).json({
        success: false,
        error: 'Incident not found',
      });
    }
    res.json({
      success: true,
      incident,
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

/** Propose a patch against an allowlisted repository. This endpoint only creates a pending review. */
app.post('/api/incidents/:id/proposals', async (req, res) => {
  try {
    const incident = await incidentStore.getIncident(req.params.id);
    if (!incident) return res.status(404).json({ success: false, error: 'Incident not found' });
    if (incident.status === 'resolved') return res.status(409).json({ success: false, error: 'Resolved incidents cannot receive proposals' });
    const repository = incident.context.repository && repositoryRegistry.resolve(incident.context.repository);
    if (!repository) return res.status(403).json({ success: false, error: 'Incident repository is not allowlisted' });

    const { title, reason, files } = req.body ?? {};
    if (typeof title !== 'string' || !title.trim() || title.length > 200 || typeof reason !== 'string' || !reason.trim() || reason.length > 4000) {
      return res.status(400).json({ success: false, error: 'title and reason are required and must be within size limits' });
    }
    const prepared = await preparePullRequestProposal({
      owner: repository.owner,
      repository: repository.name,
      baseBranch: repository.defaultBranch,
      title: title.trim(),
      body: reason.trim(),
      files,
    });
    const proposalId = `APR-${randomUUID()}`;
    const approvalToken = issueApprovalToken(proposalId);
    const request = await incidentStore.createApprovalRequest({
      id: proposalId,
      incidentId: incident.id,
      action: prepared.payload.title,
      reason: prepared.payload.body,
      payload: prepared.payload as unknown as Record<string, unknown>,
      tokenHash: approvalToken.tokenHash,
      tokenExpiresAt: approvalToken.expiresAt,
    });
    await incidentStore.addAction(incident.id, {
      timestamp: new Date(), agent: 'git-agent', action: 'propose_pull_request', tool: 'approval_request',
      result: 'success', details: `Draft proposal ${request.id} awaits review; no repository changes have been made.`,
      args: { proposalId: request.id, title: request.action, files: prepared.payload.files.map(file => file.path) },
    });
    res.status(201).json({
      success: true,
      proposal: { id: request.id, incidentId: request.incidentId, status: request.status, action: request.action, reason: request.reason, expiresAt: approvalToken.expiresAt },
      approvalToken: approvalToken.token,
      base: { branch: prepared.payload.baseBranch, commit: prepared.payload.baseSha },
      changes: prepared.payload.files.map((file, index) => ({ path: file.path, before: prepared.before[index].content, after: file.content })),
    });
  } catch (error: any) {
    const message = error instanceof Error ? error.message : 'Proposal could not be created';
    console.error(`[API] Pull request proposal rejected: ${message}`);
    res.status(500).json({
      success: false,
      error: message,
    });
  }
});

app.get('/api/approvals', async (_req, res) => {
  try {
    const approvals = await incidentStore.getPendingApprovalRequests();
    res.json({ success: true, approvals: approvals.map(({ tokenHash: _tokenHash, ...approval }) => approval) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/approvals/:id/token', async (req, res) => {
  try {
    const approval = await incidentStore.getApprovalRequest(req.params.id);
    if (!approval) return res.status(404).json({ success: false, error: 'Approval request not found' });
    if (approval.status !== 'pending') return res.status(409).json({ success: false, error: 'Approval request is no longer pending' });
    const issued = issueApprovalToken(approval.id);
    if (!await incidentStore.setApprovalToken(approval.id, issued.tokenHash, issued.expiresAt)) {
      return res.status(409).json({ success: false, error: 'Approval request changed while issuing its token' });
    }
    await incidentStore.addAction(approval.incidentId, {
      timestamp: new Date(), agent: 'user', action: 'issue_approval_token', tool: 'approval_request', result: 'success',
      details: `Issued a one-time approval token for proposal ${approval.id}; expires at ${issued.expiresAt.toISOString()}.`,
    });
    res.json({ success: true, proposalId: approval.id, approvalToken: issued.token, expiresAt: issued.expiresAt });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/approvals/:id/decision', async (req, res) => {
  const approved = req.body?.approved;
  if (typeof approved !== 'boolean') return res.status(400).json({ success: false, error: 'approved must be a boolean' });
  const tokenHash = validateApprovalToken(req.body?.token, req.params.id);
  if (!tokenHash) return res.status(401).json({ success: false, error: 'Approval token is invalid or expired' });

  try {
    const request = await incidentStore.decideApprovalRequest(req.params.id, tokenHash, approved);
    if (!request) return res.status(409).json({ success: false, error: 'Approval is expired, already decided, or no longer pending' });
    if (!approved) {
      await incidentStore.addAction(request.incidentId, {
        timestamp: new Date(), agent: 'user', action: 'deny_pull_request', tool: 'approval_request', result: 'success',
        details: `Proposal ${request.id} was denied. No repository changes were made.`,
      });
      return res.json({ success: true, proposalId: request.id, status: 'denied' });
    }

    try {
      const pullRequest = await createDraftPullRequest(request);
      await incidentStore.finishApprovalRequest(request.id, 'completed', { pullRequest });
      await incidentStore.addAction(request.incidentId, {
        timestamp: new Date(), agent: 'git-agent', action: 'create_draft_pull_request', tool: 'github_api', result: 'success',
        details: `Created draft pull request #${pullRequest.number}: ${pullRequest.url}`,
        args: { proposalId: request.id, branch: pullRequest.branch, base: pullRequest.base },
      });
      return res.status(201).json({ success: true, proposalId: request.id, status: 'completed', pullRequest });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Pull request creation failed';
      await incidentStore.finishApprovalRequest(request.id, 'failed', { pullRequestError: message });
      await incidentStore.addAction(request.incidentId, {
        timestamp: new Date(), agent: 'git-agent', action: 'create_draft_pull_request', tool: 'github_api', result: 'failure',
        details: message, args: { proposalId: request.id },
      });
      return res.status(502).json({ success: false, proposalId: request.id, status: 'failed', error: message });
    }
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/command - Emit a user command
 */
app.post('/api/command', async (req, res) => {
  try {
    const { command, userId = 'unknown', source = 'api' } = req.body;
    
    if (!command) {
      return res.status(400).json({
        success: false,
        error: 'command required',
      });
    }

    const event = {
      id: `CMD-${Date.now()}`,
      timestamp: new Date(),
      source: source as any,
      type: 'user.command.received' as const,
      severity: 'info' as const,
      correlationId: userId,
      data: {
        userId,
        command,
        source,
      },
    };

    await eventBus.emit(event);

    res.json({
      success: true,
      message: 'Command received',
      eventId: event.id,
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

/**
 * GET /api/health - Health check
 */
app.get('/api/health', async (_req, res) => {
  try {
    await getPool().query('SELECT 1');
    res.json({
      status: 'ok',
      uptime: process.uptime(),
      database: 'connected',
      allowlistedRepositories: repositoryRegistry.list().length,
      githubLogAccess: process.env.GITHUB_TOKEN ? 'configured' : 'missing',
      webhookVerification: process.env.GITHUB_WEBHOOK_SECRET ? 'configured' : 'missing',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'unknown';
    console.error(`[API] Database readiness check failed (${code})`);
    res.status(503).json({ status: 'degraded', database: 'unavailable', timestamp: new Date().toISOString() });
  }
});

/**
 * GET /api/status - System status
 */
app.get('/api/status', async (req, res) => {
  try {
    const incidents = await incidentStore.getOpenIncidents();
    res.json({
      status: 'operational',
      openIncidents: incidents.length,
      criticalIncidents: incidents.filter(i => i.severity === 'critical').length,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    res.status(500).json({
      status: 'error',
      error: error.message,
    });
  }
});

app.get('/api/metrics/outcomes', async (_req, res) => {
  try {
    res.json({ success: true, metrics: await incidentStore.getOutcomeMetrics() });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ─────────────────────────────────────────────────────────────
// Start Server
// ─────────────────────────────────────────────────────────────
const PORT = Number(process.env.API_PORT || 3101);
const HOST = process.env.API_HOST || '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`
    ╔═══════════════════════════════════════╗
    ║    🤖 MARK v0.2 Autonomous Operations ║
    ║           API Server Started          ║
    ╠═══════════════════════════════════════╣
    ║  Address: ${HOST}:${PORT}                    ║
    ║  Event Bus: Active                    ║
    ║  Agents: ${agentRuntime.getAgentCount?.() || 'Ready'}                         ║
    ╚═══════════════════════════════════════╝
  `);
});
