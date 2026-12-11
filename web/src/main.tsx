import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

type Player = { id: string; email: string };
type Offer = {
  id: string;
  game: string;
  category: string;
  name: string;
  priceCents: number;
  opensAt: string;
  stock: number;
  available: number;
};
type Hold = {
  id: string;
  offerId: string;
  quantity: number;
  unitPriceCents: number;
  expiresAt: string;
  state: string;
  serverNow: string;
  name?: string;
};
type Purchase = {
  id: string;
  offer: string;
  quantity: number;
  time: string;
  status: string;
  unitPriceCents: number;
  amountCents: number;
};
type View = 'store' | 'purchases' | 'checkout';

async function api<T>(path: string, body?: object): Promise<T> {
  const res = await fetch(
    '/api/' + path,
    body
      ? {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }
      : undefined,
  );
  const payload = await res.json();
  if (!res.ok) throw new Error(payload.message ?? 'Something went wrong.');
  return payload as T;
}

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const cost = (cents: number) => dollars.format(cents / 100);
const showDate = (date: string) => new Date(date).toLocaleString();
const remaining = (expires: string, now: number) =>
  Math.max(0, Math.ceil((Date.parse(expires) - now) / 1000));

function timeLeft(seconds: number) {
  const [hours, minutes, secs] = [
    Math.floor(seconds / 3600),
    Math.floor(seconds / 60) % 60,
    seconds % 60,
  ];
  return (
    (hours ? hours + ':' : '') +
    String(minutes).padStart(2, '0') +
    ':' +
    String(secs).padStart(2, '0')
  );
}

function App() {
  const [view, setView] = useState<View>('store');
  const [player, setPlayer] = useState<Player | null>(null);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [hold, setHold] = useState<Hold | null>(null);
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [quantities, setQuantities] = useState<Record<string, number>>({});

  const [query, setQuery] = useState('');
  const [game, setGame] = useState('');
  const [category, setCategory] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [live, setLive] = useState(false);

  const [now, setNow] = useState(Date.now);
  const offset = useRef(0);

  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const authHeading = useRef<HTMLHeadingElement>(null);
  const focused = useRef<HTMLInputElement>(null);

  const sync = useCallback((serverNow: string) => {
    offset.current = Date.parse(serverNow) - Date.now();
    setNow(Date.now() + offset.current);
  }, []);

  const catalog = useCallback(async () => {
    const data = await api<{ offers: Offer[]; serverNow: string }>('offers');
    setOffers(data.offers);
    sync(data.serverNow);
  }, [sync]);

  useEffect(() => {
    let mounted = true;
    Promise.all([
      api<{ player: Player | null }>('session'),
      api<{ offers: Offer[]; serverNow: string }>('offers'),
    ])
      .then(async ([session, data]) => {
        if (!mounted) return;
        setPlayer(session.player);
        setOffers(data.offers);
        sync(data.serverNow);
        const url = new URL(window.location.href);
        const checkout = url.searchParams.get('checkout');
        if (!checkout || !session.player) return;
        const returned = await api<Hold>('reservations/' + encodeURIComponent(checkout));
        if (!mounted) return;
        sync(returned.serverNow);
        setHold(returned);
        if (returned.state === 'completed' || returned.state === 'refund_pending') {
          const history = await api<{ purchases: Purchase[] }>('purchases');
          if (!mounted) return;
          setPurchases(history.purchases);
          setView('purchases');
          setNotice(
            returned.state === 'completed'
              ? 'Payment confirmed by the provider.'
              : 'Payment recorded. A refund is pending.',
          );
        } else {
          setView('checkout');
          if (returned.state === 'declined') setNotice('Payment declined. Units were released.');
        }
        url.searchParams.delete('checkout');
        window.history.replaceState(null, '', url.href);
      })
      .catch((e) => {
        if (mounted) setError(String(e.message));
      })
      .finally(() => {
        if (mounted) setReady(true);
      });
    const interval = window.setInterval(() => setNow(Date.now() + offset.current), 250);
    return () => {
      mounted = false;
      window.clearInterval(interval);
    };
  }, [sync]);

  const secs = hold ? remaining(hold.expiresAt, now) : 0;
  useEffect(() => {
    if (hold?.state === 'pending' && secs === 0) {
      setHold({ ...hold, state: 'expired' });
      setNotice('Reservation expired. Units are available again.');
      void catalog().catch((e) => setError(String(e.message)));
    }
  }, [hold, secs, catalog]);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }

  function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void perform(async () => {
      const data = await api<{ player: Player }>('login', {
        email: form.get('email'),
        password: form.get('password'),
      });
      setPlayer(data.player);
      setNotice('Signed in.');
    });
  }

  const goStore = () =>
    void perform(async () => {
      setView('store');
      await catalog();
    });

  const goPurchases = () =>
    void perform(async () => {
      const data = await api<{ purchases: Purchase[] }>('purchases');
      setPurchases(data.purchases);
      setView('purchases');
    });

  const signOut = () =>
    void perform(async () => {
      await api('logout', {});
      setPlayer(null);
      setHold(null);
      setPurchases([]);
      setView('store');
    });

  function makeHold(item: Offer) {
    if (!player) {
      setError('Sign in before reserving units.');
      authHeading.current?.scrollIntoView({ block: 'center' });
      focused.current?.focus();
      return;
    }
    void perform(async () => {
      const data = await api<Hold>('reservations', {
        offerId: item.id,
        quantity: quantities[item.id] ?? 1,
      });
      sync(data.serverNow);
      setHold({ ...data, name: item.name });
      setView('checkout');
      await catalog();
    });
  }

  function openProviderCheckout() {
    if (!hold) return;
    void perform(async () => {
      const checkout = await api<{ checkoutUrl: string }>('checkouts', { reservationId: hold.id });
      window.location.assign(checkout.checkoutUrl);
    });
  }

  const invalidDate = Boolean(from && to && from > to);
  const filtered = invalidDate
    ? []
    : offers.filter((o) => {
        const opens = Date.parse(o.opensAt),
          day = o.opensAt.slice(0, 10);
        return (
          o.name.toLowerCase().includes(query.trim().toLowerCase()) &&
          (!game || o.game === game) &&
          (!category || o.category === category) &&
          (!from || day >= from) &&
          (!to || day <= to) &&
          (!live || (opens <= now && o.available > 0))
        );
      });

  return (
    <>
      <header className="top">
        <div className="wrap top-inner">
          <button className="brand" onClick={goStore} disabled={busy}>
            <span className="mark">◆</span> DropVault <small>LITE</small>
          </button>
          <nav aria-label="Main navigation">
            <button
              className={view === 'store' ? 'nav-active' : ''}
              onClick={goStore}
              disabled={busy}
            >
              Store
            </button>
            {hold && (
              <button
                className={view === 'checkout' ? 'nav-active' : ''}
                onClick={() => setView('checkout')}
                disabled={busy}
              >
                Reservation
              </button>
            )}
            {player && (
              <>
                <button
                  className={view === 'purchases' ? 'nav-active' : ''}
                  onClick={goPurchases}
                  disabled={busy}
                >
                  My purchases
                </button>
                <button onClick={signOut} disabled={busy}>
                  Sign out
                </button>
              </>
            )}
          </nav>
        </div>
      </header>
      <main className="wrap">
        {view === 'store' && (
          <div className="hero">
            <span className="tag">LIMITED IN-GAME OFFERS</span>
            <h1>Pick your next drop.</h1>
            <p>
              Reserve units while stock lasts. A purchase is final only after the provider confirms
              payment.
            </p>
          </div>
        )}
        {ready && !player && view === 'store' && (
          <section className="sheet login">
            <h2 ref={authHeading}>Player sign-in</h2>
            <form onSubmit={login}>
              <label>
                Email
                <input ref={focused} name="email" type="email" required autoComplete="username" />
              </label>
              <label>
                Password
                <input name="password" type="password" required autoComplete="current-password" />
              </label>
              <button className="primary" disabled={busy}>
                Sign in
              </button>
            </form>
            <small>
              Demo: nova@dropvault.test or ember@dropvault.test · password: demo-dropvault
            </small>
          </section>
        )}
        {player && <p className="account">Signed in as {player.email}</p>}
        {error && (
          <p className="message error" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="message" role="status">
            {notice}
          </p>
        )}
        {!ready && <p role="status">Loading the vault…</p>}
        {view === 'store' && ready && (
          <section aria-labelledby="browse">
            <div className="section-title">
              <h2 id="browse">Browse drops</h2>
              <button onClick={() => void perform(catalog)} disabled={busy}>
                Refresh stock
              </button>
            </div>
            <div className="sheet filters">
              <label>
                Search by name
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="e.g. Comet"
                />
              </label>
              <label>
                Game
                <select aria-label="Game" value={game} onChange={(e) => setGame(e.target.value)}>
                  <option value="">All games</option>
                  {[...new Set(offers.map((o) => o.game))].sort().map((g) => (
                    <option key={g}>{g}</option>
                  ))}
                </select>
              </label>
              <label>
                Category
                <select
                  aria-label="Category"
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                >
                  <option value="">All categories</option>
                  {[...new Set(offers.map((o) => o.category))].sort().map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
              <label>
                Opens from (UTC)
                <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
              </label>
              <label>
                Opens through (UTC)
                <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
              </label>
              <label className="checkbox">
                <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
                {' Live only'}
              </label>
            </div>
            {invalidDate ? (
              <p role="alert">The end date must be on or after the start date.</p>
            ) : (
              <p className="count">
                {filtered.length} {filtered.length === 1 ? 'drop' : 'drops'}
              </p>
            )}
            <div className="cards">
              {filtered.map((item) => {
                const waiting = remaining(item.opensAt, now);
                const isOpen = Date.parse(item.opensAt) <= now;
                return (
                  <article className="sheet drop" key={item.id}>
                    <div className="split">
                      <span className="tag">
                        {item.game} · {item.category}
                      </span>
                      <span className={'badge ' + (isOpen && item.available ? 'live' : '')}>
                        {!isOpen ? 'Upcoming' : item.available ? 'Live' : 'Sold out'}
                      </span>
                    </div>
                    <h3>{item.name}</h3>
                    <p className="price">{cost(item.priceCents)}</p>
                    <p>
                      {!isOpen
                        ? 'Opens in ' + timeLeft(waiting)
                        : item.available + ' of ' + item.stock + ' available'}
                    </p>
                    <small title="Local opening time">{showDate(item.opensAt)}</small>
                    <div className="purchase-row">
                      <label>
                        Qty
                        <select
                          aria-label={'Quantity for ' + item.name}
                          value={quantities[item.id] ?? 1}
                          onChange={(e) =>
                            setQuantities({ ...quantities, [item.id]: Number(e.target.value) })
                          }
                          disabled={!isOpen || !item.available || busy}
                        >
                          {[1, 2, 3].map((q) => (
                            <option key={q} disabled={q > item.available}>
                              {q}
                            </option>
                          ))}
                        </select>
                      </label>
                      <button
                        className="primary"
                        onClick={() => makeHold(item)}
                        disabled={!isOpen || item.available < (quantities[item.id] ?? 1) || busy}
                      >
                        Reserve
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
            {!invalidDate && !filtered.length && <p>No drops match these filters.</p>}
          </section>
        )}
        {view === 'checkout' && hold && (
          <section className="sheet focus">
            <span className="tag">MOCK PAYMENT PROVIDER</span>
            <h1>Checkout</h1>
            <p>
              {hold.quantity} × {hold.name ?? 'reserved offer'}
              {' · '}
              <strong>{cost(hold.quantity * hold.unitPriceCents)}</strong>
            </p>
            <p>
              {hold.state === 'pending'
                ? 'Reservation expires in ' + timeLeft(secs)
                : hold.state === 'expired'
                  ? 'Reservation expired'
                  : hold.state === 'declined'
                    ? 'Payment declined'
                    : hold.state === 'refund_pending'
                      ? 'Payment recorded. Refund pending.'
                      : 'Purchase confirmed'}
            </p>
            <p>
              No money is charged. The simulated provider sends a webhook to confirm your purchase.
            </p>
            {hold.state === 'pending' && secs > 0 && (
              <div className="actions">
                <button className="primary" onClick={openProviderCheckout} disabled={busy}>
                  Continue to mock provider
                </button>
              </div>
            )}
            <button onClick={goStore} disabled={busy}>
              Back to store
            </button>
          </section>
        )}
        {view === 'purchases' && (
          <section className="sheet focus">
            <span className="tag">PLAYER ACCOUNT</span>
            <h1>My purchases</h1>
            {purchases.length ? (
              <ul className="orders">
                {purchases.map((p) => (
                  <li key={p.id}>
                    <div>
                      <strong>{p.offer}</strong>
                      <small>{showDate(p.time)}</small>
                    </div>
                    <div>
                      {p.status === 'refund_pending'
                        ? 'Payment: ' + cost(p.amountCents)
                        : p.quantity + ' × ' + cost(p.unitPriceCents)}
                    </div>
                    <span className={p.status === 'confirmed' ? 'badge live' : 'badge'}>
                      {p.status === 'refund_pending' ? 'Refund pending' : p.status}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p>No purchases yet.</p>
            )}
          </section>
        )}
      </main>
      <footer className="wrap">DropVault Lite · Demo store · No real payments</footer>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
