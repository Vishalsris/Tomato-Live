import React, { useEffect, useRef, useState } from 'react';
import { apiRequest, type AuthUser } from '../lib/api';

interface OfferDetail {
  offer_id: string;
  order_id: string;
  distance_km: number;
  is_batched: boolean;
  expires_at: string;
  total: number;
  restaurant_name: string;
  restaurant_lat: number;
  restaurant_lng: number;
  delivery_lat: number;
  delivery_lng: number;
}

interface Order {
  id: string;
  status: string;
  total: number;
  delivery_lat: number;
  delivery_lng: number;
}

export const RiderPage: React.FC<{ token: string; user: AuthUser }> = ({ token, user }) => {
  const [offers, setOffers] = useState<OfferDetail[]>([]);
  const [activeOrders, setActiveOrders] = useState<Order[]>([]);
  const [simMoving, setSimMoving] = useState(false);
  const [coords, setCoords] = useState({ lat: 12.9752, lng: 77.6048 });
  const [nowMs, setNowMs] = useState(Date.now());
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const stepRef = useRef(0);

  const loadData = async () => {
    try {
      const [offRes, ordRes] = await Promise.all([
        apiRequest<{ offers: OfferDetail[] }>(`/api/riders/${user.id}/offers/details`, { token }),
        apiRequest<{ orders: Order[] }>('/api/orders?limit=20', { token }),
      ]);
      setOffers(offRes.offers);
      setActiveOrders(ordRes.orders.filter((o) => o.status === 'READY' || o.status === 'PICKED_UP'));
    } catch (err) {
      setError((err as Error).message);
    }
  };

  useEffect(() => {
    loadData();
    const poll = setInterval(loadData, 2000);
    const tick = setInterval(() => setNowMs(Date.now()), 250);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [token, user.id]);

  useEffect(() => {
    if (!simMoving) return;
    const ping = async () => {
      stepRef.current++;
      const target = activeOrders[0];
      const next = target
        ? {
            lat: Number((coords.lat + (target.delivery_lat - coords.lat) * 0.18).toFixed(6)),
            lng: Number((coords.lng + (target.delivery_lng - coords.lng) * 0.18).toFixed(6)),
          }
        : {
            lat: Number((12.9752 + Math.sin(stepRef.current * 0.4) * 0.006).toFixed(6)),
            lng: Number((77.6048 + Math.cos(stepRef.current * 0.4) * 0.006).toFixed(6)),
          };
      setCoords(next);
      try {
        await apiRequest(`/api/riders/${user.id}/location`, {
          method: 'POST',
          token,
          body: JSON.stringify(next),
        });
      } catch {
        // Ignore transient ping errors in sim loop
      }
    };
    void ping();
    const interval = setInterval(ping, 2500);
    return () => clearInterval(interval);
  }, [simMoving, token, user.id, activeOrders.length]);

  const respondOffer = async (offerId: string, action: 'accept' | 'reject') => {
    setError('');
    setMessage('');
    try {
      await apiRequest(`/api/riders/${user.id}/offers/${offerId}/${action}`, {
        method: 'POST',
        token,
      });
      setMessage(action === 'accept' ? 'Offer accepted!' : 'Offer rejected and re-dispatched.');
      await loadData();
    } catch (err) {
      setError((err as Error).message);
      await loadData();
    }
  };

  const updateOrder = async (orderId: string, status: 'PICKED_UP' | 'DELIVERED') => {
    setError('');
    setMessage('');
    try {
      await apiRequest(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token,
        body: JSON.stringify({ status }),
      });
      setMessage(`Order marked ${status}.`);
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div className="phone-wrap">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <div style={{ fontSize: '0.72rem', color: 'var(--ink-muted)', textTransform: 'uppercase', fontWeight: 700 }}>
            Rider Companion
          </div>
          <h2 style={{ fontSize: '1.35rem' }}>{user.name}</h2>
        </div>
        <span className={`pill ${simMoving ? 'pill-green' : ''}`}>
          {simMoving ? 'GPS LIVE' : 'IDLE'}
        </span>
      </div>

      <button
        className={`btn ${simMoving ? 'btn-green' : 'btn-primary'}`}
        onClick={() => setSimMoving((v) => !v)}
      >
        {simMoving ? 'Stop Movement Simulation' : 'Simulate Movement (Ping GPS)'}
      </button>
      <div className="mono" style={{ fontSize: '0.76rem', color: 'var(--ink-muted)', textAlign: 'center' }}>
        {coords.lat.toFixed(5)}, {coords.lng.toFixed(5)}
      </div>

      {error && <div className="error-banner" style={{ marginBottom: 0 }}>{error}</div>}
      {message && <div className="ok-banner" style={{ marginBottom: 0 }}>{message}</div>}

      <div>
        <div style={{ fontSize: '0.76rem', fontWeight: 700, color: 'var(--ink-muted)', marginBottom: 8 }}>
          INCOMING OFFERS ({offers.length})
        </div>
        {offers.length === 0 ? (
          <div className="card" style={{ padding: 14, textAlign: 'center', color: 'var(--ink-muted)', fontSize: '0.86rem' }}>
            Waiting for nearby READY orders…
          </div>
        ) : (
          offers.map((offer) => {
            const remMs = Math.max(0, new Date(offer.expires_at).getTime() - nowMs);
            const remSec = Math.ceil(remMs / 1000);
            const pct = Math.min(100, (remMs / 30000) * 100);
            return (
              <div className="card" key={offer.offer_id} style={{ padding: 14, borderColor: 'var(--accent)', marginBottom: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong>{offer.restaurant_name}</strong>
                  <span className="pill pill-red">{remSec}s left</span>
                </div>
                <div style={{ fontSize: '0.82rem', color: 'var(--ink-muted)', marginTop: 4 }}>
                  {offer.distance_km.toFixed(2)} km away · ₹{offer.total.toFixed(2)}
                  {offer.is_batched ? ' · BATCHED' : ''}
                </div>
                <div className="countdown-track" style={{ margin: '10px 0' }}>
                  <div className="countdown-fill" style={{ width: `${pct}%` }} />
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <button className="btn btn-green" onClick={() => respondOffer(offer.offer_id, 'accept')}>
                    Accept
                  </button>
                  <button className="btn" onClick={() => respondOffer(offer.offer_id, 'reject')}>
                    Reject
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      <div>
        <div style={{ fontSize: '0.76rem', fontWeight: 700, color: 'var(--ink-muted)', marginBottom: 8 }}>
          ACTIVE DELIVERIES ({activeOrders.length})
        </div>
        {activeOrders.length === 0 ? (
          <div style={{ color: 'var(--ink-muted)', fontSize: '0.84rem', textAlign: 'center', padding: 10 }}>
            No active deliveries
          </div>
        ) : (
          activeOrders.map((o) => (
            <div className="ticket" key={o.id} style={{ marginBottom: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="mono" style={{ fontWeight: 700 }}>#{o.id.slice(0, 8)}</span>
                <span className="pill pill-amber">{o.status}</span>
              </div>
              {o.status === 'READY' ? (
                <button className="btn btn-primary btn-sm" onClick={() => updateOrder(o.id, 'PICKED_UP')}>
                  Mark Picked Up
                </button>
              ) : (
                <button className="btn btn-green btn-sm" onClick={() => updateOrder(o.id, 'DELIVERED')}>
                  Mark Delivered
                </button>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
};
