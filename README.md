# SeatLock — Race-Condition-Proof Event Booking App

Hundreds of users clicking the same seat at the exact same millisecond, payments that time out and get retried, and one hard requirement: **exactly one confirmed booking can exist for any seat.**

SeatLock is a full-stack event booking app built with **React + TypeScript + Express + PostgreSQL** where correctness is enforced at the database layer—never in application memory.

<!-- Replace with your deployed URLs once live -->

- **Live Demo:** `<your-vercel-url>`
- **API:** `<your-render-url>`

---

## Architecture Summary

SeatLock uses a **two-phase Hold → Confirm** workflow with PostgreSQL as the single source of truth:

1. **Row-level locking (`SELECT ... FOR UPDATE`):** Every hold request starts a transaction and locks only the target seat row (`WHERE id = $1 FOR UPDATE`). Concurrent requests for the same seat queue behind the first; the rest of the venue is unaffected.
2. **Database constraint as the final referee:** A partial unique index makes double-booking physically impossible, even if application code has a bug:
   ```sql
   CREATE UNIQUE INDEX one_booking_per_seat
     ON bookings(event_id, seat_id)
     WHERE status = 'confirmed';
   ```
3. **Idempotent payments & webhook safety:** The client generates an `Idempotency-Key` per checkout attempt (`UNIQUE` in `payments`), so retries return the original booking instead of double-charging. Webhooks verify an **HMAC-SHA256** signature on raw request bytes and deduplicate on `provider_ref` (`UNIQUE`).
4. **Late-webhook protection:** If a hold expires while payment is in flight and another user confirms the seat first, the webhook handler marks the late payment `needs_refund` and writes a `payment.refund_requested` event to `outbox` instead of double-booking.
5. **Dual hold expiration:** A background sweeper (`sweepExpiredHolds`) releases stale holds on a timer (and via `POST /internal/sweep`), while every read and write filters on `expires_at > now()`. A paused sweeper never freezes inventory.

---

## Data Model (ER Overview)

```mermaid
erDiagram
    EVENTS ||--o{ SEATS : has
    EVENTS ||--o{ BOOKINGS : contains
    SEATS ||--o{ HOLDS : temporarily_claimed_by
    SEATS ||--o{ BOOKINGS : reserved_in
    BOOKINGS ||--o| PAYMENTS : paid_via

    EVENTS {
        uuid id PK
        text name
        text venue
        timestamptz starts_at
        timestamptz sales_open_at
    }
    SEATS {
        uuid id PK
        uuid event_id FK
        text label
        text tier
        bigint price_minor
        text status
    }
    HOLDS {
        uuid id PK
        uuid seat_id FK
        uuid event_id FK
        text user_id
        timestamptz expires_at
        timestamptz released_at
    }
    BOOKINGS {
        uuid id PK
        uuid event_id FK
        uuid seat_id FK
        text user_id
        text status
        timestamptz created_at
    }
    PAYMENTS {
        uuid id PK
        uuid booking_id FK
        text idempotency_key UK
        text provider_ref UK
        bigint amount_minor
        text status
    }
    OUTBOX {
        bigserial id PK
        text topic
        jsonb payload
        timestamptz published_at
    }
```

---

## API Surface

| Method   | Endpoint            | Purpose                                                                                                                                             |
| :------- | :------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/health`           | Health check (also wakes free-tier Render instance).                                                                                                |
| `GET`    | `/events`           | List events with live available seat counts (`expires_at > now()`).                                                                                 |
| `GET`    | `/events/:id/seats` | Seat map for an event with computed status (`available`, `held-you`, `held-other`, `booked`).                                                       |
| `POST`   | `/events/:id/holds` | Locks seat row with `FOR UPDATE` and creates a 5-minute hold (`201`) or returns `409 Conflict`.                                                     |
| `DELETE` | `/holds/:id`        | Explicitly releases a hold so the seat returns to inventory immediately.                                                                            |
| `POST`   | `/bookings`         | Requires `Idempotency-Key` header. Validates active hold and creates pending booking + payment (`201`, or `200` on replay).                         |
| `GET`    | `/bookings`         | Lists bookings for the current user (`x-user-id`).                                                                                                  |
| `POST`   | `/payments/webhook` | Verifies raw-body HMAC-SHA256 signature, dedupes on `provider_ref`, and settles (`confirmed`), fails (`failed`), or queues refund (`needs_refund`). |
| `POST`   | `/internal/sweep`   | Releases expired holds (callable by an external cron job on free hosting).                                                                          |
| `GET`    | `/lab/tables`       | Read-only snapshot of recent rows for debugging/demo inspection.                                                                                    |

---

## Concurrency Proof (`race-test.ts`)

`server/race-test.ts` fires **50 simultaneous `POST /events/:id/holds` requests** at the exact same `seat_id` against a live PostgreSQL database:

```text
PS E:\seatlock\server> npx tsx race-test.ts
Firing 50 simultaneous hold requests for Synthwave Night Live / seat A-1...
Results -> 201 Created: 1, 409 Conflict: 49, Other: 0
PASS: Exactly ONE user won the seat!
```

---

## Project Structure

```text
seatlock/
├── README.md
├── server/                 # Node.js + Express + TypeScript (Render)
│   ├── db/
│   │   ├── schema.sql      # Tables, constraints & partial unique index
│   │   └── seed.ts         # Seeds 3 events × 48 seats (VIP / Standard / Balcony)
│   ├── src/
│   │   ├── index.ts        # Express routes, raw-body webhook & error mapping
│   │   ├── db.ts           # pg Pool + withTransaction() helper
│   │   ├── holds.ts        # FOR UPDATE hold, release & sweeper
│   │   └── bookings.ts     # Idempotency, webhook settlement & refund guard
│   └── race-test.ts        # 50-request concurrency verification script
└── client/                 # React + Vite + TypeScript (Vercel)
    └── src/
        ├── api.ts          # Typed fetch wrapper with x-user-id & Idempotency-Key
        └── App.tsx         # Events, Seat Map (3s polling), Countdown & Bookings
```

---

## Running Locally

### 1. Database (Neon or Supabase)

Run `server/db/schema.sql` in your PostgreSQL SQL Editor, then create `server/.env`:

```env
PORT=4000
DATABASE_URL=postgresql://your-connection-string
PAYMENT_WEBHOOK_SECRET=dev_webhook_secret_change_later
```

### 2. Backend

```bash
cd server
npm install
npx tsx db/seed.ts
npx tsx watch src/index.ts
```

### 3. Frontend

```bash
cd client
npm install
npm run dev
```

Open **`http://localhost:5173`** in two browser tabs to test real-time seat locking and `409 Conflict` handling. Run `npx tsx race-test.ts` inside `server/` while the API is running to reproduce the 50-user race test.

---

## Design Trade-offs

- **PostgreSQL row locks over Redis:** Kept Postgres as the single source of truth instead of introducing distributed locks in Redis. Fewer moving parts, zero split-brain risk, and strong ACID guarantees until measured throughput justifies a cache/broker.
- **Demo user header (`x-user-id`) over full OAuth:** `user_id` is stored as `text` scoped per browser tab so reviewers can open two tabs and race each other immediately without signing up.
- **Transactional `outbox` table:** Confirmation emails and refund requests are written inside the same database transaction as the booking state change (`published_at` starts `NULL`). A background worker (e.g., polling with `FOR UPDATE SKIP LOCKED` + Resend) can drain it independently.
- **Free-tier hosting awareness:** Render's free tier sleeps when idle, so `POST /internal/sweep` is exposed for an external scheduler (`cron-job.org`) in addition to the local 60-second `setInterval` sweeper.
