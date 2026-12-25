import React, { useEffect, useMemo, useState } from 'react';
import { apiRequest, connectSse, type AuthUser } from '../lib/api';
import { EtaRing } from '../components/EtaRing';
import { LiveMap, type MapMarkerPoint } from '../components/LiveMap';
import { SupportChat } from '../components/SupportChat';

interface Restaurant {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  avg_prep_minutes: number;
}

interface MenuItem {
  id: string;
  name: string;
  description: string;
  price: number;
  category: string;
  prep_minutes: number;
}

interface Order {
  id: string;
  status: string;
  payment_status: string;
  total: number;
  restaurant_id: string;
  rider_id: string | null;
  delivery_lat: number;
  delivery_lng: number;
  created_at: string;
}

interface CustomerPageProps {
  token: string;
  user: AuthUser;
}

export const CustomerPage: React.FC<CustomerPageProps> = ({ token }) => {
  const [restaurants, setRestaurants] = useState<Restaurant[]>([]);
  const [selectedRestId, setSelectedRestId] = useState<string>('');
  const [menu, setMenu] = useState<MenuItem[]>([]);
  const [cart, setCart] = useState<Record<string, number>>({});
  const [orders, setOrders] = useState<Order[]>([]);
  const [activeOrderId, setActiveOrderId] = useState<string>('');
  const [liveStatus, setLiveStatus] = useState<string>('');
  const [livePayment, setLivePayment] = useState<string>('');
  const [etaMinutes, setEtaMinutes] = useState<number | null>(null);
  const [riderPos, setRiderPos] = useState<{ lat: number; lng: number } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const loadOrders = async () => {
    const res = await apiRequest<{ orders: Order[] }>('/api/orders?limit=20', { token });
    setOrders(res.orders);
    if (!activeOrderId && res.orders[0]) {
      setActiveOrderId(res.orders[0].id);
    }
  };

  useEffect(() => {
    apiRequest<{ restaurants: Restaurant[] }>('/api/restaurants')
      .then((res) => {
        setRestaurants(res.restaurants);
        if (res.restaurants[0]) setSelectedRestId(res.restaurants[0].id);
      })
      .catch((e) => setError((e as Error).message));
    loadOrders().catch(() => {});
  }, [token]);

  useEffect(() => {
    if (!selectedRestId) return;
    apiRequest<{ items: MenuItem[] }>(`/api/restaurants/${selectedRestId}/menu`)
      .then((res) => {
        setMenu(res.items);
        setCart({});
      })
      .catch(() => {});
  }, [selectedRestId]);

  const activeOrder = useMemo(
    () => orders.find((o) => o.id === activeOrderId) ?? null,
    [orders, activeOrderId],
  );

  useEffect(() => {
    if (!activeOrderId) return;
    const close = connectSse(
      `/api/orders/${activeOrderId}/track?token=${encodeURIComponent(token)}`,
      {
        snapshot: (data) => {
          const d = data as {
            order?: Order;
            eta?: { eta_minutes?: number | null };
            rider_location?: { lat: number; lng: number } | null;
          };
          if (d.order) {
            setLiveStatus(d.order.status);
            setLivePayment(d.order.payment_status);
          }
          if (d.eta) setEtaMinutes(d.eta.eta_minutes ?? null);
          setRiderPos(d.rider_location ?? null);
        },
        status: (data) => {
          const d = data as { status?: string; payment_status?: string };
          if (d.status) setLiveStatus(d.status);
          if (d.payment_status) setLivePayment(d.payment_status);
          loadOrders().catch(() => {});
        },
        rider_location: (data) => {
          const d = data as { lat?: number; lng?: number };
          if (typeof d.lat === 'number' && typeof d.lng === 'number') {
            setRiderPos({ lat: d.lat, lng: d.lng });
          }
        },
        eta: (data) => {
          const d = data as { eta_minutes?: number | null };
          setEtaMinutes(d.eta_minutes ?? null);
        },
      },
    );
    return close;
  }, [activeOrderId, token]);

  const cartTotal = menu.reduce((sum, item) => sum + item.price * (cart[item.id] ?? 0), 0);

  const placeOrder = async () => {
    const items = Object.entries(cart)
      .filter(([, qty]) => qty > 0)
      .map(([menu_item_id, quantity]) => ({ menu_item_id, quantity }));
    if (items.length === 0) return;

    setBusy(true);
    setError('');
    setNotice('');
    try {
      const rest = restaurants.find((r) => r.id === selectedRestId);
      const created = await apiRequest<Order>('/api/orders', {
        method: 'POST',
        token,
        headers: { 'Idempotency-Key': `ui-${crypto.randomUUID()}` },
        body: JSON.stringify({
          restaurant_id: selectedRestId,
          items,
          delivery_lat: rest ? Number((rest.lat + 0.012).toFixed(6)) : 12.985,
          delivery_lng: rest ? Number((rest.lng + 0.01).toFixed(6)) : 77.615,
        }),
      });
      setCart({});
      setActiveOrderId(created.id);
      setNotice(`Order placed (#${created.id.slice(0, 8)}). Complete payment to send it to the kitchen.`);
      await loadOrders();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const payOrder = async () => {
    if (!activeOrderId) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await apiRequest(`/api/orders/${activeOrderId}/pay`, { method: 'POST', token });
      setNotice('Payment confirmed via HMAC-signed webhook!');
      await loadOrders();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const cancelOrder = async () => {
    if (!activeOrderId) return;
    setBusy(true);
    setError('');
    try {
      await apiRequest(`/api/orders/${activeOrderId}/status`, {
        method: 'POST',
        token,
        body: JSON.stringify({ status: 'CANCELLED', reason: 'customer_ui' }),
      });
      await loadOrders();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const mapMarkers: MapMarkerPoint[] = [];
  const restObj = activeOrder
    ? restaurants.find((r) => r.id === activeOrder.restaurant_id)
    : restaurants.find((r) => r.id === selectedRestId);
  if (restObj) {
    mapMarkers.push({ id: `rest-${restObj.id}`, lat: restObj.lat, lng: restObj.lng, label: restObj.name, kind: 'restaurant' });
  }
  if (activeOrder) {
    mapMarkers.push({ id: `cust-${activeOrder.id}`, lat: activeOrder.delivery_lat, lng: activeOrder.delivery_lng, label: 'Drop-off', kind: 'customer' });
  }
  if (riderPos) {
    mapMarkers.push({ id: 'active-rider', lat: riderPos.lat, lng: riderPos.lng, label: 'Your Rider', kind: 'rider' });
  }

  const polyline: Array<[number, number]> =
    restObj && activeOrder
      ? riderPos
        ? [
            [riderPos.lat, riderPos.lng],
            [activeOrder.delivery_lat, activeOrder.delivery_lng],
          ]
        : [
            [restObj.lat, restObj.lng],
            [activeOrder.delivery_lat, activeOrder.delivery_lng],
          ]
      : [];

  return (
    <div className="customer-grid">
      <section className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <h2 style={{ fontSize: '1.45rem' }}>Order from city kitchens</h2>
          <span className="pill pill-green">server-priced</span>
        </div>
        {error && <div className="error-banner" style={{ marginTop: 10 }}>{error}</div>}
        {notice && <div className="ok-banner" style={{ marginTop: 10 }}>{notice}</div>}

        <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
          {restaurants.map((r) => (
            <button
              key={r.id}
              className={`btn btn-sm ${selectedRestId === r.id ? 'btn-primary' : ''}`}
              onClick={() => setSelectedRestId(r.id)}
            >
              {r.name}
            </button>
          ))}
        </div>

        <div className="menu-list">
          {menu.map((item) => {
            const qty = cart[item.id] ?? 0;
            return (
              <div className="menu-item" key={item.id}>
                <div>
                  <div style={{ fontWeight: 700 }}>{item.name}</div>
                  <div style={{ fontSize: '0.8rem', color: 'var(--ink-muted)' }}>{item.description}</div>
                  <div className="mono" style={{ fontSize: '0.82rem', marginTop: 4 }}>
                    ₹{item.price.toFixed(2)} · {item.prep_minutes}m prep
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {qty > 0 && (
                    <button
                      className="btn btn-sm"
                      onClick={() => setCart((c) => ({ ...c, [item.id]: Math.max(0, qty - 1) }))}
                    >
                      −
                    </button>
                  )}
                  {qty > 0 && <span className="mono" style={{ minWidth: 18, textAlign: 'center' }}>{qty}</span>}
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={() => setCart((c) => ({ ...c, [item.id]: qty + 1 }))}
                  >
                    +
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 16 }}>
          <div>
            <div style={{ fontSize: '0.78rem', color: 'var(--ink-muted)' }}>Estimated Total</div>
            <div className="display" style={{ fontSize: '1.5rem', fontWeight: 700 }}>₹{cartTotal.toFixed(2)}</div>
          </div>
          <button
            className="btn btn-primary"
            disabled={busy || cartTotal <= 0}
            onClick={placeOrder}
          >
            Place Order
          </button>
        </div>

        {orders.length > 0 && (
          <div style={{ marginTop: 20 }}>
            <div style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--ink-muted)', marginBottom: 8 }}>
              RECENT ORDERS
            </div>
            <div style={{ display: 'grid', gap: 6 }}>
              {orders.slice(0, 5).map((o) => (
                <button
                  key={o.id}
                  className="btn"
                  style={{
                    justifyContent: 'space-between',
                    borderColor: activeOrderId === o.id ? 'var(--accent)' : 'var(--line)',
                  }}
                  onClick={() => setActiveOrderId(o.id)}
                >
                  <span className="mono">#{o.id.slice(0, 8)}</span>
                  <span className="pill">{o.status}</span>
                  <span className="mono">₹{o.total.toFixed(2)}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </section>

      <section>
        <div className="card">
          <div className="eta-row">
            <EtaRing etaMinutes={etaMinutes} status={liveStatus || activeOrder?.status || 'PLACED'} />
            <div style={{ flex: 1 }}>
              <span className={`pill ${liveStatus === 'DELIVERED' ? 'pill-green' : 'pill-red'}`}>
                {liveStatus || activeOrder?.status || 'NO ACTIVE ORDER'}
              </span>
              <h2 style={{ fontSize: '1.4rem', marginTop: 6 }}>
                {activeOrder ? `Order #${activeOrder.id.slice(0, 8)}` : 'Live Order Tracker'}
              </h2>
              <div style={{ fontSize: '0.84rem', color: 'var(--ink-muted)', marginTop: 4 }}>
                {activeOrder
                  ? `Payment: ${livePayment || activeOrder.payment_status} · Total: ₹${activeOrder.total.toFixed(2)}`
                  : 'Place an order on the left to watch live SSE updates and ETA.'}
              </div>
              {activeOrder && (
                <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                  {(livePayment || activeOrder.payment_status) === 'PENDING' &&
                    (liveStatus || activeOrder.status) !== 'CANCELLED' && (
                      <button className="btn btn-green btn-sm" disabled={busy} onClick={payOrder}>
                        Pay with Mock Provider
                      </button>
                    )}
                  {(liveStatus || activeOrder.status) === 'PLACED' && (
                    <button className="btn btn-sm" disabled={busy} onClick={cancelOrder}>
                      Cancel Order
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          <div style={{ marginTop: 16 }}>
            <LiveMap
              center={restObj ? [restObj.lat, restObj.lng] : [12.9735, 77.615]}
              markers={mapMarkers}
              polyline={polyline}
            />
          </div>
        </div>

        <SupportChat token={token} orderId={activeOrderId || undefined} />
      </section>
    </div>
  );
};
