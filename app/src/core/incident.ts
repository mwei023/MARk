/**
 * Incident Model: Tracks operational problems and their resolution.
 * Replaces conversation history - focuses on what happened, what was tried, outcome.
 */

import { getPool } from '../db/postgres';
import { Event } from './events';

export type IncidentSeverity = 'low' | 'medium' | 'high' | 'critical';
export type IncidentStatus = 'open' | 'investigating' | 'resolved' | 'escalated';

export interface IncidentAction {
  timestamp: Date;
  agent: string; // Which agent took the action
  action: string; // What was done
  tool: string; // Which tool was used
  args?: Record<string, any>;
  result: 'success' | 'failure';
  details: string;
}

export interface ApprovalRequest {
  id: string;
  incidentId: string;
  createdAt: Date;
  action: string;
  reason: string;
  approved: boolean | null;
  approvedAt: Date | null;
  status: 'pending' | 'approved' | 'denied' | 'completed' | 'failed';
  payload: Record<string, unknown>;
  tokenHash: string | null;
  tokenExpiresAt: Date | null;
  outcome: Record<string, unknown> | null;
}

export interface Incident {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  
  // Core
  title: string;
  description: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  
  // Trigger
  triggerEvent: string; // Event type that triggered this
  triggerEventId: string; // Event ID
  correlationId: string; // Links all related events
  
  // Assignment
  assignedAgent: string; // Which agent is handling this
  tags: string[]; // Category tags: 'build-failure', 'deployment', 'health', etc
  
  // Context
  context: {
    repository?: string;
    branch?: string;
    commit?: string;
    environment?: string;
    service?: string;
    [key: string]: any;
  };
  
  // Investigation
  investigation?: {
    findings: string[];
    hypothesis?: string;
    bloomingConfidence?: number; // 0-1: how confident are we?
  };
  
  // Actions taken
  actions: IncidentAction[];
  
  // Resolution
  resolvedAt?: Date;
  resolution?: {
    action: string;
    success: boolean;
    details: string;
  };
  
  // LLM reasoning (if invoked)
  aiAnalysis?: {
    invokedAt: Date;
    prompt: string;
    response: string;
    modelUsed: string;
  };
  /** True when this trigger already had a durable incident. */
  duplicate?: boolean;
}

/**
 * Incident Store: Persistent storage and retrieval
 */
export class IncidentStore {
  async recordEvent(event: Event): Promise<void> {
    await getPool().query(`
      INSERT INTO event_log (id, timestamp, source, type, severity, correlation_id, data)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (id) DO NOTHING
    `, [event.id, event.timestamp, event.source, event.type, event.severity, event.correlationId ?? null, JSON.stringify(event.data)]);
  }

  async startEvent(eventId: string): Promise<boolean> {
    const result = await getPool().query(`
      UPDATE event_log SET processing_status = 'processing', attempts = attempts + 1,
        processing_started_at = NOW(), last_error = NULL
      WHERE id = $1 AND processing_status IN ('pending', 'retry') AND attempts < 5
      RETURNING id
    `, [eventId]);
    return result.rowCount === 1;
  }

  async finishEvent(eventId: string): Promise<void> {
    await getPool().query(`
      UPDATE event_log SET processing_status = 'processed', processed_at = NOW(),
        processing_started_at = NULL, last_error = NULL WHERE id = $1
    `, [eventId]);
  }

  async retryEvent(eventId: string, error: unknown): Promise<void> {
    const detail = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    await getPool().query(`
      UPDATE event_log SET processing_status = CASE WHEN attempts >= 5 THEN 'dead' ELSE 'retry' END,
        last_error = $2, processing_started_at = NULL WHERE id = $1
    `, [eventId, detail]);
  }

  async getPendingEvents(limit = 25): Promise<Event[]> {
    const result = await getPool().query(`
      SELECT id, timestamp, source, type, severity, correlation_id, data FROM event_log
      WHERE processing_status IN ('pending', 'retry') AND attempts < 5
      ORDER BY timestamp ASC LIMIT $1
    `, [limit]);
    return result.rows.map(row => ({
      id: row.id, timestamp: row.timestamp, source: row.source, type: row.type,
      severity: row.severity, correlationId: row.correlation_id, data: row.data,
    } as Event));
  }

  async recoverInterruptedEvents(): Promise<void> {
    await getPool().query(`
      UPDATE event_log SET processing_status = 'retry', last_error = 'Worker restarted during processing',
        processing_started_at = NULL WHERE processing_status = 'processing'
    `);
  }

  async createIncident(incident: Omit<Incident, 'id' | 'createdAt' | 'updatedAt' | 'actions'>): Promise<Incident> {
    const pool = getPool();
    const id = `INC-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date();

    const inserted = await pool.query(`
      INSERT INTO incidents (
        id, created_at, updated_at, title, description, severity, status,
        trigger_event, trigger_event_id, correlation_id, assigned_agent,
        tags, context
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      ON CONFLICT (trigger_event_id) DO NOTHING
      RETURNING id
    `, [
      id, now, now, incident.title, incident.description, incident.severity,
      incident.status, incident.triggerEvent, incident.triggerEventId,
      incident.correlationId, incident.assignedAgent,
      JSON.stringify(incident.tags), JSON.stringify(incident.context),
    ]);

    if (inserted.rowCount === 0) {
      const existing = await pool.query('SELECT id FROM incidents WHERE trigger_event_id = $1', [incident.triggerEventId]);
      if (!existing.rows[0]) throw new Error('Incident deduplication conflict could not be resolved');
      const durableIncident = await this.getIncident(existing.rows[0].id);
      if (!durableIncident) throw new Error('Existing incident disappeared during deduplication');
      return { ...durableIncident, duplicate: true };
    }

    return {
      id,
      createdAt: now,
      updatedAt: now,
      actions: [],
      ...incident,
    };
  }

  async getIncident(id: string): Promise<Incident | null> {
    const pool = getPool();
    const result = await pool.query('SELECT * FROM incidents WHERE id = $1', [id]);
    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    const actions = await this.getActions(id);

    return {
      id: row.id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      title: row.title,
      description: row.description,
      severity: row.severity,
      status: row.status,
      triggerEvent: row.trigger_event,
      triggerEventId: row.trigger_event_id,
      correlationId: row.correlation_id,
      assignedAgent: row.assigned_agent,
      tags: row.tags,
      context: row.context,
      investigation: row.investigation,
      actions,
      resolvedAt: row.resolved_at,
      resolution: row.resolution,
      aiAnalysis: row.ai_analysis,
    };
  }

  async getTriggerEvent(incidentId: string): Promise<Event | null> {
    const result = await getPool().query(`
      SELECT e.id, e.timestamp, e.source, e.type, e.severity, e.correlation_id, e.data
      FROM event_log e JOIN incidents i ON i.trigger_event_id = e.id WHERE i.id = $1
    `, [incidentId]);
    const row = result.rows[0];
    return row ? { id: row.id, timestamp: row.timestamp, source: row.source, type: row.type,
      severity: row.severity, correlationId: row.correlation_id, data: row.data } as Event : null;
  }

  async hasApprovalForIncident(incidentId: string): Promise<boolean> {
    const result = await getPool().query('SELECT 1 FROM approval_requests WHERE incident_id = $1 LIMIT 1', [incidentId]);
    return result.rowCount === 1;
  }

  async getRecentEvents(limit = 50): Promise<Array<Record<string, unknown>>> {
    const result = await getPool().query(`
      SELECT id, timestamp, source, type, severity, correlation_id,
        data->>'repository' AS repository, data->>'workflowName' AS workflow_name,
        data->>'branch' AS branch, data->>'commit' AS commit,
        data->>'runId' AS run_id, data->>'conclusion' AS conclusion,
        processing_status, attempts
      FROM event_log ORDER BY timestamp DESC LIMIT $1
    `, [Math.min(Math.max(limit, 1), 100)]);
    return result.rows.map(row => ({ id: row.id, timestamp: row.timestamp, source: row.source,
      type: row.type, severity: row.severity, correlationId: row.correlation_id,
      repository: row.repository, workflowName: row.workflow_name, branch: row.branch,
      commit: row.commit, runId: row.run_id, conclusion: row.conclusion,
      processingStatus: row.processing_status, attempts: row.attempts }));
  }

  async addAction(incidentId: string, action: IncidentAction): Promise<void> {
    const pool = getPool();
    await pool.query(`
      INSERT INTO incident_actions (incident_id, timestamp, agent, action, tool, args, result, details)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [
      incidentId,
      action.timestamp,
      action.agent,
      action.action,
      action.tool,
      JSON.stringify(action.args || {}),
      action.result,
      action.details,
    ]);

    // Update incident updated_at
    await pool.query('UPDATE incidents SET updated_at = NOW() WHERE id = $1', [incidentId]);
  }

  async createApprovalRequest(input: {
    id: string;
    incidentId: string;
    action: string;
    reason: string;
    payload: Record<string, unknown>;
    tokenHash: string | null;
    tokenExpiresAt: Date | null;
    autoApproved?: boolean;
  }): Promise<ApprovalRequest> {
    const result = await getPool().query(`
      INSERT INTO approval_requests (id, incident_id, action, reason, approved, approved_at, status, payload, token_hash, token_expires_at)
      VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 THEN NOW() ELSE NULL END,
        CASE WHEN $5 THEN 'approved' ELSE 'pending' END, $6, $7, $8)
      RETURNING *
    `, [input.id, input.incidentId, input.action, input.reason, input.autoApproved ?? false,
      JSON.stringify(input.payload), input.tokenHash, input.tokenExpiresAt]);
    return this.mapApprovalRequest(result.rows[0]);
  }

  async getApprovalRequest(id: string): Promise<ApprovalRequest | null> {
    const result = await getPool().query('SELECT * FROM approval_requests WHERE id = $1', [id]);
    return result.rows[0] ? this.mapApprovalRequest(result.rows[0]) : null;
  }

  async findApprovalByMergeCommit(repository: string, commit: string): Promise<ApprovalRequest | null> {
    const result = await getPool().query(`
      SELECT ar.* FROM approval_requests ar
      JOIN incidents i ON i.id = ar.incident_id
      WHERE lower((ar.payload->>'owner') || '/' || (ar.payload->>'repository')) = lower($1)
        AND ar.outcome->'pullRequest'->>'mergeCommit' = $2
      ORDER BY ar.created_at DESC LIMIT 1
    `, [repository, commit]);
    return result.rows[0] ? this.mapApprovalRequest(result.rows[0]) : null;
  }

  async getPendingApprovalRequests(): Promise<ApprovalRequest[]> {
    const result = await getPool().query("SELECT * FROM approval_requests WHERE status = 'pending' ORDER BY created_at ASC");
    return result.rows.map(row => this.mapApprovalRequest(row));
  }

  async setApprovalToken(id: string, tokenHash: string, tokenExpiresAt: Date): Promise<boolean> {
    const result = await getPool().query(`
      UPDATE approval_requests SET token_hash = $2, token_expires_at = $3
      WHERE id = $1 AND status = 'pending' AND approved IS NULL
      RETURNING id
    `, [id, tokenHash, tokenExpiresAt]);
    return result.rowCount === 1;
  }

  async decideApprovalRequest(id: string, tokenHash: string, approved: boolean): Promise<ApprovalRequest | null> {
    const status = approved ? 'approved' : 'denied';
    const result = await getPool().query(`
      UPDATE approval_requests
      SET approved = $3, approved_at = NOW(), status = $4, token_hash = NULL
      WHERE id = $1 AND token_hash = $2 AND token_expires_at > NOW() AND status = 'pending' AND approved IS NULL
      RETURNING *
    `, [id, tokenHash, approved, status]);
    return result.rows[0] ? this.mapApprovalRequest(result.rows[0]) : null;
  }

  async finishApprovalRequest(id: string, status: 'completed' | 'failed', outcome: Record<string, unknown>): Promise<void> {
    await getPool().query(`
      UPDATE approval_requests SET status = $2, outcome = COALESCE(outcome, '{}'::jsonb) || $3::jsonb
      WHERE id = $1 AND status = 'approved'
    `, [id, status, JSON.stringify(outcome)]);
  }

  async mergeApprovalOutcome(id: string, update: Record<string, unknown>): Promise<void> {
    await getPool().query(`
      UPDATE approval_requests SET outcome = COALESCE(outcome, '{}'::jsonb) || $2::jsonb
      WHERE id = $1
    `, [id, JSON.stringify(update)]);
  }

  async appendApprovalVerification(id: string, verification: Record<string, unknown>): Promise<void> {
    await getPool().query(`
      UPDATE approval_requests
      SET outcome = COALESCE(outcome, '{}'::jsonb) || jsonb_build_object(
        'verification', $2::jsonb,
        'verificationRuns', COALESCE(outcome->'verificationRuns', '[]'::jsonb) || jsonb_build_array($2::jsonb)
      )
      WHERE id = $1
    `, [id, JSON.stringify(verification)]);
  }

  async getOutcomeMetrics(): Promise<Record<string, unknown>> {
    const pool = getPool();
    const incidents = await pool.query(`
      WITH diagnosis AS (
        SELECT incident_id, MIN(timestamp) AS diagnosed_at
        FROM incident_actions WHERE action = 'classify_failure' GROUP BY incident_id
      ), human_actions AS (
        SELECT DISTINCT incident_id FROM incident_actions WHERE agent = 'user'
      )
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE i.status = 'resolved')::int AS resolved,
        COUNT(*) FILTER (WHERE i.status = 'escalated')::int AS escalated,
        COUNT(*) FILTER (WHERE i.resolution->>'success' = 'true')::int AS successful_resolutions,
        COUNT(*) FILTER (WHERE h.incident_id IS NOT NULL)::int AS human_intervention_incidents,
        AVG(EXTRACT(EPOCH FROM (e.timestamp - NULLIF(e.data->>'runCreatedAt', '')::timestamptz)))
          FILTER (WHERE e.type = 'github.workflow.failed' AND e.data->>'runCreatedAt' IS NOT NULL) AS average_detection_seconds,
        AVG(EXTRACT(EPOCH FROM (d.diagnosed_at - i.created_at))) FILTER (WHERE d.diagnosed_at IS NOT NULL) AS average_diagnosis_seconds
      FROM incidents i
      LEFT JOIN event_log e ON e.id = i.trigger_event_id
      LEFT JOIN diagnosis d ON d.incident_id = i.id
      LEFT JOIN human_actions h ON h.incident_id = i.id
    `);
    const proposals = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE approved IS TRUE)::int AS approved,
        COUNT(*) FILTER (WHERE status = 'denied')::int AS denied,
        COUNT(*) FILTER (WHERE outcome->'pullRequest' ? 'number')::int AS pull_requests_created,
        COUNT(*) FILTER (WHERE outcome->'verification'->>'conclusion' = 'success')::int AS pull_requests_ci_verified,
        COUNT(*) FILTER (WHERE outcome->'pullRequest'->>'state' = 'merged')::int AS pull_requests_merged
      FROM approval_requests
    `);
    const i = incidents.rows[0];
    const p = proposals.rows[0];
    const total = Number(i.total);
    const resolved = Number(i.resolved);
    return {
      incidents: {
        total,
        resolved,
        escalated: Number(i.escalated),
        successfulResolutions: Number(i.successful_resolutions),
        resolutionSuccessRate: resolved ? Number(i.successful_resolutions) / resolved : null,
        averageDetectionSeconds: i.average_detection_seconds === null ? null : Number(i.average_detection_seconds),
        averageDiagnosisSeconds: i.average_diagnosis_seconds === null ? null : Number(i.average_diagnosis_seconds),
        humanInterventionRate: total ? Number(i.human_intervention_incidents) / total : null,
      },
      fixes: {
        proposals: Number(p.total),
        approved: Number(p.approved),
        denied: Number(p.denied),
        pullRequestsCreated: Number(p.pull_requests_created),
        pullRequestsCiVerified: Number(p.pull_requests_ci_verified),
        pullRequestsMerged: Number(p.pull_requests_merged),
      },
      generatedAt: new Date().toISOString(),
    };
  }

  private mapApprovalRequest(row: any): ApprovalRequest {
    return {
      id: row.id,
      incidentId: row.incident_id,
      createdAt: row.created_at,
      action: row.action,
      reason: row.reason,
      approved: row.approved,
      approvedAt: row.approved_at,
      status: row.status,
      payload: row.payload,
      tokenHash: row.token_hash,
      tokenExpiresAt: row.token_expires_at,
      outcome: row.outcome,
    };
  }

  async updateStatus(incidentId: string, status: IncidentStatus): Promise<void> {
    const pool = getPool();
    await pool.query('UPDATE incidents SET status = $1, updated_at = NOW() WHERE id = $2', [status, incidentId]);
  }

  async resolveIncident(incidentId: string, resolution: Incident['resolution']): Promise<void> {
    const pool = getPool();
    await pool.query(
      `UPDATE incidents SET status = 'resolved', resolved_at = NOW(), resolution = $1, updated_at = NOW() WHERE id = $2`,
      [JSON.stringify(resolution), incidentId]
    );
  }

  private async getActions(incidentId: string): Promise<IncidentAction[]> {
    const pool = getPool();
    const result = await pool.query(
      'SELECT * FROM incident_actions WHERE incident_id = $1 ORDER BY timestamp ASC',
      [incidentId]
    );
    return result.rows.map(row => ({
      timestamp: row.timestamp,
      agent: row.agent,
      action: row.action,
      tool: row.tool,
      args: row.args,
      result: row.result,
      details: row.details,
    }));
  }

  async getOpenIncidents(): Promise<Incident[]> {
    const pool = getPool();
    const result = await pool.query(`
      SELECT * FROM incidents WHERE status != 'resolved' ORDER BY created_at DESC
    `);
    
    const incidents: Incident[] = [];
    for (const row of result.rows) {
      const actions = await this.getActions(row.id);
      incidents.push({
        id: row.id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        title: row.title,
        description: row.description,
        severity: row.severity,
        status: row.status,
        triggerEvent: row.trigger_event,
        triggerEventId: row.trigger_event_id,
        correlationId: row.correlation_id,
        assignedAgent: row.assigned_agent,
        tags: row.tags,
        context: row.context,
        investigation: row.investigation,
        actions,
        resolvedAt: row.resolved_at,
        resolution: row.resolution,
      });
    }
    return incidents;
  }
}

export const incidentStore = new IncidentStore();
