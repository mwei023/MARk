import { getPool } from '../db/postgres';

export type DeliveryClaim = 'claimed' | 'processing' | 'processed';

export interface WebhookDeliveryStore {
  claim(deliveryId: string, eventType: string): Promise<DeliveryClaim>;
  markProcessed(deliveryId: string): Promise<void>;
  release(deliveryId: string): Promise<void>;
}

export class PostgresWebhookDeliveryStore implements WebhookDeliveryStore {
  async claim(deliveryId: string, eventType: string): Promise<DeliveryClaim> {
    const pool = getPool();
    const inserted = await pool.query(
      `INSERT INTO webhook_deliveries (delivery_id, event_type, status)
       VALUES ($1, $2, 'processing')
       ON CONFLICT (delivery_id) DO NOTHING
       RETURNING delivery_id`,
      [deliveryId, eventType]
    );
    if (inserted.rowCount === 1) return 'claimed';

    const existing = await pool.query(
      'SELECT status FROM webhook_deliveries WHERE delivery_id = $1',
      [deliveryId]
    );
    if (existing.rows[0]?.status === 'processed') return 'processed';
    return 'processing';
  }

  async markProcessed(deliveryId: string): Promise<void> {
    await getPool().query(
      `UPDATE webhook_deliveries SET status = 'processed', processed_at = NOW()
       WHERE delivery_id = $1 AND status = 'processing'`,
      [deliveryId]
    );
  }

  async release(deliveryId: string): Promise<void> {
    await getPool().query(
      "DELETE FROM webhook_deliveries WHERE delivery_id = $1 AND status = 'processing'",
      [deliveryId]
    );
  }
}
