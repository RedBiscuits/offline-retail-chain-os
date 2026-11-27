import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../utils/errors.js';

export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError | AppError | Error, _request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof AppError) {
      if (error.headers) {
        reply.headers(error.headers);
      }
      return reply.status(error.statusCode).send({
        error: {
          code: error.name,
          message: error.message,
          statusCode: error.statusCode,
          details: error.details,
        },
      });
    }

    if ('validation' in error && error.validation) {
      return reply.status(400).send({
        error: {
          code: 'ValidationError',
          message: error.message,
          statusCode: 400,
          details: error.validation,
        },
      });
    }

    const statusCode = ('statusCode' in error && typeof error.statusCode === 'number')
      ? error.statusCode
      : 500;

    return reply.status(statusCode).send({
      error: {
        code: error.name || 'InternalServerError',
        message: statusCode >= 500 ? 'An unexpected internal error occurred' : error.message,
        statusCode,
      },
    });
  });
}
