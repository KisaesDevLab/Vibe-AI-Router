import { useEffect, useState } from 'react';
import { api, type Me } from './api';
import { Login } from './pages/Login';
import { Dashboard } from './pages/Dashboard';
import { Costs } from './pages/Costs';
import { Providers } from './pages/Providers';
import { Catalog } from './pages/Catalog';
import { Policies } from './pages/Policies';
import { Settings } from './pages/Settings';
import { Audit } from './pages/Audit';
import { Tokens } from './pages/Tokens';
import { Compliance } from './pages/Compliance';

const PAGES = [
  ['dashboard', 'Dashboard'],
  ['costs', 'Costs'],
  ['providers', 'Providers'],
  ['catalog', 'Model catalog'],
  ['policies', 'Policies'],
  ['tokens', 'App tokens'],
  ['audit', 'Audit log'],
  ['compliance', 'Compliance'],
  ['settings', 'Firm settings'],
] as const;

type PageKey = (typeof PAGES)[number][0];

function useHashPage(): PageKey {
  const [page, setPage] = useState<PageKey>((location.hash.slice(1) as PageKey) || 'dashboard');
  useEffect(() => {
    const onHash = (): void => setPage((location.hash.slice(1) as PageKey) || 'dashboard');
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return PAGES.some(([k]) => k === page) ? page : 'dashboard';
}

export function App(): JSX.Element {
  const [me, setMe] = useState<Me | null | undefined>(undefined); // undefined = loading
  const [zeroCloud, setZeroCloud] = useState<boolean | undefined>(undefined);
  const page = useHashPage();

  useEffect(() => {
    api
      .get<Me>('/admin-api/auth/me')
      .then(setMe)
      .catch(() => setMe(null));
  }, []);

  // after a license key is saved or removed; a failure leaves the menu as it was
  const refreshMe = (): void => {
    api
      .get<Me>('/admin-api/auth/me')
      .then(setMe)
      .catch(() => {});
  };

  useEffect(() => {
    if (!me) return;
    api
      .get<{ zeroCloud: boolean }>('/admin-api/dashboard/health')
      .then((h) => setZeroCloud(h.zeroCloud))
      .catch(() => {});
  }, [me, page]);

  if (me === undefined) return <div />;
  if (me === null) return <Login onLogin={setMe} />;

  return (
    <div className="shell">
      <nav className="sidebar" aria-label="Main">
        <div className="brand">
          vibe-ai-router
          <small>AI egress control</small>
        </div>
        {PAGES.map(([key, label]) => (
          <a key={key} href={`#${key}`} className={page === key ? 'active' : ''}>
            {label}
          </a>
        ))}
        <div className="foot">
          <div style={{ marginBottom: 6 }}>{me.email}</div>
          <button
            onClick={() => {
              void api.post('/admin-api/auth/logout').then(() => setMe(null));
            }}
          >
            Sign out
          </button>
          {me.licensedTo && <div className="licensed">Licensed to {me.licensedTo}</div>}
        </div>
      </nav>
      <div className="main">
        <div className="topbar">
          {zeroCloud !== undefined && (
            <span className={`lamp ${zeroCloud ? 'local' : 'cloud'}`} title="Data boundary status">
              <span className="dot" />
              {zeroCloud ? 'FULLY LOCAL — no cloud providers configured' : 'CLOUD PROVIDERS ACTIVE'}
            </span>
          )}
          <span className="firm">{me.firm}</span>
        </div>
        <div className="content">
          {page === 'dashboard' && <Dashboard />}
          {page === 'costs' && <Costs />}
          {page === 'providers' && <Providers />}
          {page === 'catalog' && <Catalog />}
          {page === 'policies' && <Policies />}
          {page === 'tokens' && <Tokens />}
          {page === 'audit' && <Audit />}
          {page === 'compliance' && <Compliance />}
          {page === 'settings' && (
            <Settings
              license={me.role === 'admin' && me.licensedTo !== undefined}
              onLicenseChange={refreshMe}
            />
          )}
        </div>
      </div>
    </div>
  );
}
