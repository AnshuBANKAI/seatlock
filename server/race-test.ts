const API = 'http://localhost:4000';
const CONCURRENT_USERS = 50;

async function main() {
  const eventsRes = await fetch(`${API}/events`);
  const events = (await eventsRes.json()) as Array<{ id: string; name: string }>;
  const event = events[0];
  if (!event) throw new Error('No events found. Run db/seed.ts first.');

  const seatsRes = await fetch(`${API}/events/${event.id}/seats`);
  const seats = (await seatsRes.json()) as Array<{
    id: string;
    label: string;
    effective_status: string;
  }>;
  const target = seats.find((s) => s.effective_status === 'available');
  if (!target) throw new Error('No available seat found for test.');

  console.log(`Firing ${CONCURRENT_USERS} simultaneous hold requests for ${event.name} / seat ${target.label}...`);

  const requests = Array.from({ length: CONCURRENT_USERS }, (_, i) =>
    fetch(`${API}/events/${event.id}/holds`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': `racer-${i + 1}`,
      },
      body: JSON.stringify({ seat_id: target.id }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }))
  );

  const results = await Promise.all(requests);
  const winners = results.filter((r) => r.status === 201);
  const conflicts = results.filter((r) => r.status === 409);
  const others = results.filter((r) => r.status !== 201 && r.status !== 409);

  console.log(`Results -> 201 Created: ${winners.length}, 409 Conflict: ${conflicts.length}, Other: ${others.length}`);
  if (winners.length === 1 && conflicts.length === CONCURRENT_USERS - 1) {
    console.log('PASS: Exactly ONE user won the seat!');
  } else {
    console.error('FAIL: Unexpected result distribution!', others);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});