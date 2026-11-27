import { describe, it, expect } from 'vitest';
import { buildPosAndHqApp } from '../src/server';

describe('POS Register & Head-Office Control Room UI', () => {
  it('serves the 8-branch HQ Control Room and handles partition/reconnect transitions', async () => {
    const ctx = await buildPosAndHqApp();

    const htmlRes = await ctx.app.inject({ method: 'GET', url: '/' });
    expect(htmlRes.statusCode).toBe(200);
    expect(htmlRes.body).toContain('Multi-Branch Offline POS Register & Head-Office Control Room');
    expect(htmlRes.body).toContain('branch-01');
    expect(htmlRes.body).toContain('branch-08');

    const partRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/branches/branch-03/partition',
    });
    expect(JSON.parse(partRes.body).linkMode).toBe('PARTITIONED');

    const recRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/branches/branch-03/reconnect',
    });
    expect(JSON.parse(recRes.body).skippedOffline).toBe(false);

    await ctx.close();
  });
});
