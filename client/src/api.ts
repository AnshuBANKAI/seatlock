const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';

// Stable demo user ID per browser tab so you can open 2 tabs to race each other!
function getClientUserId(): string {
  const key = 'seatlock_user_id';
  let id = sessionStorage.getItem(key);
  if (!id) {
    id = `user-${Math.random().toString(36).slice(2, 8)}`;
    sessionStorage.setItem(key, id);
  }
  return id;
}

export const USER_ID = getClientUserId();

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'x-user-id': USER_ID,
      ...(init.headers || {}),
    },
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }
  return data as T;
}

export interface EventItem {
  id: string;
  name: string;
  venue: string;
  starts_at: string;
  total_seats: number;
  available_seats: number;
}

export interface SeatItem {
  id: string;
  event_id: string;
  label: string;
  tier: 'VIP' | 'Standard' | 'Balcony';
  price_minor: number;
  effective_status: 'available' | 'held-you' | 'held-other' | 'booked';
  hold_id: string | null;
  hold_expires_at: string | null;
}

export interface BookingItem {
  id: string;
  event_name: string;
  venue: string;
  seat_label: string;
  tier: string;
  status: 'pending' | 'confirmed' | 'failed' | 'needs_refund';
  amount_minor: number | null;
  idempotency_key: string | null;
  provider_ref: string | null;
}

export const api = {
  getEvents: () => request<EventItem[]>('/events'),
  getSeats: (eventId: string) => request<SeatItem[]>(`/events/${eventId}/seats`),
  holdSeat: (eventId: string, seatId: string) =>
    request<{ id: string; seat_label: string; expires_at: string; price_minor: number }>(
      `/events/${eventId}/holds`,
      { method: 'POST', body: JSON.stringify({ seat_id: seatId }) }
    ),
  releaseHold: (holdId: string) =>
    request<{ released: boolean }>(`/holds/${holdId}`, { method: 'DELETE' }),
  createBooking: (holdId: string, idempotencyKey: string) =>
    request<{ replay: boolean; data: { booking_id: string; booking_status: string } }>(
      '/bookings',
      {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({ hold_id: holdId }),
      }
    ),
  getBookings: () => request<BookingItem[]>('/bookings'),
  sweepExpired: () => request<{ swept: number }>('/internal/sweep', { method: 'POST' }),
};