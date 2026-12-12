import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { readFileSync } from 'node:fs';
import { Journal } from '../execution/journal.ts';
import { control } from '../execution/control.ts';
import { exact, fail, integer } from '../execution/protocol.ts';
import { WorkspaceExecutor } from './executor.ts';
import { LIFECYCLE } from './catalog.ts';

export function createWorkspaceMcp(executor: WorkspaceExecutor, { waitMs = 10000 }: { waitMs?: number } = {}): Server {
  integer(waitMs, 0, 10000);
  const server = new Server(
    { name: 'anywhere-workspace', version: '0.1.0' },
    {
      capabilities: { tools: { listChanged: true } },
      instructions:
        'Operate only on the bound workspace. Paths are relative. A running or cancelling task is not complete; poll its status. Never repeat an unknown operation. Permissions may change while connected.',
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: (await executor.capabilities()).tools as any }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name } = request.params;
    const args: Record<string, any> = request.params.arguments ?? {};
    try {
      if (LIFECYCLE.some((t) => t.name === name)) {
        const definition = LIFECYCLE.find((t) => t.name === name)!;
        exact(args, Object.keys(definition.inputSchema.properties));
        if (name === 'workspace_task_status') return (await executor.status(args.operationId)) as any;
        if (name === 'workspace_task_cancel') return (await executor.cancel(args.operationId)) as any;
        const value =
          name === 'workspace_capabilities'
            ? await executor.capabilities()
            : await executor.output(args.operationId, args.afterSeq ?? 0);
        return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value as any };
      }
      const ticket = (request.params._meta as Record<string, unknown> | undefined)?.['anywhere/callTicket'];
      if (typeof ticket !== 'string') fail('CALL_TICKET_REQUIRED');
      return (await executor.invoke(name, args, ticket, { waitMs, signal: extra.signal })) as any;
    } catch (error: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: error?.code ?? error?.message ?? 'TOOL_ERROR' }],
        structuredContent: {
          error: error?.code ?? error?.message ?? 'TOOL_ERROR',
          recovery: 'Use the same host call ticket to reconcile. An error response does not prove that execution did not occur.',
        },
      };
    }
  });
  let lastList: string | undefined;
  const timer = setInterval(async () => {
    try {
      const info = await executor.capabilities();
      const current = JSON.stringify([
        info.permission.version,
        info.bindingCurrent,
        info.connection,
        info.tools.map((t: any) => t.name),
      ]);
      if (lastList !== undefined && current !== lastList) await server.sendToolListChanged();
      lastList = current;
    } catch {
      /* Transport/state outage is returned by the next explicit request. */
    }
  }, 1500);
  timer.unref();
  const close = server.close.bind(server);
  server.close = async () => {
    clearInterval(timer);
    await close();
  };
  return server;
}

export async function serveWorkspaceMcp(configFile: string): Promise<void> {
  const cfg = JSON.parse(readFileSync(configFile, 'utf8'));
  const journal = new Journal(cfg.journalPath);
  const executor = new WorkspaceExecutor({
    journal,
    binding: cfg.binding,
    control: (method, params) => control(cfg.brokerSocket, method, params),
  });
  const server = createWorkspaceMcp(executor, { waitMs: cfg.waitMs ?? 10000 });
  await server.connect(new StdioServerTransport());
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, async () => {
      await server.close();
      journal.close();
      process.exit(0);
    });
  }
}
