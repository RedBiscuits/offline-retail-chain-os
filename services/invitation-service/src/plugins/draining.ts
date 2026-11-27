import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';

declare module 'fastify' {
  interface FastifyInstance {
    /**
     * Stops accepting work: closes the listening socket (no new connections),
     * answers new requests on open keep-alive connections with 503, and closes
     * connections after their in-flight response. Resolves once every HTTP
     * connection has finished. Idempotent.
     */
    startDraining(): Promise<void>;
    readonly isDraining: boolean;
  }
}

const drainingPluginImpl: FastifyPluginAsync = async (app) => {
  let drained: Promise<void> | null = null;

  app.decorate('isDraining', {
    getter: () => drained !== null,
  });

  app.decorate('startDraining', (): Promise<void> => {
    drained ??= new Promise<void>((resolve) => {
      // Calls back once all connections closed (or immediately with
      // ERR_SERVER_NOT_RUNNING when the app never listened).
      app.server.close(() => resolve());
    });
    return drained;
  });

  // Global hooks run before route hooks (including auth), so nothing new starts.
  app.addHook('onRequest', async (_request, reply) => {
    if (drained) {
      reply.header('connection', 'close');
      return reply.code(503).send({
        error: {
          code: 'ServiceUnavailableError',
          message: 'Server is shutting down',
          statusCode: 503,
        },
      });
    }
  });

  // In-flight requests finishing during the drain must not keep their
  // keep-alive connection open, or server.close() would wait for its timeout.
  app.addHook('onSend', async (_request, reply, payload) => {
    if (drained) {
      reply.header('connection', 'close');
    }
    return payload;
  });
};

export const drainingPlugin = fp(drainingPluginImpl, {
  name: 'invitation-service-draining',
  fastify: '5.x',
});
