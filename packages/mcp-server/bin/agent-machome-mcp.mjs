#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { configFromEnv, createServer } from '../src/server.mjs';

// stdout carries the MCP protocol; diagnostics go to stderr only.
try {
  const server = createServer(configFromEnv());
  const stop = async () => { try { await server.shutdownResources(); } finally { process.exit(0); } };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.stdin.on('close', stop);
  await server.connect(new StdioServerTransport());
} catch (error) {
  console.error(`agent-machome-mcp: ${error.message}`);
  process.exit(1);
}
