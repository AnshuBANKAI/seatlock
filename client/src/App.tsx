import { useEffect, useState, useCallback } from 'react';
import { api, USER_ID, type EventItem, type SeatItem, type BookingItem } from './api';

function fmtCountdown(expiresAt: string | null): string {
  if (!expiresAt) return '00:00';
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (ms <= 0) return '00:00';
  const sec = Math.ceil(ms / 1000);
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
}

export default function App() {
  const [view, setView] = useState<'events' | 'seats' | 'bookings'>('events');
  const [events, setEvents] = useState<EventItem[]>([]);
  const [selectedEvent, setSelectedEvent] = useState<EventItem | null>(null);
  const [seats, setSeats] = useState<SeatItem[]>([]);
  const [bookings, setBookings] = useState<BookingItem[]>([]);
  const [message, setMessage] = useState<{ text: string; type: 'ok' | 'err' } | null>(null);
  const [idemKey, setIdemKey] = useState<string>('');
  const [nowTick, setNowTick] = useState(0);

  const notify = (text: string, type: 'ok' | 'err' = 'ok') => {
    setMessage({ text, type });
    setTimeout(() => setMessage(null), 3500);
  };

  const loadEvents = useCallback(async () => {
    try {
      setEvents(await api.getEvents());
    } catch {
      notify('Could not reach API at http://localhost:4000', 'err');
    }
  }, []);

  const loadSeats = useCallback(async (eventId: string) => {
    try {
      setSeats(await api.getSeats(eventId));
    } catch (e) {
      notify((e as Error).message, 'err');
    }
  }, []);

  const loadBookings = useCallback(async () => {
    try {
      setBookings(await api.getBookings());
    } catch (e) {
      notify((e as Error).message, 'err');
    }
  }, []);

  useEffect(() => {
    loadEvents();
    loadBookings();
  }, [loadEvents, loadBookings]);

  // Poll seat map every 3s so changes from other tabs appear automatically
  useEffect(() => {
    if (view !== 'seats' || !selectedEvent) return;
    loadSeats(selectedEvent.id);
    const id = setInterval(() => loadSeats(selectedEvent.id), 3000);
    return () => clearInterval(id);
  }, [view, selectedEvent, loadSeats]);

  // 1-second timer tick for the countdown badge
  useEffect(() => {
    const id = setInterval(() => setNowTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, []);

  const myHold = seats.find((s) => s.effective_status === 'held-you') || null;
  void nowTick;

  const handleSeatClick = async (seat: SeatItem) => {
    if (!selectedEvent) return;
    if (seat.effective_status === 'booked') return;

    try {
      if (seat.effective_status === 'held-you' && seat.hold_id) {
        await api.releaseHold(seat.hold_id);
        notify(`Released seat ${seat.label}`);
      } else {
        const res = await api.holdSeat(selectedEvent.id, seat.id);
        setIdemKey(crypto.randomUUID());
        notify(`Held seat ${res.seat_label} for 5 minutes!`);
      }
    } catch (e) {
      const err = e as Error & { status?: number };
      notify(err.status === 409 ? `409 Conflict — ${err.message}` : err.message, 'err');
    } finally {
      loadSeats(selectedEvent.id);
    }
  };

  const handleCheckout = async () => {
    if (!myHold || !myHold.hold_id || !selectedEvent) return;
    const key = idemKey || crypto.randomUUID();
    setIdemKey(key);
    try {
      const res = await api.createBooking(myHold.hold_id, key);
      notify(
        res.replay
          ? 'Idempotent replay: same booking returned (no duplicate charge)'
          : `Booking ${res.data.booking_id.slice(0, 8)} created (pending webhook)`
      );
      await loadBookings();
      setView('bookings');
    } catch (e) {
      notify((e as Error).message, 'err');
      loadSeats(selectedEvent.id);
    }
  };

  const rows = ['A', 'B', 'C', 'D', 'E', 'F'];

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-4 sm:p-6">
      <div className="max-w-5xl mx-auto space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
          <div>
            <h1 className="text-2xl font-bold text-white">SeatLock</h1>
            <p className="text-xs text-slate-400">
              Session user: <span className="font-mono text-indigo-300">{USER_ID}</span>
            </p>
          </div>
          <nav className="flex gap-2">
            {(['events', 'seats', 'bookings'] as const).map((v) => (
              <button
                key={v}
                onClick={() => {
                  setView(v);
                  if (v === 'events') loadEvents();
                  if (v === 'bookings') loadBookings();
                }}
                disabled={v === 'seats' && !selectedEvent}
                className={`px-3 py-1.5 rounded-lg text-sm font-medium capitalize ${
                  view === v
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700 disabled:opacity-40'
                }`}
              >
                {v}
              </button>
            ))}
          </nav>
        </header>

        {message && (
          <div
            className={`px-4 py-2.5 rounded-xl text-sm border ${
              message.type === 'ok'
                ? 'bg-emerald-950 border-emerald-500/40 text-emerald-200'
                : 'bg-rose-950 border-rose-500/40 text-rose-200'
            }`}
          >
            {message.text}
          </div>
        )}

        {view === 'events' && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {events.map((ev) => (
              <div
                key={ev.id}
                className="bg-slate-900 border border-slate-800 rounded-2xl p-5 flex flex-col justify-between gap-4"
              >
                <div>
                  <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                    {ev.available_seats} / {ev.total_seats} left
                  </span>
                  <h2 className="text-lg font-bold mt-2">{ev.name}</h2>
                  <p className="text-xs text-slate-400 mt-1">{ev.venue}</p>
                </div>
                <button
                  onClick={() => {
                    setSelectedEvent(ev);
                    setView('seats');
                  }}
                  className="w-full py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-sm font-semibold"
                >
                  Select Seats
                </button>
              </div>
            ))}
          </div>
        )}

        {view === 'seats' && selectedEvent && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-xl font-bold">{selectedEvent.name}</h2>
                <p className="text-xs text-slate-400">
                  Open this page in a second tab to watch 409 Conflict live!
                </p>
              </div>
              <button
                onClick={async () => {
                  const res = await api.sweepExpired();
                  notify(`Swept ${res.swept} expired hold(s)`);
                  loadSeats(selectedEvent.id);
                }}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium border border-slate-700"
              >
                Run Sweeper
              </button>
            </div>

            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-2.5 overflow-x-auto">
              {rows.map((r) => (
                <div key={r} className="flex items-center justify-center gap-2">
                  <span className="w-6 text-xs text-slate-400 font-semibold">{r}</span>
                  {seats
                    .filter((s) => s.label.startsWith(`${r}-`))
                    .map((seat) => {
                      const cls =
                        seat.effective_status === 'booked'
                          ? 'bg-emerald-600/30 border-emerald-500/40 text-emerald-300/60 cursor-not-allowed'
                          : seat.effective_status === 'held-you'
                          ? 'bg-amber-500/25 border-amber-400 text-amber-200'
                          : seat.effective_status === 'held-other'
                          ? 'bg-rose-500/20 border-rose-500/50 text-rose-200'
                          : 'bg-slate-800 border-slate-600 hover:border-indigo-400 text-slate-100';
                      return (
                        <button
                          key={seat.id}
                          onClick={() => handleSeatClick(seat)}
                          disabled={seat.effective_status === 'booked'}
                          className={`w-10 h-10 rounded-lg border text-xs font-mono font-semibold ${cls}`}
                        >
                          {seat.label.split('-')[1]}
                        </button>
                      );
                    })}
                </div>
              ))}
            </div>

            {myHold && (
              <div className="bg-slate-900 border border-amber-500/40 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="font-semibold text-sm">
                    Seat {myHold.label} held ·{' '}
                    <span className="font-mono text-amber-300">
                      {fmtCountdown(myHold.hold_expires_at)}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-400 font-mono">
                    Idempotency-Key: {idemKey || '(auto-generated on click)'}
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => handleSeatClick(myHold)}
                    className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-medium"
                  >
                    Release
                  </button>
                  <button
                    onClick={handleCheckout}
                    className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-sm font-semibold"
                  >
                    Create Booking (₹{myHold.price_minor / 100})
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {view === 'bookings' && (
          <div className="space-y-3">
            {bookings.length === 0 ? (
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center text-sm text-slate-400">
                No bookings for <span className="font-mono">{USER_ID}</span> yet.
              </div>
            ) : (
              bookings.map((b) => (
                <div
                  key={b.id}
                  className="bg-slate-900 border border-slate-800 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3"
                >
                  <div>
                    <div className="font-bold">
                      {b.event_name} — Seat {b.seat_label}
                    </div>
                    <div className="text-xs text-slate-400 font-mono">
                      key: {b.idempotency_key}
                    </div>
                  </div>
                  <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/30 capitalize">
                    {b.status}
                  </span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
