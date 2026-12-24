CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id VARCHAR(255) PRIMARY KEY,
  event_type VARCHAR(255) NOT NULL,
  status VARCHAR(20) NOT NULL CHECK (status IN ('processing', 'processed')),
  received_at TIMESTAMP NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMP
);
