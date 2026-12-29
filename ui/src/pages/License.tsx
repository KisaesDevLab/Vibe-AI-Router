import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';

interface LicenseView {
  firmName: string | null;
  keyId: string | null;
  from: 'saved' | 'file' | null;
  saved: boolean;
  problems: string[];
}

/**
 * The firm's license key: optional, and it only shows the firm's name at the foot of the menu.
 * The server never sends the saved key back, so the box is always empty at first.
 */
export function LicenseCard({ onChange }: { onChange: () => void }): JSX.Element | null {
  const [view, setView] = useState<LicenseView | null>(null);
  const [key, setKey] = useState('');
  const [done, setDone] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api
      .get<LicenseView>('/admin-api/license')
      .then(setView)
      .catch(() => {}); // no section rather than an error: nothing depends on it
  }, []);

  const run = async (work: () => Promise<LicenseView>, said: string): Promise<void> => {
    setBusy(true);
    setDone('');
    setError('');
    try {
      setView(await work());
      setKey('');
      setDone(said);
      onChange();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the router.');
    } finally {
      setBusy(false);
    }
  };

  if (!view) return null;
  return (
    <div className="card" style={{ marginTop: 16 }} data-testid="license-card">
      <h2>License</h2>
      <p className="sub">
        A license key is optional in this version: it only shows your firm’s name at the foot of the menu. No
        feature depends on it. If your firm has a key for any Vibe app, you can add it here. The key is
        checked on this server and is never sent anywhere.
      </p>
      {view.firmName && (
        <p data-testid="license-holder" style={{ overflowWrap: 'anywhere' }}>
          Licensed to <strong>{view.firmName}</strong>
          <br />
          Key <span className="num">{view.keyId}</span>
          {view.from === 'file' && ', from the key file on the server'}
        </p>
      )}
      {view.problems.map((p) => (
        <p key={p} className="sub">
          {p}
        </p>
      ))}
      <label htmlFor="license-key">License key</label>
      <textarea
        id="license-key"
        rows={4}
        spellCheck={false}
        autoComplete="off"
        placeholder="VMF1."
        value={key}
        onChange={(e) => setKey(e.target.value)}
      />
      <input
        ref={file}
        type="file"
        accept=".vibekey,.vmf,.txt"
        hidden
        data-testid="license-file"
        onChange={(e) => {
          const chosen = e.target.files?.[0];
          e.target.value = '';
          if (!chosen) return;
          setDone('');
          if (chosen.size > 16 * 1024) {
            setError('This file is too big to be a license key.');
            return;
          }
          setError('');
          chosen.text().then(
            (t) => setKey(t.trim()),
            () => setError('The file could not be read.'),
          );
        }}
      />
      {error && (
        <div className="error" role="alert" data-testid="license-error">
          {error}
        </div>
      )}
      {done && (
        <div className="notice" role="status">
          {done}
        </div>
      )}
      <div className="row" style={{ marginTop: 10 }}>
        <button
          className="primary"
          disabled={busy || !key.trim()}
          onClick={() =>
            void run(() => api.put<LicenseView>('/admin-api/license', { key }), 'License key saved.')
          }
        >
          Save key
        </button>
        <button disabled={busy} onClick={() => file.current?.click()}>
          Choose .vibekey file
        </button>
        {view.saved && (
          <button
            className="danger"
            disabled={busy}
            onClick={() => void run(() => api.del<LicenseView>('/admin-api/license'), 'License key removed.')}
          >
            Remove saved key
          </button>
        )}
      </div>
    </div>
  );
}
