import dotenv from 'dotenv';
import { Event } from '../src/core/events';
import { getPool, shutdown } from '../src/db/postgres';
import { incidentStore } from '../src/core/incident';
import { GitAgent } from '../src/agents/git-agent';
import { repositoryRegistry } from '../src/repositories/registry';

async function replay(): Promise<void> {
  dotenv.config({ path: '.env', quiet: true });
  const fullName = process.argv[2];
  const runId = process.argv[3];
  const repoMatch = String(fullName ?? '').match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!repoMatch || !runId || !/^\d+$/.test(runId)) throw new Error('Usage: npm run replay-workflow -- <owner/repo> <failed-run-id>');
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN is required');

  let configured: Record<string, string>;
  try { configured = JSON.parse(process.env.MARK_REPOSITORIES ?? '{}'); }
  catch { throw new Error('MARK_REPOSITORIES must be a JSON object mapping owner/repo to absolute local paths'); }
  for (const [fullName, localPath] of Object.entries(configured)) repositoryRegistry.registerLocal(fullName, localPath);

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const response = await fetch(`https://api.github.com/repos/${repoMatch[1]}/${repoMatch[2]}/actions/runs/${runId}`, {
    headers, signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`GitHub workflow run lookup failed (${response.status})`);
  const run = await response.json() as {
    id: number; name: string; status: string; conclusion: string | null; head_sha: string;
    head_branch: string; created_at: string; updated_at: string; repository: { full_name: string };
  };
  if (run.repository.full_name.toLowerCase() !== fullName.toLowerCase()) throw new Error('Run belongs to an unexpected repository');
  if (run.status !== 'completed' || !['failure', 'timed_out'].includes(run.conclusion ?? '')) {
    throw new Error(`Run is not a completed failure (status=${run.status}, conclusion=${run.conclusion})`);
  }
  if (!repositoryRegistry.resolve(run.repository.full_name)) {
    throw new Error(`Repository ${run.repository.full_name} is not allowlisted in MARK_REPOSITORIES`);
  }

  const event: Event = {
    id: `GH-WORKFLOW-${run.repository.full_name}-${run.id}`,
    timestamp: new Date(run.updated_at || run.created_at),
    source: 'github',
    type: 'github.workflow.failed',
    severity: 'warning',
    correlationId: run.repository.full_name,
    data: {
      repository: run.repository.full_name,
      workflowName: run.name,
      commit: run.head_sha,
      branch: run.head_branch,
      runId: String(run.id),
      conclusion: run.conclusion,
      jobsUrl: `https://api.github.com/repos/${repoMatch[1]}/${repoMatch[2]}/actions/runs/${run.id}/jobs`,
    },
  } as Event;

  await incidentStore.recordEvent(event);
  if (await incidentStore.startEvent(event.id)) {
    try {
      await new GitAgent().handle(event);
      await incidentStore.finishEvent(event.id);
    } catch (error) {
      await incidentStore.retryEvent(event.id, error);
      throw error;
    }
  }

  const incidentResult = await getPool().query(
    'SELECT id, status FROM incidents WHERE trigger_event_id = $1', [event.id],
  );
  if (!incidentResult.rows[0]) throw new Error('MARK did not persist an incident for the workflow run');
  const actions = await getPool().query(
    'SELECT action, result, details FROM incident_actions WHERE incident_id = $1 ORDER BY timestamp',
    [incidentResult.rows[0].id],
  );
  const diagnosis = [...actions.rows].reverse().find((action: { action: string }) => action.action === 'classify_failure');
  console.log(JSON.stringify({
    runId: run.id,
    conclusion: run.conclusion,
    incidentId: incidentResult.rows[0].id,
    incidentStatus: incidentResult.rows[0].status,
    diagnosis: diagnosis?.details ?? 'not recorded',
    actions: actions.rows.map((action: { action: string; result: string }) => ({ action: action.action, result: action.result })),
  }, null, 2));
}

replay().catch(error => {
  console.error(`Workflow replay failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}).finally(shutdown);
