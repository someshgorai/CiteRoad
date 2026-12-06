import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';

interface HealthPayload {
  status: string;
  service: string;
  tagline: string;
  timestamp: string;
}

describe('GET /health', () => {
  it('returns 200 OK with service status and timestamp', async () => {
    const app = createApp();
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/health`);
      expect(response.status).toBe(200);

      const body = (await response.json()) as HealthPayload;
      expect(body.status).toBe('ok');
      expect(body.service).toBe('citeroad-api');
      expect(body.tagline).toBe('Every answer, cited to the page.');
      expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    }
  });
});
