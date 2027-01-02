import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { WalletPalette } from '@ender/design';
import { useStore } from '@ender/react';

import { Button, Field, IconButton, Notice, useLandscape } from '../ui';
import { Valley, ValleyControls } from './Valley';
import { WebEndy } from './WebEndy';
import { useWallet } from '../wallet';

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Where Endy was on the page when it went away: home's Endy starts there. Null when the lock page was not the page before. */
let stood: DOMRect | null = null;
/** Gives that place one time. */
export const takeEndy = (): DOMRect | null => {
  const at = stood;
  stood = null;
  return at;
};

/** The picture of the web's lock page. `opens`: over home, where it opens as a circle. */
export const LockLandscape = ({ palette, opens }: { palette?: WalletPalette; opens?: boolean }) => (
  <div aria-hidden="true" className={`lock-landscape landscape${opens ? ' opens' : ''}`} style={useLandscape('', 'lock', palette ?? 'Forest')} />
);

/** `opening`: the password was right, and the wallet's data opens now. */
export const Unlock = ({ palette, opening = false }: { palette?: WalletPalette; opening?: boolean }) => {
  const wallet = useWallet();
  const vault = useStore(wallet.vault);
  const page = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const endy = page.current?.querySelector('.valley-endy');
    stood = null;
    return () => {
      stood = endy?.getBoundingClientRect() ?? null;
    };
  }, []);
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = opening || vault.busy === 'unlock';

  const unlock = (e: FormEvent): void => {
    e.preventDefault();
    if (!password || busy) return;
    setError(null);
    wallet.vault.unlock(password).catch((err) => setError(message(err)));
  };
  // A cancelled prompt is not an error: the page stays as it is.
  const quick = (): void => void wallet.vault.quickUnlock().catch((err) => setError(message(err)));
  // The prompt gives the same answer for a cancel and for a passkey that is gone: after one, the user can choose among all.
  const [other, setOther] = useState(false);
  const withPasskey = (any = false): void => {
    setError(null);
    wallet.vault.unlockWithPasskey(any).then(
      (opened) => opened || setOther(true),
      (err) => {
        setError(message(err));
        setOther(true);
      },
    );
  };

  return (
    <main ref={page} className="page unlock" data-screen="unlock">
      {__WEB__ ? (
        <>
          <LockLandscape palette={palette} />
          <header className="lock-header"><ValleyControls /></header>
        </>
      ) : <Valley awake={busy} />}
      <div className="unlock-card">
        {__WEB__ && <WebEndy valley sleeping={!busy} />}
        <h1 className="center">Welcome back</h1>
        <p className="lead center">Unlock your wallet to continue</p>
        {vault.passkey ? (
          <div className="page-actions">
            {error && <Notice tone="negative" title="It did not open">{error}</Notice>}
            <Button size="lg" block busy={busy} onClick={() => withPasskey()}>
              {busy ? 'Unlocking…' : 'Unlock with your passkey'}
            </Button>
            {other && (
              <Button variant="secondary" size="lg" block disabled={busy} onClick={() => withPasskey(true)}>
                Choose another passkey
              </Button>
            )}
          </div>
        ) : (
          <form className="page-actions" onSubmit={unlock}>
            <Field
              label="Password"
              hideLabel
              placeholder="Password"
              icon="lock"
              type={show ? 'text' : 'password'}
              autoComplete="current-password"
              autoFocus
              value={password}
              onText={setPassword}
              error={error}
              trailing={<IconButton icon="show" tabIndex={-1} label={show ? 'Hide the password' : 'Show the password'} aria-pressed={show} onClick={() => setShow(!show)} />}
            />
            <Button type="submit" size="lg" block busy={busy} disabled={!password}>
              {busy ? 'Unlocking…' : 'Unlock'}
            </Button>
            {vault.quickUnlock && (
              <Button variant="secondary" size="lg" block disabled={busy} onClick={quick}>
                Unlock with a passkey
              </Button>
            )}
          </form>
        )}
      </div>
    </main>
  );
};
