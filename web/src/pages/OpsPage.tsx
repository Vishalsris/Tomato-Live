import React, { useEffect, useState } from 'react';
import { apiRequest, connectSse } from '../lib/api';
import { LiveMap, type MapMarkerPoint } from '../components/LiveMap';

interface OpsOverview {
  integrity: {
    double_assignments: number;
    capacity_breaches: number;
    multi_pending_offers: number;
  };
  delay_counts: Record<string, number>;
  demo_rush_enabled: boolean;
  demo_rush_running: boolean;
  restaurants: Array<{ id: string; name: string; lat: number; lng: number }>;
  riders: Array<{
    id: string;
    name: string;
    capacity: number;
    active_load: number;
    pending_offers: number;
    redis_online: boolean;
    lat: number | null;
    lng: number | null;
    is_demo: boolean;
  }>;
  pending_offers: Array<{ id: string; order_id: string; lat: number; lng: number; is_batched: boolean }>;
  orders: Array<{
    id: string;
    status: string;
    payment_status: string;
    total: number;
    restaurant_name: string;
    delay_reason: string;
    created_at: string;
  }>;
}

export const OpsPage: React.FC<{ token: string }> = ({ token }) => {
  const [data, setData] = useState<OpsOverview | null>(null);
  const [error, setError] = useState('');
  const [rushMsg, setRushMsg] = useState('');

  const load = async () => {
    try {
      const res = await apiRequest<OpsOverview>('/api/ops/overview', { token });
      setData(res);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  useEffect(() => {
    load();
    const timer = setInterval(load, 4000);
    const close = connectSse(`/api/ops/stream?token=${encodeURIComponent(token)}`, {
      status: () => {
        void load();
      },
      pulse: () => {
        void load();
      },
      rider_location: (payload) => {
        const loc = payload as { rider_id: string; lat: number; lng: number };
        setData((prev) =>
          prev
            ? {
                ...prev,
                riders: prev.riders.map((r) =>
                  r.id === loc.rider_id ? { ...r, lat: loc.lat, lng: loc.lng, redis_online: true } : r,
                ),
              }
            : prev,
        );
      },
    });
    return () => {
      clearInterval(timer);
      close();
    };
  }, [token]);

  const startDemoRush = async () => {
    setError('');
    setRushMsg('');
    try {
      const res = await apiRequest<{ started: boolean; capped_orders?: number; message?: string }>(
        '/api/ops/demo-rush',
        { method: 'POST', token, body: JSON.stringify({ orders: 4 }) },
      );
      setRushMsg(res.started ? `Demo rush started (${res.capped_orders} orders max).` : res.message || 'Running');
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const stopDemoRush = async () => {
    try {
      await apiRequest('/api/ops/demo-rush/stop', { method: 'POST', token });
      setRushMsg('Stopping demo rush — demo riders will return offline.');
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const markers: MapMarkerPoint[] = [];
  if (data) {
    for (const r of data.restaurants) {
      markers.push({ id: `rest-${r.id}`, lat: r.lat, lng: r.lng, label: r.name, kind: 'restaurant' });
    }
    for (const r of data.riders) {
      if (r.lat !== null && r.lng !== null && r.redis_online) {
        markers.push({
          id: `rider-${r.id}`,
          lat: r.lat,
          lng: r.lng,
          label: `${r.name} (${r.active_load}/${r.capacity})`,
          kind: 'rider',
        });
      }
    }
    for (const p of data.pending_offers) {
      markers.push({
        id: `pulse-${p.id}`,
        lat: p.lat,
        lng: p.lng,
        label: `Pending offer ${p.order_id.slice(0, 8)}`,
        kind: 'pulse',
      });
    }
  }

  const totalDelayOrders = data
    ? Math.max(1, Object.values(data.delay_counts).reduce((a, b) => a + b, 0))
    : 1;

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h2 style={{ fontSize: '1.65rem' }}>City Operations Control</h2>
          <div style={{ color: 'var(--ink-muted)', fontSize: '0.88rem' }}>
            Live city map, pulsing offers, delay classification, and DB-computed integrity counters.
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {data?.demo_rush_running ? (
            <button className="btn" onClick={stopDemoRush}>Stop Demo Rush</button>
          ) : (
            <button
              className="btn btn-primary"
              disabled={!data?.demo_rush_enabled}
              title={data?.demo_rush_enabled ? 'Start capped 4-order rush' : 'Enable DEMO_RUSH_ENABLED=true on server'}
              onClick={startDemoRush}
            >
              Run Demo Rush (cap 4)
            </button>
          )}
          <button className="btn btn-sm" onClick={load}>Refresh</button>
        </div>
      </div>

      {error && <div className="error-banner">{error}</div>}
      {rushMsg && <div className="ok-banner">{rushMsg}</div>}
      {data && !data.demo_rush_enabled && (
        <div style={{ fontSize: '0.8rem', color: 'var(--ink-muted)', marginBottom: 12 }}>
          Demo rush disabled (<span className="mono">DEMO_RUSH_ENABLED=false</span>) so demo riders never interfere with eval runs.
        </div>
      )}

      <div className="kpi-grid">
        <div className="stat-box">
          <div className="stat-value" style={{ color: (data?.integrity.double_assignments ?? 0) === 0 ? 'var(--green)' : 'var(--accent)' }}>
            {data?.integrity.double_assignments ?? '…'}
          </div>
          <div className="stat-label">Double Assignments (DB)</div>
        </div>
        <div className="stat-box">
          <div className="stat-value" style={{ color: (data?.integrity.capacity_breaches ?? 0) === 0 ? 'var(--green)' : 'var(--accent)' }}>
            {data?.integrity.capacity_breaches ?? '…'}
          </div>
          <div className="stat-label">Capacity Breaches (DB)</div>
        </div>
        <div className="stat-box">
          <div className="stat-value">{data?.riders.filter((r) => r.redis_online).length ?? '…'}</div>
          <div className="stat-label">Online Riders (Redis)</div>
        </div>
        <div className="stat-box">
          <div className="stat-value" style={{ color: 'var(--accent)' }}>
            {data?.pending_offers.length ?? '…'}
          </div>
          <div className="stat-label">Active Offer Pulses</div>
        </div>
      </div>

      <div className="ops-grid">
        <div className="card">
          <h3 style={{ fontSize: '1.15rem', marginBottom: 10 }}>Live City Map</h3>
          <LiveMap large markers={markers} />
        </div>

        <div className="card">
          <h3 style={{ fontSize: '1.15rem' }}>Delay Reasons (Rule-Based)</h3>
          {data &&
            Object.entries(data.delay_counts).map(([reason, count]) => (
              <div className="bar-row" key={reason}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem' }}>
                  <span className="mono">{reason}</span>
                  <strong>{count}</strong>
                </div>
                <div className="bar-track">
                  <div
                    className="bar-fill"
                    style={{
                      width: `${Math.round((count / totalDelayOrders) * 100)}%`,
                      background: reason === 'ON_TIME' ? 'var(--green)' : 'var(--accent)',
                    }}
                  />
                </div>
              </div>
            ))}
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <h3 style={{ fontSize: '1.15rem', marginBottom: 10 }}>Recent Orders</h3>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Order</th>
                <th>Restaurant</th>
                <th>Status</th>
                <th>Payment</th>
                <th>Delay Reason</th>
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {(data?.orders ?? []).slice(0, 15).map((o) => (
                <tr key={o.id}>
                  <td className="mono">#{o.id.slice(0, 8)}</td>
                  <td>{o.restaurant_name}</td>
                  <td><span className="pill">{o.status}</span></td>
                  <td><span className={`pill ${o.payment_status === 'PAID' ? 'pill-green' : 'pill-amber'}`}>{o.payment_status}</span></td>
                  <td><span className={`pill ${o.delay_reason === 'ON_TIME' ? 'pill-green' : 'pill-red'}`}>{o.delay_reason}</span></td>
                  <td className="mono">₹{o.total.toFixed(2)}</td>
                </tr>
              ))}
              {data && data.orders.length === 0 && (
                <tr>
                  <td colSpan={6} style={{ color: 'var(--ink-muted)' }}>No orders yet. Place a customer order or start a demo rush.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
