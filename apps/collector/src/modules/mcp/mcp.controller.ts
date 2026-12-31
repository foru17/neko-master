import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { FastifyPluginAsync } from 'fastify';

import { registerMcpTools } from './mcp.tools.js';

const mcpController: FastifyPluginAsync = async (fastify) => {
  // This endpoint is for CLI clients. Reject browser origins, including "null".
  fastify.addHook('onRequest', async (request, reply) => {
    if (request.headers.origin !== undefined) {
      return reply.code(403).send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Origin not allowed' },
      });
    }
  });

  fastify.post('/', async (request, reply) => {
    const server = new McpServer({ name: 'neko-master', version: '1.0.0' });
    registerMcpTools(server, fastify);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);

    // The Node transport owns the response. Fastify still runs auth and parses the request.
    reply.hijack();
    reply.raw.setHeader('Cache-Control', 'no-store');
    reply.raw.setHeader('X-Content-Type-Options', 'nosniff');
    reply.raw.once('close', () => {
      void server.close().catch((error: unknown) => {
        request.log.error({ err: error }, 'Failed to close MCP transport');
      });
    });
    try {
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error: unknown) {
      request.log.error({ err: error }, 'Failed to handle MCP request');
      if (reply.raw.destroyed) return;
      if (reply.raw.headersSent) {
        reply.raw.end();
        return;
      }
      reply.raw.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: 'Internal server error' },
      }));
    }
  });

  fastify.route({
    method: ['GET', 'DELETE'],
    url: '/',
    handler: async (_request, reply) => reply.header('Allow', 'POST').code(405).send({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: 'Method not allowed' },
    }),
  });
};

export default mcpController;
