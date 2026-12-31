import crypto from 'node:crypto';
import { withTransaction } from './db';
import { HttpError } from './holds';

export function verifyWebhookSignature(
  rawBody: Buffer,
  signature: string | undefined,
  secret: string
): boolean {
  if (!signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(signature, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Creates a pending booking + payment row using Idempotency-Key.
 * Retrying with the same key returns the original booking instead of charging twice.
 */
export async function createBooking(
  holdId: string,
  userId: string,
  idempotencyKey: string
) {
  return withTransaction(async (client) => {
    // 1. Check idempotency key first
    const existing = await client.query(
      `SELECT p.id AS payment_id, p.status AS payment_status, p.amount_minor,
              b.id AS booking_id, b.event_id, b.seat_id, b.status AS booking_status
       FROM payments p
       JOIN bookings b ON b.id = p.booking_id
       WHERE p.idempotency_key = $1`,
      [idempotencyKey]
    );

    if (existing.rows.length > 0) {
      return { replay: true, data: existing.rows[0] };
    }

    // 2. Validate hold is still active (expires_at > now())
    const holdRes = await client.query(
      `SELECT h.id, h.event_id, h.seat_id, h.user_id, h.expires_at, h.released_at, s.price_minor, s.label
       FROM holds h
       JOIN seats s ON s.id = h.seat_id
       WHERE h.id = $1 AND h.user_id = $2
       FOR UPDATE OF s`,
      [holdId, userId]
    );

    if (holdRes.rows.length === 0) {
      throw new HttpError(404, 'Hold not found');
    }

    const hold = holdRes.rows[0];
    if (hold.released_at || new Date(hold.expires_at).getTime() <= Date.now()) {
      throw new HttpError(409, 'Hold expired before payment started. Please pick a seat again.');
    }

    // 3. Create pending booking & payment intent
    const bookingRes = await client.query(
      `INSERT INTO bookings (event_id, seat_id, user_id, status)
       VALUES ($1, $2, $3, 'pending')
       RETURNING id, event_id, seat_id, status`,
      [hold.event_id, hold.seat_id, userId]
    );
    const booking = bookingRes.rows[0];

    const paymentRes = await client.query(
      `INSERT INTO payments (booking_id, idempotency_key, amount_minor, status)
       VALUES ($1, $2, $3, 'pending')
       RETURNING id, status, amount_minor`,
      [booking.id, idempotencyKey, hold.price_minor]
    );
    const payment = paymentRes.rows[0];

    return {
      replay: false,
      data: {
        booking_id: booking.id,
        booking_status: booking.status,
        event_id: booking.event_id,
        seat_id: booking.seat_id,
        seat_label: hold.label,
        payment_id: payment.id,
        payment_status: payment.status,
        amount_minor: Number(payment.amount_minor),
      },
    };
  });
}

/**
 * Settles a booking when the payment webhook arrives.
 * Handles: duplicate provider_ref, failed payment, AND late payment after hold expiry.
 */
export async function handlePaymentWebhook(input: {
  bookingId: string;
  providerRef: string;
  outcome: 'succeeded' | 'failed';
}) {
  return withTransaction(async (client) => {
    // 1. Dedupe on provider_ref
    const seen = await client.query(
      `SELECT id FROM payments WHERE provider_ref = $1 LIMIT 1`,
      [input.providerRef]
    );
    if (seen.rows.length > 0) {
      return { duplicate: true };
    }

    const bkRes = await client.query(
      `SELECT b.id, b.event_id, b.seat_id, b.status, s.label
       FROM bookings b
       JOIN seats s ON s.id = b.seat_id
       WHERE b.id = $1
       FOR UPDATE OF s`,
      [input.bookingId]
    );

    if (bkRes.rows.length === 0) {
      throw new HttpError(404, 'Booking not found');
    }
    const booking = bkRes.rows[0];

    if (input.outcome !== 'succeeded') {
      await client.query(`UPDATE bookings SET status = 'failed' WHERE id = $1`, [booking.id]);
      await client.query(
        `UPDATE payments SET status = 'failed', provider_ref = $2 WHERE booking_id = $1`,
        [booking.id, input.providerRef]
      );
      return { status: 'failed' };
    }

    // 2. Late-webhook safety check: did someone else already confirm this seat?
    const conflict = await client.query(
      `SELECT id FROM bookings
       WHERE event_id = $1 AND seat_id = $2 AND status = 'confirmed' AND id <> $3
       LIMIT 1`,
      [booking.event_id, booking.seat_id, booking.id]
    );

    if (conflict.rows.length > 0) {
      await client.query(`UPDATE bookings SET status = 'needs_refund' WHERE id = $1`, [booking.id]);
      await client.query(
        `UPDATE payments SET status = 'needs_refund', provider_ref = $2 WHERE booking_id = $1`,
        [booking.id, input.providerRef]
      );
      await client.query(
        `INSERT INTO outbox (topic, payload) VALUES ('payment.refund_requested', $1::jsonb)`,
        [JSON.stringify({ booking_id: booking.id, seat: booking.label, provider_ref: input.providerRef })]
      );
      return { status: 'needs_refund' };
    }

    // 3. Confirm booking + mark payment settled + release holds + enqueue email
    await client.query(`UPDATE bookings SET status = 'confirmed' WHERE id = $1`, [booking.id]);
    await client.query(
      `UPDATE payments SET status = 'settled', provider_ref = $2 WHERE booking_id = $1`,
      [booking.id, input.providerRef]
    );
    await client.query(`UPDATE seats SET status = 'booked' WHERE id = $1`, [booking.seat_id]);
    await client.query(
      `UPDATE holds SET released_at = now() WHERE seat_id = $1 AND released_at IS NULL`,
      [booking.seat_id]
    );
    await client.query(
      `INSERT INTO outbox (topic, payload) VALUES ('booking.confirmed_email', $1::jsonb)`,
      [JSON.stringify({ booking_id: booking.id, seat: booking.label })]
    );

    return { status: 'confirmed' };
  });
}