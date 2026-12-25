import React, { useEffect, useState } from 'react';
import type { AuthUser } from './lib/api';
import { LoginPage } from './pages/LoginPage';
import { CustomerPage } from './pages/CustomerPage';
import { RestaurantPage } from './pages/RestaurantPage';
import { RiderPage } from './pages/RiderPage';
import { OpsPage } from './pages/OpsPage';

const STORAGE_TOKEN = 'tomato_live_token';
const STORAGE_USER = 'tomato_live_user';
const STORAGE_THEME = 'tomato_live_theme';

export default function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(
    () => (localStorage.getItem(STORAGE_THEME) as 'light' | 'dark') || 'light',
  );
  const [token, setToken] = useState<string | null>(() => localStorage.getItem(STORAGE_TOKEN));
  const [user, setUser] = useState<AuthUser | null>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_USER);
      return raw ? (JSON.parse(raw) as AuthUser) : null;
    } catch {
      return null;
    }
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(STORAGE_THEME, theme);
  }, [theme]);

  const handleLogin = (newToken: string, newUser: AuthUser) => {
    setToken(newToken);
    setUser(newUser);
    localStorage.setItem(STORAGE_TOKEN, newToken);
    localStorage.setItem(STORAGE_USER, JSON.stringify(newUser));
  };

  const handleLogout = () => {
    setToken(null);
    setUser(null);
    localStorage.removeItem(STORAGE_TOKEN);
    localStorage.removeItem(STORAGE_USER);
  };

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-dot" aria-hidden="true" />
          <span className="display" style={{ fontSize: '1.25rem' }}>Tomato Live</span>
          {user && <span className="pill pill-red">{user.role}</span>}
        </div>
        <div className="topbar-actions">
          <a className="btn btn-sm" href="/docs" target="_blank" rel="noreferrer" style={{ textDecoration: 'none' }}>
            API /docs
          </a>
          <button
            className="btn btn-sm"
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
          >
            {theme === 'light' ? 'Charcoal' : 'Cream'}
          </button>
          {user && (
            <button className="btn btn-sm" onClick={handleLogout}>
              Sign out
            </button>
          )}
        </div>
      </header>

      <main className="main">
        {!token || !user ? (
          <LoginPage onLogin={handleLogin} />
        ) : user.role === 'customer' ? (
          <CustomerPage token={token} user={user} />
        ) : user.role === 'restaurant' ? (
          <RestaurantPage token={token} />
        ) : user.role === 'rider' ? (
          <RiderPage token={token} user={user} />
        ) : (
          <OpsPage token={token} />
        )}
      </main>
    </div>
  );
}
