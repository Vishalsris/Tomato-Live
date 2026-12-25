import React, { useEffect, useState } from 'react';
import { apiRequest, type AuthUser } from '../lib/api';

interface DemoAccount {
  id: string;
  email: string;
  name: string;
  role: AuthUser['role'];
}

interface LoginPageProps {
  onLogin: (token: string, user: AuthUser) => void;
}

const ROLE_BLURB: Record<AuthUser['role'], string> = {
  customer: 'Order food, mock-pay & track live',
  restaurant: 'Kitchen kanban ticket board',
  rider: 'Phone offers, 30 s timer & GPS sim',
  admin: 'City map, pulses & integrity stats',
};

export const LoginPage: React.FC<LoginPageProps> = ({ onLogin }) => {
  const [accounts, setAccounts] = useState<DemoAccount[]>([]);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    apiRequest<{ accounts: DemoAccount[] }>('/api/demo/accounts')
      .then((res) => setAccounts(res.accounts))
      .catch(() => setAccounts([]));
  }, []);

  const demoSignIn = async (acctEmail: string) => {
    setError('');
    setBusy(true);
    try {
      const res = await apiRequest<{ token: string; user: AuthUser }>('/api/auth/demo-login', {
        method: 'POST',
        body: JSON.stringify({ email: acctEmail }),
      });
      onLogin(res.token, res.user);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const formSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const res = await apiRequest<{ token: string; user: AuthUser }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      onLogin(res.token, res.user);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-grid">
      <section className="card hero-card">
        <div>
          <span className="pill pill-red">City Kitchen Mission Control</span>
          <h1 className="hero-title">Every order, rider &amp; heartbeat in real time.</h1>
          <p style={{ color: 'var(--ink-muted)', maxWidth: '52ch', marginTop: 14, lineHeight: 1.6 }}>
            PostgreSQL-backed dispatch locks (<span className="mono">order → offer → rider</span>), Redis GEO live
            locations, BullMQ queues, HMAC-signed payment webhooks, and SSE tracking engineered for 50,000 orders/day.
          </p>
        </div>

        <div className="hero-stats">
          <div className="stat-box">
            <div className="stat-value">43.8 ms</div>
            <div className="stat-label">p95 READY → offer</div>
          </div>
          <div className="stat-box">
            <div className="stat-value" style={{ color: 'var(--green)' }}>0</div>
            <div className="stat-label">Double assignments</div>
          </div>
          <div className="stat-box">
            <div className="stat-value">30 s</div>
            <div className="stat-label">Offer TTL + sweeper</div>
          </div>
        </div>
      </section>

      <section className="card" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 18 }}>
        <div>
          <h2 style={{ fontSize: '1.55rem' }}>One-click demo access</h2>
          <p style={{ color: 'var(--ink-muted)', fontSize: '0.88rem', marginTop: 4 }}>
            Demo riders stay offline unless an admin starts a capped demo rush.
          </p>
          {error && <div className="error-banner" style={{ marginTop: 10 }}>{error}</div>}
          <div className="demo-btn-grid">
            {accounts.slice(0, 4).map((a) => (
              <button
                key={a.id}
                className="demo-role-btn"
                disabled={busy}
                onClick={() => demoSignIn(a.email)}
              >
                <span className={`pill ${a.role === 'admin' ? 'pill-red' : a.role === 'rider' ? 'pill-green' : 'pill-amber'}`}>
                  {a.role}
                </span>
                <div style={{ fontWeight: 700, marginTop: 6 }}>{a.name}</div>
                <div style={{ fontSize: '0.76rem', color: 'var(--ink-muted)', marginTop: 2 }}>
                  {ROLE_BLURB[a.role]}
                </div>
              </button>
            ))}
          </div>
        </div>

        <hr style={{ border: 0, borderTop: '1px solid var(--line)', margin: '4px 0' }} />

        <form onSubmit={formSignIn} style={{ display: 'grid', gap: 10 }}>
          <div style={{ fontWeight: 600, fontSize: '0.9rem' }}>Sign in with email</div>
          <input
            className="input"
            type="email"
            placeholder="you@tomatolive.demo"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          <input
            className="input"
            type="password"
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <button className="btn btn-primary" type="submit" disabled={busy}>
            Sign in
          </button>
        </form>
      </section>
    </div>
  );
};
