-- MARK operational schema. Safe to apply repeatedly.
CREATE TABLE IF NOT EXISTS incidents (
  id VARCHAR(255) PRIMARY KEY,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  title VARCHAR(1024) NOT NULL,
  description TEXT NOT NULL,
  severity VARCHAR(20) NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  status VARCHAR(20) NOT NULL CHECK (status IN ('open', 'investigating', 'resolved', 'escalated')),
  trigger_event VARCHAR(255) NOT NULL,
  trigger_event_id VARCHAR(255) NOT NULL,
  correlation_id VARCHAR(255) NOT NULL,
  assigned_agent VARCHAR(255) NOT NULL,
  tags JSONB DEFAULT '[]',
  context JSONB DEFAULT '{}',
  investigation JSONB,
  resolved_at TIMESTAMP,
  resolution JSONB,
  ai_analysis JSONB
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_incident_trigger_event_id ON incidents(trigger_event_id);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status);
CREATE INDEX IF NOT EXISTS idx_incidents_assigned_agent ON incidents(assigned_agent);
CREATE INDEX IF NOT EXISTS idx_incidents_correlation_id ON incidents(correlation_id);
CREATE INDEX IF NOT EXISTS idx_incidents_created_at ON incidents(created_at);

CREATE TABLE IF NOT EXISTS incident_actions (
  id SERIAL PRIMARY KEY,
  incident_id VARCHAR(255) NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  timestamp TIMESTAMP NOT NULL,
  agent VARCHAR(255) NOT NULL,
  action VARCHAR(255) NOT NULL,
  tool VARCHAR(255) NOT NULL,
  args JSONB DEFAULT '{}',
  result VARCHAR(20) NOT NULL CHECK (result IN ('success', 'failure')),
  details TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_incident_actions_incident_id ON incident_actions(incident_id);
CREATE INDEX IF NOT EXISTS idx_incident_actions_timestamp ON incident_actions(timestamp);

CREATE TABLE IF NOT EXISTS event_log (
  id VARCHAR(255) PRIMARY KEY,
  timestamp TIMESTAMP NOT NULL,
  source VARCHAR(100) NOT NULL,
  type VARCHAR(255) NOT NULL,
  severity VARCHAR(20) NOT NULL,
  correlation_id VARCHAR(255),
  data JSONB DEFAULT '{}',
  processing_status VARCHAR(20) NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  processed_at TIMESTAMP,
  processing_started_at TIMESTAMP
);
ALTER TABLE event_log ADD COLUMN IF NOT EXISTS processing_status VARCHAR(20) NOT NULL DEFAULT 'pending';
ALTER TABLE event_log ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE event_log ADD COLUMN IF NOT EXISTS last_error TEXT;
ALTER TABLE event_log ADD COLUMN IF NOT EXISTS processed_at TIMESTAMP;
ALTER TABLE event_log ADD COLUMN IF NOT EXISTS processing_started_at TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_event_log_type ON event_log(type);
CREATE INDEX IF NOT EXISTS idx_event_log_timestamp ON event_log(timestamp);
CREATE INDEX IF NOT EXISTS idx_event_log_correlation_id ON event_log(correlation_id);

CREATE TABLE IF NOT EXISTS approval_requests (
  id VARCHAR(255) PRIMARY KEY,
  incident_id VARCHAR(255) NOT NULL REFERENCES incidents(id),
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  action VARCHAR(1024) NOT NULL,
  reason TEXT NOT NULL,
  approved BOOLEAN,
  approved_at TIMESTAMP
);
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'pending';
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS payload JSONB NOT NULL DEFAULT '{}';
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS token_hash CHAR(64);
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS token_expires_at TIMESTAMP;
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS outcome JSONB;
UPDATE approval_requests SET status = CASE WHEN approved IS TRUE THEN 'approved' WHEN approved IS FALSE THEN 'denied' ELSE 'pending' END
WHERE status = 'pending' AND approved IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_approval_requests_incident_id ON approval_requests(incident_id);
CREATE INDEX IF NOT EXISTS idx_approval_requests_approved ON approval_requests(approved);
CREATE INDEX IF NOT EXISTS idx_approval_requests_status ON approval_requests(status);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id VARCHAR(255) PRIMARY KEY,
  event_type VARCHAR(255) NOT NULL,
  status VARCHAR(20) NOT NULL CHECK (status IN ('processing', 'processed')),
  received_at TIMESTAMP NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMP
);
