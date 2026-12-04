'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  api,
  ApiError,
  Delivery,
  money,
  Payment,
  PaymentDetail,
  Psp,
  Stats,
} from '../lib/api';

const TOKENS = [
  { value: 'tok_ok', label: 'tok_ok (approves)' },
  { value: 'tok_declined', label: 'tok_declined (insufficient funds)' },
  { value: 'tok_expired', label: 'tok_expired (expired card)' },
];

export default function Page() {
  const [payments, setPayments] = useState<Payment[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<PaymentDetail | null>(null);
  const [psps, setPsps] = useState<Psp[]>([]);
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [message, setMessage] = useState<string>('');
  const [form, setForm] = useState({ amount: '125.00', currency: 'TRY', cardToken: 'tok_ok' });

  const refresh = useCallback(async () => {
    try {
      const [p, s, d, st] = await Promise.all([
        api<Payment[]>('GET', '/payments'),
        api<Psp[]>('GET', '/psps'),
        api<Delivery[]>('GET', '/webhook-deliveries?limit=12'),
        api<Stats>('GET', '/stats'),
      ]);
      setPayments(p);
      setPsps(s);
      setDeliveries(d);
      setStats(st);
      if (selected) setDetail(await api<PaymentDetail>('GET', `/payments/${selected}`));
    } catch (e) {
      setMessage(`Cannot reach the API: ${(e as Error).message}`);
    }
  }, [selected]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 1500);
    return () => clearInterval(t);
  }, [refresh]);

  const run = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      setMessage('');
    } catch (e) {
      setMessage(`${label}: ${e instanceof ApiError ? `${e.code} — ${e.message}` : (e as Error).message}`);
    }
    await refresh();
  };

  const create = () =>
    run('Create', async () => {
      const created = await api<Payment>(
        'POST',
        '/payments',
        {
          amount: Math.round(parseFloat(form.amount) * 100),
          currency: form.currency,
          cardToken: form.cardToken,
        },
        true,
      );
      setSelected(created.id);
    });

  const act = (action: string, body: object = {}) =>
    selected && run(action, () => api('POST', `/payments/${selected}/${action}`, body, true));

  return (
    <main>
      <header>
        <h1>payflow</h1>
        <span className="sub">payment orchestration console</span>
        {stats && (
          <div className="stats">
            <Stat label="outbox pending" value={stats.outbox.pending} />
            <Stat label="queue waiting" value={stats.queue.waiting + stats.queue.delayed} />
            <Stat label="delivered" value={stats.deliveries.delivered ?? 0} />
            <Stat label="dead-letter" value={stats.queue.deadLetter} warn />
          </div>
        )}
      </header>
      {message && <div className="banner">{message}</div>}

      <div className="grid">
        <section>
          <h2>New payment</h2>
          <div className="form">
            <input
              aria-label="amount"
              value={form.amount}
              onChange={(e) => setForm({ ...form, amount: e.target.value })}
            />
            <select
              aria-label="currency"
              value={form.currency}
              onChange={(e) => setForm({ ...form, currency: e.target.value })}
            >
              {['TRY', 'EUR', 'USD'].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
            <select
              aria-label="card token"
              value={form.cardToken}
              onChange={(e) => setForm({ ...form, cardToken: e.target.value })}
            >
              {TOKENS.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
            <button onClick={() => void create()}>Create</button>
          </div>

          <h2>Payments</h2>
          <table>
            <thead>
              <tr>
                <th>Payment</th>
                <th>Amount</th>
                <th>PSP</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {payments.map((p) => (
                <tr
                  key={p.id}
                  className={p.id === selected ? 'sel' : ''}
                  onClick={() => setSelected(p.id)}
                >
                  <td className="mono">{p.id.slice(0, 8)}</td>
                  <td>{money(p.amount, p.currency)}</td>
                  <td>{p.psp ?? '—'}</td>
                  <td>
                    <span className={`badge ${p.status}`}>{p.status}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section>
          <h2>Payment detail</h2>
          {!detail ? (
            <p className="muted">Select a payment.</p>
          ) : (
            <>
              <div className="detail-head">
                <span className="mono">{detail.id}</span>
                <span className={`badge ${detail.status}`}>{detail.status}</span>
              </div>
              <div className="actions">
                <button disabled={detail.status !== 'created'} onClick={() => void act('authorize')}>
                  Authorize
                </button>
                <button disabled={detail.status !== 'authorized'} onClick={() => void act('capture')}>
                  Capture
                </button>
                <button
                  disabled={detail.status !== 'captured'}
                  onClick={() => void act('refund', { amount: Math.max(1, Math.floor(detail.amount / 4)) })}
                >
                  Refund 25%
                </button>
                <button disabled={detail.status !== 'captured'} onClick={() => void act('refund')}>
                  Refund rest
                </button>
              </div>
              <p>
                {money(detail.amount, detail.currency)} · captured {money(detail.capturedAmount, detail.currency)} ·
                refunded {money(detail.refundedAmount, detail.currency)}
                {detail.failureCode && <span className="err"> · {detail.failureCode}</span>}
              </p>
              <h3>Timeline (outbox events)</h3>
              <ol className="timeline">
                {detail.events.map((e) => (
                  <li key={e.id}>
                    <b>{e.type}</b> <span className="muted">{e.publishedAt ? '→ relayed' : '· pending'}</span>
                  </li>
                ))}
              </ol>
              <h3>PSP attempts (routing &amp; failover)</h3>
              <table className="compact">
                <tbody>
                  {detail.attempts.map((a) => (
                    <tr key={a.id}>
                      <td>{a.operation}</td>
                      <td>{a.psp}</td>
                      <td>
                        <span className={`pill ${a.outcome}`}>{a.outcome.replaceAll('_', ' ')}</span>
                      </td>
                      <td className="muted">{a.latencyMs} ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </section>

        <section>
          <h2>PSP health</h2>
          {psps.map((p) => (
            <div key={p.name} className="psp">
              <div>
                <b>{p.name}</b> <span className={`pill breaker-${p.breaker}`}>circuit {p.breaker.replace('_', '-')}</span>
              </div>
              <div className="seg">
                {(['up', 'slow', 'down'] as const).map((m) => (
                  <button
                    key={m}
                    className={p.mode === m ? 'on' : ''}
                    onClick={() => void run('PSP', () => api('PUT', `/psps/${p.name}/mode`, { mode: m }))}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>
          ))}
          <h2>Webhook deliveries</h2>
          <table className="compact">
            <tbody>
              {deliveries.map((d) => (
                <tr key={d.id}>
                  <td className="mono">#{d.id}</td>
                  <td>{d.eventType}</td>
                  <td>
                    <span className={`pill d-${d.status}`}>{d.status}</span>
                  </td>
                  <td className="muted">
                    {d.attempts}× {d.lastError ?? ''}
                  </td>
                  <td>
                    {d.status === 'dead' && (
                      <button className="small" onClick={() => void run('Replay', () => api('POST', `/webhook-deliveries/${d.id}/retry`))}>
                        replay
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>
    </main>
  );
}

function Stat({ label, value, warn }: { label: string; value: number; warn?: boolean }) {
  return (
    <div className={`stat ${warn && value > 0 ? 'warn' : ''}`}>
      <b>{value}</b>
      <span>{label}</span>
    </div>
  );
}
