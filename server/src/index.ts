import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import { z } from 'zod';
import { pool } from './db';
import { createHold, releaseHold, sweepExpiredHolds, HttpError } from './holds';
import { createBooking, handlePaymentWebhook, verifyWebhookSignature } from './bookings';

const app = express();
app.use(cors());

const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'dev_webhook_secret_change_later';

function getUserId(req: Request): string {
  const header = req.header('x-user-id');
  return header && header.trim().length > 0 ? header.trim() : 'user-demo';
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// Webhook route BEFORE express.json() so HMAC verifies raw bytes
app.post(
  '/payments/webhook',
  express.raw({ type: 'application/json' }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      const sig = req.header('x-webhook-signature');

      if (!verifyWebhookSignature(rawBody, sig, WEBHOOK_SECRET)) {
        res.status(401).json({ error: 'Invalid webhook signature' });
        return;
      }

      const payload = z
        .object({
          booking_id: z.string().uuid(),
          provider_ref: z.string().min(1),
          outcome: z.enum(['succeeded', 'failed']),
        })
        .parse(JSON.parse(rawBody.toString('utf8')));

      const result = await handlePaymentWebhook({
        bookingId: payload.booking_id,
        providerRef: payload.provider_ref,
        outcome: payload.outcome,
      });

      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

app.use(express.json());

app.get('/events', async (_req, res, next) => {
  try {
    const result = await pool.query(`
      SELECT e.id, e.name, e.venue, e.starts_at, e.sales_open_at,
             count(s.id)::int AS total_seats,
             count(s.id) FILTER (
               WHERE NOT EXISTS (
                 SELECT 1 FROM bookings b
                 WHERE b.event_id = e.id AND b.seat_id = s.id AND b.status = 'confirmed'
               )
               AND NOT EXISTS (
                 SELECT 1 FROM holds h
                 WHERE h.seat_id = s.id AND h.released_at IS NULL AND h.expires_at > now()
               )
             )::int AS available_seats
      FROM events e
      LEFT JOIN seats s ON s.event_id = e.id
      GROUP BY e.id
      ORDER BY e.starts_at ASC
    `);
    res.json(result.rows);
  } catch (err) {
    next(err);
  }
});

app.get('/events/:id/seats', async (req, res, next) => {
  try {
    const eventId = z.string().uuid().parse(req.params.id);
    const userId = getUserId(req);

    const result = await pool.query(
      `SELECT s.id, s.event_id, s.label, s.tier, s.price_minor,
              CASE
                WHEN EXISTS (
                  SELECT 1 FROM bookings b
                  WHERE b.event_id = s.event_id AND b.seat_id = s.id AND b.status = 'confirmed'
                ) THEN 'booked'
                WHEN h.id IS NOT NULL AND h.user_id = $2 THEN 'held-you'
                WHEN h.id IS NOT NULL THEN 'held-other'
                ELSE 'available'
              END AS effective_status,
              h.id AS hold_id,
              h.expires_at AS hold_expires_at
       FROM seats s
       LEFT JOIN LATERAL (
         SELECT id, user_id, expires_at
         FROM holds
         WHERE seat_id = s.id AND released_at IS NULL AND expires_at > now()
         ORDER BY created_at DESC
         LIMIT 1
       ) h ON true
       WHERE s.event_id = $1
       ORDER BY s.label ASC`,
      [eventId, userId]
    );

    res.json(result.rows.map((r) => ({ ...r, price_minor: Number(r.price_minor) })));
  } catch (err) {
    next(err);
  }
});

app.post('/events/:id/holds', async (req, res, next) => {
  try {
    const eventId = z.string().uuid().parse(req.params.id);
    const { seat_id } = z.object({ seat_id: z.string().uuid() }).parse(req.body);
    const userId = getUserId(req);

    const hold = await createHold(eventId, seat_id, userId);
    res.status(201).json(hold);
  } catch (err) {
    next(err);
  }
});

app.delete('/holds/:id', async (req, res, next) => {
  try {
    const holdId = z.string().uuid().parse(req.params.id);
    const userId = getUserId(req);

    const result = await releaseHold(holdId, userId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/bookings', async (req, res, next) => {
  try {
    const idempotencyKey = req.header('Idempotency-Key');
    if (!idempotencyKey || idempotencyKey.trim().length < 8) {
      throw new HttpError(400, 'Idempotency-Key header is required');
    }

    const { hold_id } = z.object({ hold_id: z.string().uuid() }).parse(req.body);
    const userId = getUserId(req);

    const result = await createBooking(hold_id, userId, idempotencyKey.trim());
    res.status(result.replay ? 200 : 201).json(result);
  } catch (err) {
    next(err);
  }
});

app.get('/bookings', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const result = await pool.query(
      `SELECT b.id, b.event_id, b.seat_id, b.status, b.created_at,
              e.name AS event_name, e.venue, e.starts_at,
              s.label AS seat_label, s.tier,
              p.idempotency_key, p.provider_ref, p.amount_minor, p.status AS payment_status
       FROM bookings b
       JOIN events e ON e.id = b.event_id
       JOIN seats s ON s.id = b.seat_id
       LEFT JOIN payments p ON p.booking_id = b.id
       WHERE b.user_id = $1
       ORDER BY b.created_at DESC`,
      [userId]
    );
    res.json(result.rows.map((r) => ({ ...r, amount_minor: r.amount_minor ? Number(r.amount_minor) : null })));
  } catch (err) {
    next(err);
  }
});

app.post('/internal/sweep', async (_req, res, next) => {
  try {
    const result = await sweepExpiredHolds();
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.get('/lab/tables', async (_req, res, next) => {
  try {
    const [holds, bookings, payments, outbox] = await Promise.all([
      pool.query('SELECT * FROM holds ORDER BY created_at DESC LIMIT 20'),
      pool.query('SELECT * FROM bookings ORDER BY created_at DESC LIMIT 20'),
      pool.query('SELECT * FROM payments ORDER BY created_at DESC LIMIT 20'),
      pool.query('SELECT * FROM outbox ORDER BY created_at DESC LIMIT 20'),
    ]);
    res.json({
      holds: holds.rows,
      bookings: bookings.rows,
      payments: payments.rows,
      outbox: outbox.rows,
    });
  } catch (err) {
    next(err);
  }
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({ error: 'Invalid request payload', details: err.issues });
    return;
  }
  const pgErr = err as { code?: string };
  if (pgErr?.code === '23505') {
    res.status(409).json({ error: 'Conflict: resource already claimed' });
    return;
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = Number(process.env.PORT) || 4000;
app.listen(PORT, () => {
  console.log(`SeatLock API running on http://localhost:${PORT}`);
});

setInterval(() => {
  sweepExpiredHolds().catch((err) => console.error('Sweeper error:', err));
}, 60_000);