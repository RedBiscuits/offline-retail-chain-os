import { Agent, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { drainingPlugin } from '../../src/plugins/draining.js';
import { Gate } from '../helpers/sync.js';

interface HttpResult {
  readonly status: number;
  readonly connection?: string;
  readonly body: string;
}

describe('drainingPlugin (real HTTP server)', () => {
  let app: FastifyInstance;
  let gate: Gate;
  let port: number;
  let agent: Agent;

  function get(path: string): Promise<HttpResult> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { port, path, agent, host: '127.0.0.1' },
        (res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => (body += chunk.toString()));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              connection: res.headers.connection,
              body,
            }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    });
  }

  beforeEach(async () => {
    gate = new Gate();
    agent = new Agent({ keepAlive: true, maxSockets: 1 });
    app = Fastify({ logger: false });
    await app.register(drainingPlugin);
    app.get('/slow', async () => {
      await gate.pass();
      return { done: true };
    });
    app.get('/fast', async () => ({ fast: true }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    gate.open();
    agent.destroy();
    await app.close();
  });

  it('serves normally and keeps connections alive before draining', async () => {
    const res = await get('/fast');

    expect(res.status).toBe(200);
    expect(res.connection).toBe('keep-alive');
    expect(app.isDraining).toBe(false);
  });

  it('finishes in-flight requests, then resolves once all connections are closed', async () => {
    const inFlight = get('/slow');
    await gate.waitForWaiting(1);

    let drained = false;
    const draining = app.startDraining().then(() => (drained = true));
    expect(app.isDraining).toBe(true);
    await Promise.resolve();
    expect(drained).toBe(false);

    gate.open();
    const res = await inFlight;
    await draining;

    expect(res).toMatchObject({ status: 200, connection: 'close' });
    expect(JSON.parse(res.body)).toEqual({ done: true });
    expect(drained).toBe(true);
  });

  it('refuses new connections once draining', async () => {
    await get('/fast');
    agent.destroy(); // force a brand-new TCP connection
    agent = new Agent({ keepAlive: true, maxSockets: 1 });

    await app.startDraining();

    await expect(get('/fast')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('closes idle keep-alive connections right away instead of waiting for their timeout', async () => {
    await get('/fast'); // leaves an idle keep-alive connection open
    const [socket] = Object.values(agent.freeSockets).flat();
    expect(socket).toBeDefined();
    const closed = new Promise<void>((resolve) =>
      socket?.once('close', () => resolve()),
    );

    await app.startDraining();
    await closed;
  });

  it('answers any request that still reaches the app while draining with 503', async () => {
    void app.startDraining();

    const res = await app.inject({ method: 'GET', url: '/fast' });

    expect(res.statusCode).toBe(503);
    expect(res.headers.connection).toBe('close');
    expect(res.json().error).toMatchObject({
      code: 'ServiceUnavailableError',
      message: 'Server is shutting down',
    });
  });

  it('is idempotent', async () => {
    expect(app.startDraining()).toBe(app.startDraining());
    await app.startDraining();
  });
});
