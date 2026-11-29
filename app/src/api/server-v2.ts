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
import * as dotenv from 'dotenv';
import { eventBus } from '../core/event-bus';
import { agentRuntime } from '../core/agent-runtime';
import { incidentStore } from '../core/incident';
import { gateway } from '../core/gateway';
import { GitAgent } from '../agents/git-agent';
import { GitHubWebhookHandler } from '../webhooks/github';
import { repositoryRegistry } from '../repositories/registry';
import { getPool } from '../db/postgres';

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

/**
 * POST /api/approve - Grant approval for an action
 */
app.post('/api/approve', async (req, res) => {
  try {
    const { incidentId, approved } = req.body;
    
    if (!incidentId) {
      return res.status(400).json({
        success: false,
        error: 'incidentId required',
      });
    }

    if (approved) {
      await agentRuntime.grantApproval(incidentId);
    } else {
      await agentRuntime.denyApproval(incidentId);
    }

    res.json({
      success: true,
      message: `Approval ${approved ? 'granted' : 'denied'} for incident ${incidentId}`,
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: error.message,
    });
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
