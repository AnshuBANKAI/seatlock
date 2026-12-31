import { withTransaction } from './db';

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const HOLD_MINUTES = 5;

/**
 * Serializes concurrent requests on the seat row using SELECT ... FOR UPDATE.
 * Only requests targeting the exact same seat_id wait behind each other.
 */
export async function createHold(eventId: string, seatId: string, userId: string) {
  return withTransaction(async (client) => {
    // 1. Lock the seat row for the duration of this transaction
    const seatRes = await client.query(
      `SELECT id, label, tier, price_minor, status
       FROM seats
       WHERE id = $1 AND event_id = $2
       FOR UPDATE`,
      [seatId, eventId]
    );

    if (seatRes.rows.length === 0) {
      throw new HttpError(404, 'Seat not found for this event');
    }
    const seat = seatRes.rows[0];

    // 2. Re-check confirmed booking after acquiring lock
    const bookedRes = await client.query(
      `SELECT id FROM bookings
       WHERE event_id = $1 AND seat_id = $2 AND status = 'confirmed'
       LIMIT 1`,
      [eventId, seatId]
    );
    if (bookedRes.rows.length > 0) {
      throw new HttpError(409, `Seat ${seat.label} is already booked`);
    }

    // 3. Re-check active hold (point-of-use expires_at > now())
    const activeHoldRes = await client.query(
      `SELECT id, user_id, expires_at FROM holds
       WHERE seat_id = $1 AND released_at IS NULL AND expires_at > now()
       LIMIT 1`,
      [seatId]
    );
    if (activeHoldRes.rows.length > 0) {
      throw new HttpError(409, `Seat ${seat.label} is currently held by another user`);
    }

    // 4. Close any expired holds left behind on this seat
    await client.query(
      `UPDATE holds
       SET released_at = now()
       WHERE seat_id = $1 AND released_at IS NULL AND expires_at <= now()`,
      [seatId]
    );

    // 5. Create the 5-minute hold and update seat hint atomically
    const holdRes = await client.query(
      `INSERT INTO holds (seat_id, event_id, user_id, expires_at)
       VALUES ($1, $2, $3, now() + ($4 || ' minutes')::interval)
       RETURNING id, seat_id, event_id, user_id, expires_at`,
      [seatId, eventId, userId, HOLD_MINUTES]
    );

    await client.query(`UPDATE seats SET status = 'held' WHERE id = $1`, [seatId]);

    return {
      ...holdRes.rows[0],
      seat_label: seat.label,
      tier: seat.tier,
      price_minor: Number(seat.price_minor),
    };
  });
}

export async function releaseHold(holdId: string, userId: string) {
  return withTransaction(async (client) => {
    const holdRes = await client.query(
      `UPDATE holds
       SET released_at = now()
       WHERE id = $1 AND user_id = $2 AND released_at IS NULL
       RETURNING id, seat_id, event_id`,
      [holdId, userId]
    );

    if (holdRes.rows.length === 0) {
      throw new HttpError(404, 'Active hold not found');
    }

    const { seat_id, event_id } = holdRes.rows[0];
    // Lock seat before flipping status back to available
    await client.query(`SELECT id FROM seats WHERE id = $1 FOR UPDATE`, [seat_id]);

    const stillClaimed = await client.query(
      `SELECT 1 FROM bookings WHERE event_id = $1 AND seat_id = $2 AND status = 'confirmed'
       UNION ALL
       SELECT 1 FROM holds WHERE seat_id = $2 AND released_at IS NULL AND expires_at > now()
       LIMIT 1`,
      [event_id, seat_id]
    );

    if (stillClaimed.rows.length === 0) {
      await client.query(`UPDATE seats SET status = 'available' WHERE id = $1`, [seat_id]);
    }

    return { released: true, hold_id: holdId };
  });
}

export async function sweepExpiredHolds() {
  return withTransaction(async (client) => {
    const swept = await client.query(
      `UPDATE holds
       SET released_at = now()
       WHERE released_at IS NULL AND expires_at <= now()
       RETURNING seat_id`
    );

    if (swept.rows.length > 0) {
      const seatIds = [...new Set(swept.rows.map((r) => r.seat_id))];
      await client.query(
        `UPDATE seats s
         SET status = 'available'
         WHERE s.id = ANY($1::uuid[])
           AND s.status = 'held'
           AND NOT EXISTS (
             SELECT 1 FROM holds h
             WHERE h.seat_id = s.id AND h.released_at IS NULL AND h.expires_at > now()
           )
           AND NOT EXISTS (
             SELECT 1 FROM bookings b
             WHERE b.seat_id = s.id AND b.status = 'confirmed'
           )`,
        [seatIds]
      );
    }

    return { swept: swept.rows.length };
  });
}