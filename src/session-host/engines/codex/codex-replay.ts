// Bound the serialized input even for non-ASCII text and tool results containing
// escaped JSON. Keep space for instructions, the new prompt and model output.
const MESSAGE_BYTES = 64 * 1024;
const TOOL_BYTES = 31 * 1024;
const ENTRY_BYTES = 16 * 1024;
const OMITTED = '\n[… history truncated …]\n';

type Entry = { seq: number; bytes: number; items: any[] };

export class CodexReplay {
  private messages: Entry[] = [];
  private calls: Entry[] = [];
  private firstUser?: Entry;
  private omitted = false;

  message(seq: number, role: 'user' | 'assistant', text: string): void {
    const part = { type: role === 'user' ? 'input_text' : 'output_text', text };
    this.add(seq, [{ type: 'message', role, content: [part] }], part, 'text');
  }

  tool(seq: number, event: any): void {
    const call = { type: 'function_call', call_id: event.id, name: event.name, arguments: JSON.stringify(event.input ?? {}) };
    const result = { type: 'function_call_output', call_id: event.id, output: event.output || event.status };
    // Keep the pair together. Never truncate JSON arguments.
    this.add(seq, [call, result], result, 'output');
  }

  private add(seq: number, items: any[], part: Record<string, string>, field: 'text' | 'output'): void {
    let bytes = Buffer.byteLength(JSON.stringify(items));
    if (bytes > ENTRY_BYTES) {
      this.omitted = true;
      const text = part[field];
      if (typeof text !== 'string') return;
      for (let n = Math.min(8000, Math.floor(text.length / 2)); n && bytes > ENTRY_BYTES; n >>= 1) {
        part[field] = (text.slice(0, n) + OMITTED + text.slice(-n)).toWellFormed();
        bytes = Buffer.byteLength(JSON.stringify(items));
      }
      if (bytes > ENTRY_BYTES) return;
    }
    const entry = { seq, bytes, items };
    const queue = field === 'text' ? this.messages : this.calls;
    const budget = field === 'text' ? MESSAGE_BYTES : TOOL_BYTES;
    if (items[0].role === 'user' && !this.firstUser) this.firstUser = entry;
    queue.push(entry);
    let total = queue.reduce((n, e) => n + e.bytes, 0);
    while (total > budget || queue.length > 128) {
      const [old] = queue.splice(queue[0] === this.firstUser ? 1 : 0, 1);
      total -= old.bytes;
      this.omitted = true;
    }
  }

  items(): any[] {
    const items = [...this.messages, ...this.calls].sort((a, b) => a.seq - b.seq).flatMap(e => e.items);
    if (this.omitted) items.unshift({
      type: 'message', role: 'developer',
      content: [{ type: 'input_text', text: 'Some earlier messages or tool records were omitted or shortened during recovery. Verify current workspace state before repeating actions.' }],
    });
    return items;
  }
}
