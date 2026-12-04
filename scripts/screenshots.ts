/**
 * Produces docs/screenshots/* and docs/explain-*.txt from a running stack (docker compose up):
 * drives the public API to create a realistic mix of payments (failover, breaker, decline, DLQ),
 * then captures the Next.js console with Playwright plus SQL evidence cards.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium, Page } from 'playwright';
import { Client } from 'pg';

const API = process.env.API_URL ?? 'http://localhost:3000';
const WEB = process.env.WEB_URL ?? 'http://localhost:3001';
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://payflow:payflow@localhost:5432/payflow';
const OUT = path.resolve(__dirname, '../docs/screenshots');
const DOCS = path.resolve(__dirname, '../docs');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

async function call<T = unknown>(method: string, p: string, body?: unknown, idem = false) {
  const res = await fetch(`${API}${p}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(idem ? { 'idempotency-key': randomUUID() } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

const pay = (currency: string, amount: number, cardToken = 'tok_ok') =>
  call<{ id: string }>('POST', '/payments', { amount, currency, cardToken }, true).then(
    (r) => r.body.id,
  );
const act = (id: string, action: string, body: object = {}) =>
  call('POST', `/payments/${id}/${action}`, body, true);

function card(title: string, subtitle: string, body: string, width = 1180): string {
  return `<html><body style="margin:0;background:#0d1117;font-family:ui-monospace,Consolas,monospace;color:#c9d1d9">
  <div style="padding:20px 26px;width:${width}px">
    <div style="font:600 18px system-ui;color:#58a6ff">${esc(title)}</div>
    <div style="font:13px system-ui;color:#8b949e;margin:4px 0 14px">${esc(subtitle)}</div>
    <pre style="margin:0;font-size:13px;line-height:1.5;white-space:pre-wrap">${body}</pre></div></body></html>`;
}

async function renderCard(page: Page, file: string, html: string): Promise<void> {
  await page.setContent(html);
  await page.screenshot({ path: path.join(OUT, file), fullPage: true });
  console.log('wrote', file);
}

async function waitFor(probe: () => Promise<boolean>, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await probe()) return;
    await sleep(500);
  }
  throw new Error('waitFor timed out');
}

async function main(): Promise<void> {
  fs.mkdirSync(OUT, { recursive: true });
  const pg = new Client({ connectionString: DATABASE_URL });
  await pg.connect();

  await call('POST', '/webhook-endpoints', { url: 'http://localhost:3000/demo/webhook-sink' });
  await call('PUT', '/demo/webhook-sink/mode', { failing: false });
  for (const n of ['iyzisim', 'stripesim']) await call('PUT', `/psps/${n}/mode`, { mode: 'up' });

  // ---- a realistic mix of payments
  const a = await pay('TRY', 125_000);
  await act(a, 'authorize');
  await act(a, 'capture');
  const b = await pay('EUR', 48_900);
  await act(b, 'authorize');
  await act(b, 'capture');
  await act(b, 'refund', { amount: 12_000 });
  const c = await pay('USD', 9_900);
  await act(c, 'authorize');
  await act(c, 'capture');
  await act(c, 'refund');
  const d = await pay('TRY', 7_450, 'tok_declined');
  await act(d, 'authorize');
  const e = await pay('TRY', 310_000);
  await act(e, 'authorize');
  await pay('EUR', 2_500);

  // ---- failover + circuit breaker: iyzisim goes down, TRY traffic shifts to stripesim
  await call('PUT', '/psps/iyzisim/mode', { mode: 'down' });
  let failoverId = '';
  for (let i = 0; i < 3; i++) {
    failoverId = await pay('TRY', 15_000 + i * 1_000);
    await act(failoverId, 'authorize');
  }
  const skipped = await pay('TRY', 18_000);
  await act(skipped, 'authorize'); // breaker is open now -> iyzisim is skipped without a call

  // ---- webhooks: receiver fails -> retries -> dead-letter queue
  await call('PUT', '/demo/webhook-sink/mode', { failing: true });
  const doomed = await pay('TRY', 4_200);
  await act(doomed, 'authorize');
  await waitFor(async () => {
    const dead = (await call<unknown[]>('GET', '/webhook-deliveries?status=dead')).body;
    return dead.length >= 2;
  });

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1480, height: 900 } });

  // ---- 1. console overview (breaker open, dead-letter queue non-empty)
  await page.goto(WEB);
  await page.waitForSelector('text=Webhook deliveries');
  await page.click(`tr:has-text("${failoverId.slice(0, 8)}")`);
  await page.waitForSelector('text=PSP attempts');
  await sleep(1800);
  await page.screenshot({ path: path.join(OUT, '01-console-overview.png') });

  // ---- 2. failover trail for one payment
  const detail = await call<{
    attempts: { operation: string; psp: string; outcome: string; detail: string }[];
  }>('GET', `/payments/${skipped}`);
  const trail = detail.body.attempts
    .map(
      (t) =>
        `  ${t.operation.padEnd(10)} ${t.psp.padEnd(10)} ${t.outcome.padEnd(22)} ${esc(t.detail ?? '')}`,
    )
    .join('\n');
  const health = (
    await call<{ name: string; breaker: string; consecutiveFailures: number }[]>('GET', '/psps')
  ).body;
  const p2 = await browser.newPage({ viewport: { width: 1240, height: 400 } });
  await renderCard(
    p2,
    '02-failover-and-circuit-breaker.png',
    card(
      'PSP failover + circuit breaker',
      'iyzisim is down. After 3 consecutive failures its breaker opens and it is skipped without a network call.',
      `<span style="color:#7ee787">-- attempt trail of the 4th TRY payment (GET /payments/:id)</span>\n${trail}\n\n` +
        `<span style="color:#7ee787">-- GET /psps</span>\n` +
        health
          .map(
            (h) =>
              `  ${h.name.padEnd(10)} breaker=${h.breaker.padEnd(10)} consecutiveFailures=${h.consecutiveFailures}`,
          )
          .join('\n'),
    ),
  );
  await call('PUT', '/psps/iyzisim/mode', { mode: 'up' });

  // ---- 3. concurrency: 20 simultaneous captures of ONE payment
  const race = await pay('EUR', 100_000);
  await act(race, 'authorize');
  const results = await Promise.all(Array.from({ length: 20 }, () => act(race, 'capture')));
  const counts = new Map<string, number>();
  for (const r of results) {
    const k =
      r.status === 200
        ? '200 captured'
        : `${r.status} ${(r.body as { error: { code: string } }).error.code}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const raceEvents = (await call<{ events: { type: string }[] }>('GET', `/payments/${race}`)).body
    .events;
  await renderCard(
    p2,
    '03-concurrent-capture-race.png',
    card(
      '20 parallel capture requests for the same payment (distinct Idempotency-Keys)',
      'SELECT ... FOR UPDATE serialises them: exactly one reaches the PSP.',
      [...counts.entries()].map(([k, n]) => `  ${String(n).padStart(2)} x ${k}`).join('\n') +
        `\n\n  payment.captured events emitted: ${raceEvents.filter((x) => x.type === 'payment.captured').length}`,
    ),
  );

  // ---- 4. webhook deliveries: dead-letter queue evidence, then operator replay
  await call('PUT', '/demo/webhook-sink/mode', { failing: false });
  const dead = (
    await call<{ id: number; eventType: string; attempts: number; lastError: string }[]>(
      'GET',
      '/webhook-deliveries?status=dead',
    )
  ).body;
  const first = dead[0];
  if (first) await call('POST', `/webhook-deliveries/${first.id}/retry`);
  await sleep(2500);
  await page.reload();
  await page.waitForSelector('text=Webhook deliveries');
  await sleep(1800);
  await page.locator('text=Webhook deliveries').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, '04-webhook-dlq-replay.png') });

  // ---- 5. Swagger
  await page.goto(`${API}/docs`);
  await page.waitForSelector('.swagger-ui .opblock-tag');
  await page.screenshot({ path: path.join(OUT, '05-swagger-ui.png') });

  // ---- 6. EXPLAIN: the outbox relay poll over a large, mostly-published table
  console.log('Bulk-loading outbox...');
  await pg.query(`INSERT INTO outbox (aggregate_id, type, payload, created_at, published_at)
                  SELECT gen_random_uuid(), 'payment.captured', '{}'::jsonb, now() - interval '30 days', now() - interval '30 days'
                    FROM generate_series(1, 400000)`);
  await pg.query(`INSERT INTO outbox (aggregate_id, type, payload)
                  SELECT gen_random_uuid(), 'payment.created', '{}'::jsonb FROM generate_series(1, 40)`);
  await pg.query('ANALYZE outbox');
  const claimSql = `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF)
SELECT * FROM outbox
 WHERE published_at IS NULL
 ORDER BY id
 LIMIT 50
 FOR UPDATE SKIP LOCKED`;
  await pg.query('BEGIN');
  const plan = (await pg.query(claimSql)).rows.map((r) => r['QUERY PLAN'] as string);
  await pg.query('ROLLBACK');
  const sizes = (
    await pg.query(`SELECT pg_size_pretty(pg_relation_size('outbox_unpublished_idx')) AS partial,
                           pg_size_pretty(pg_relation_size('outbox_pkey')) AS pkey,
                           (SELECT count(*) FROM outbox) AS total,
                           (SELECT count(*) FROM outbox WHERE published_at IS NULL) AS pending`)
  ).rows[0];
  const explainText = `-- outbox: ${sizes.total} rows, ${sizes.pending} unpublished\n-- partial index outbox_unpublished_idx: ${sizes.partial}   (primary key index: ${sizes.pkey})\n${claimSql};\n\n${plan.join('\n')}\n`;
  fs.writeFileSync(path.join(DOCS, 'explain-outbox-claim.txt'), explainText);
  await renderCard(
    p2,
    '06-explain-outbox-claim.png',
    card(
      'Outbox poll: partial index + FOR UPDATE SKIP LOCKED',
      `${sizes.total} rows, ${sizes.pending} unpublished. Partial index is ${sizes.partial} vs ${sizes.pkey} for the primary key.`,
      `<span style="color:#79c0ff">${esc(claimSql)}</span>\n\n${plan.map(esc).join('\n')}`,
    ),
  );

  const delivered = await pg.query(
    `SELECT status, count(*)::int AS n FROM webhook_deliveries GROUP BY status ORDER BY status`,
  );
  console.log(delivered.rows);
  await browser.close();
  await pg.end();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
