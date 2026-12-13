// Zero-dependency stdio MCP bridge for Antigravity ACP & Claude CLI -> ephemeral per-turn Unix-socket HTTP MCP endpoint.
// Includes memory-bounded NDJSON framing, single-listener backpressure writing, and Antigravity JSON Schema normalization.
import http from 'node:http';
import { BackpressureWriter, NdjsonFramer } from '../../session-host/transport/ndjson-framer.ts';
import { normalizeMcpToolForStrictSchema } from '../../session-host/transport/mcp-bridge-server.ts';

const socketPath = process.env.ANYWHERE_MCP_SOCKET;
const endpoint = process.env.ANYWHERE_MCP_URL;
const token = process.env.ANYWHERE_MCP_TOKEN;
const strictSchema = process.env.ANYWHERE_MCP_STRICT_SCHEMA !== '0';

if ((!socketPath && !endpoint) || !token) {
  process.stderr.write('ANYWHERE_MCP_SOCKET (or ANYWHERE_MCP_URL) and ANYWHERE_MCP_TOKEN are required\n');
  process.exit(2);
}

const url = endpoint ? new URL(endpoint) : null;
const writer = new BackpressureWriter(process.stdin, process.stdout, () => process.exit(0));
const write = (obj: Record<string, unknown>): void => {
  writer.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
};

function post(payload: unknown): Promise<any> {
  const raw = JSON.stringify(payload);
  const reqOpts = socketPath
    ? { socketPath, path: '/mcp', method: 'POST' }
    : { hostname: url!.hostname, port: url!.port, path: url!.pathname, method: 'POST' };
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        ...reqOpts,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(raw),
          Authorization: 'Bearer ' + token,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(raw);
  });
}

async function handleLine(line: string): Promise<void> {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return;
  if (msg.method === 'server/discover') {
    write({ id: msg.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  if (msg.method === 'initialize') {
    write({
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: 'anywhere_workspace', version: '0.12.0' },
      },
    });
    return;
  }
  if (
    msg.method === 'tools/list' ||
    msg.method === 'tools/call' ||
    msg.method === 'resources/list' ||
    msg.method === 'resources/read' ||
    msg.method === 'prompts/list' ||
    msg.method === 'prompts/get'
  ) {
    try {
      const res = await post({ method: msg.method, params: msg.params ?? {} });
      if (res.error) {
        write({ id: msg.id, error: res.error });
        return;
      }
      if (msg.method === 'tools/list' && strictSchema && Array.isArray(res.result?.tools)) {
        write({
          id: msg.id,
          result: {
            ...res.result,
            tools: res.result.tools.map((tool: any) => normalizeMcpToolForStrictSchema(tool)),
          },
        });
        return;
      }
      write({ id: msg.id, result: res.result });
    } catch (err: any) {
      write({ id: msg.id, error: { code: -32000, message: err?.message || 'Bridge error' } });
    }
    return;
  }
  write({ id: msg.id, error: { code: -32601, message: `Unsupported method: ${msg.method}` } });
}

const framer = new NdjsonFramer({
  onLine: (line) => {
    void handleLine(line);
  },
  onOversized: (ev) => {
    if (ev.record.kind === 'server-request') {
      write({
        id: ev.record.id,
        error: { code: -32600, message: `MCP bridge request exceeds ${ev.maxLineBytes} byte limit` },
      });
    }
  },
});

framer.attach(process.stdin);
