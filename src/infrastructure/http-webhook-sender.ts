import { WebhookSender } from '../application/ports';

export class FetchWebhookSender implements WebhookSender {
  async post(req: {
    url: string;
    body: string;
    headers: Record<string, string>;
    timeoutMs: number;
  }): Promise<{ status: number }> {
    const res = await fetch(req.url, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
      signal: AbortSignal.timeout(req.timeoutMs),
      redirect: 'manual', // never follow redirects: the signed body must only go where it was registered
    });
    await res.arrayBuffer().catch(() => undefined);
    return { status: res.status };
  }
}
