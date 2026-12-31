import 'dotenv/config';
import { pool, withTransaction } from '../src/db';

const EVENTS = [
  {
    name: 'Synthwave Night Live',
    venue: 'Indiranagar Dome, Bengaluru',
    starts_at: '2027-01-16T14:30:00Z',
  },
  {
    name: 'Systems & Scale Summit',
    venue: 'BKC Convention Hall, Mumbai',
    starts_at: '2027-01-24T04:30:00Z',
  },
  {
    name: 'Late Night Stand-Up',
    venue: 'Habitat Studio, Delhi',
    starts_at: '2027-01-29T16:00:00Z',
  },
];

const ROWS = [
  { letter: 'A', tier: 'VIP', priceMinor: 150000 },
  { letter: 'B', tier: 'VIP', priceMinor: 150000 },
  { letter: 'C', tier: 'Standard', priceMinor: 90000 },
  { letter: 'D', tier: 'Standard', priceMinor: 90000 },
  { letter: 'E', tier: 'Balcony', priceMinor: 50000 },
  { letter: 'F', tier: 'Balcony', priceMinor: 50000 },
];

async function seed() {
  await withTransaction(async (client) => {
    for (const ev of EVENTS) {
      const existing = await client.query(
        'SELECT id FROM events WHERE name = $1 LIMIT 1',
        [ev.name]
      );

      let eventId: string;
      if (existing.rows.length > 0) {
        eventId = existing.rows[0].id;
      } else {
        const inserted = await client.query(
          `INSERT INTO events (name, venue, starts_at)
           VALUES ($1, $2, $3)
           RETURNING id`,
          [ev.name, ev.venue, ev.starts_at]
        );
        eventId = inserted.rows[0].id;
      }

      for (const row of ROWS) {
        for (let col = 1; col <= 8; col++) {
          const label = `${row.letter}-${col}`;
          await client.query(
            `INSERT INTO seats (event_id, label, tier, price_minor)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (event_id, label) DO NOTHING`,
            [eventId, label, row.tier, row.priceMinor]
          );
        }
      }
    }
  });

  console.log('Seed complete: 3 events × 48 seats ready.');
}

seed()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());