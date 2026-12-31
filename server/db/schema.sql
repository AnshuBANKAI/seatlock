-- Events
CREATE TABLE IF NOT EXISTS events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL,
    venue text NOT NULL,
    starts_at timestamptz NOT NULL,
    sales_open_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
);
-- Seats (locked row-by-row with SELECT ... FOR UPDATE)
CREATE TABLE IF NOT EXISTS seats (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    label text NOT NULL,
    tier text NOT NULL CHECK (tier IN ('VIP', 'Standard', 'Balcony')),
    price_minor bigint NOT NULL CHECK (price_minor > 0),
    status text NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'held', 'booked')),
    UNIQUE (event_id, label)
);
-- Temporary 5-minute holds
CREATE TABLE IF NOT EXISTS holds (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    seat_id uuid NOT NULL REFERENCES seats(id) ON DELETE CASCADE,
    event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    user_id text NOT NULL,
    expires_at timestamptz NOT NULL,
    released_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_holds_active ON holds(seat_id, expires_at)
WHERE released_at IS NULL;
-- Bookings
CREATE TABLE IF NOT EXISTS bookings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    seat_id uuid NOT NULL REFERENCES seats(id) ON DELETE CASCADE,
    user_id text NOT NULL,
    status text NOT NULL CHECK (
        status IN ('pending', 'confirmed', 'failed', 'needs_refund')
    ),
    created_at timestamptz NOT NULL DEFAULT now()
);
-- The safety net: impossible for two confirmed bookings to exist for the same seat
CREATE UNIQUE INDEX IF NOT EXISTS one_booking_per_seat ON bookings(event_id, seat_id)
WHERE status = 'confirmed';
-- Payments (idempotency_key prevents double-charges; provider_ref dedupes webhooks)
CREATE TABLE IF NOT EXISTS payments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    idempotency_key text NOT NULL UNIQUE,
    provider_ref text UNIQUE,
    amount_minor bigint NOT NULL CHECK (amount_minor > 0),
    status text NOT NULL CHECK (
        status IN ('pending', 'settled', 'failed', 'needs_refund')
    ),
    created_at timestamptz NOT NULL DEFAULT now()
);
-- Transactional outbox for confirmation emails & refund events
CREATE TABLE IF NOT EXISTS outbox (
    id bigserial PRIMARY KEY,
    topic text NOT NULL,
    payload jsonb NOT NULL,
    published_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);