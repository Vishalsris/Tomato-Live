import React, { useEffect, useState } from 'react';
import { apiRequest } from '../lib/api';

interface Order {
  id: string;
  status: 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
  payment_status: string;
  total: number;
  items: Array<{ name: string; quantity: number }>;
  rider_id: string | null;
  created_at: string;
}

const COLUMNS: Array<{ status: Order['status']; title: string }> = [
  { status: 'PLACED', title: 'New Tickets' },
  { status: 'ACCEPTED', title: 'Preparing' },
  { status: 'READY', title: 'Ready / Dispatching' },
  { status: 'PICKED_UP', title: 'Out for Delivery' },
  { status: 'DELIVERED', title: 'Completed' },
];

export const RestaurantPage: React.FC<{ token: string }> = ({ token }) => {
  const [orders, setOrders] = useState<Order[]>([]);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState('');

  const load = async () => {
    try {
      const res = await apiRequest<{ orders: Order[] }>('/api/orders?limit=60', { token });
      setOrders(res.orders);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  useEffect(() => {
    load();
    const timer = setInterval(load, 4000);
    return () => clearInterval(timer);
  }, [token]);

  const transition = async (orderId: string, status: Order['status']) => {
    setBusyId(orderId);
    setError('');
    try {
      await apiRequest(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token,
        body: JSON.stringify({ status }),
      });
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyId('');
    }
  };

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h2 style={{ fontSize: '1.65rem' }}>Kitchen Ticket Board</h2>
          <div style={{ color: 'var(--ink-muted)', fontSize: '0.88rem' }}>
            Orders must be PAID before acceptance. Marking READY enqueues a BullMQ dispatch job.
          </div>
        </div>
        <button className="btn btn-sm" onClick={load}>Refresh</button>
      </div>

      {error && <div className="error-banner">{error}</div>}

      <div className="kanban">
        {COLUMNS.map((col) => {
          const colOrders = orders.filter((o) => o.status === col.status);
          return (
            <div className="kanban-col" key={col.status}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: '0.88rem' }}>{col.title}</strong>
                <span className="pill">{colOrders.length}</span>
              </div>
              {colOrders.length === 0 && (
                <div style={{ color: 'var(--ink-muted)', fontSize: '0.8rem', padding: '12px 4px' }}>
                  No tickets
                </div>
              )}
              {colOrders.map((o) => (
                <div className="ticket" key={o.id}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="mono" style={{ fontWeight: 700, fontSize: '0.82rem' }}>
                      #{o.id.slice(0, 8)}
                    </span>
                    <span className={`pill ${o.payment_status === 'PAID' ? 'pill-green' : 'pill-amber'}`}>
                      {o.payment_status}
                    </span>
                  </div>
                  <div style={{ fontSize: '0.8rem', color: 'var(--ink-muted)' }}>
                    {o.items.map((it) => `${it.quantity}× ${it.name}`).join(', ') || 'Items'}
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="mono" style={{ fontSize: '0.82rem' }}>₹{o.total.toFixed(2)}</span>
                    {o.rider_id && <span className="pill pill-green">rider assigned</span>}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {o.status === 'PLACED' && (
                      <>
                        <button
                          className="btn btn-green btn-sm"
                          disabled={busyId === o.id || o.payment_status !== 'PAID'}
                          onClick={() => transition(o.id, 'ACCEPTED')}
                        >
                          Accept
                        </button>
                        <button
                          className="btn btn-sm"
                          disabled={busyId === o.id}
                          onClick={() => transition(o.id, 'CANCELLED')}
                        >
                          Cancel
                        </button>
                      </>
                    )}
                    {o.status === 'ACCEPTED' && (
                      <button
                        className="btn btn-primary btn-sm"
                        disabled={busyId === o.id}
                        onClick={() => transition(o.id, 'READY')}
                      >
                        Mark Ready
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
};
