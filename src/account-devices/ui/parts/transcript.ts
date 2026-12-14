export interface TranscriptRow {
  seq: number;
  event: {
    type: string;
    id?: string;
    text?: string;
    name?: string;
    status?: string;
    caption?: string;
    attachments?: { name: string }[];
    localFiles?: { name: string }[];
    questions?: { question?: string }[];
  };
}

interface TranscriptPage {
  sessionId: string;
  workspaceId: string;
  historyEpoch: string;
  events: TranscriptRow[];
}

// Freeze the last sequence at invocation. A long-running turn must not extend a read indefinitely.
export async function completeTranscript(
  session: { id: string; workspaceId: string; historyEpoch: string; lastSeq: number },
  tail: TranscriptRow[],
  read: (afterSeq: number) => Promise<TranscriptPage>,
): Promise<TranscriptRow[]> {
  const last = Math.max(session.lastSeq, tail.at(-1)?.seq ?? 0);
  const result: TranscriptRow[] = [];
  let offset = 0;
  while (result.length < last) {
    while (offset < tail.length && tail[offset]!.seq <= result.length) offset++;
    if (tail[offset]?.seq === result.length + 1) {
      result.push(tail[offset++]!);
      continue;
    }
    const page = await read(result.length);
    if (page?.sessionId !== session.id || page.workspaceId !== session.workspaceId ||
        page.historyEpoch !== session.historyEpoch || !Array.isArray(page.events) || !page.events.length) {
      throw Error('会话历史已变化，请刷新重试。');
    }
    for (const row of page.events) {
      if (result.length === last) break;
      if (row?.seq !== result.length + 1 || typeof row.event?.type !== 'string' ||
          (row.event.type === 'assistant_text' && typeof row.event.text !== 'string')) throw Error('会话记录不完整，请刷新重试。');
      result.push(row);
    }
  }
  return result;
}

export function transcriptMarkdown(rows: TranscriptRow[]): string {
  const lines: string[] = [];
  const latest = new Map<string, number>();
  for (const { seq, event } of rows) if (event.type === 'tool_call' && event.id) latest.set(event.id, seq);
  for (let i = 0; i < rows.length; i++) {
    const { seq, event } = rows[i]!;
    switch (event.type) {
      case 'user_message':
        lines.push('## 用户', '', event.text ?? '', '');
        for (const file of [...event.attachments ?? [], ...event.localFiles ?? []]) lines.push('> 附件 ' + file.name, '');
        break;
      case 'assistant_text': {
        let text = event.text ?? '';
        const group = event.id?.replace(/-\d+$/, '');
        while (group && rows[i + 1]?.event.type === 'assistant_text' && rows[i + 1]!.event.id?.replace(/-\d+$/, '') === group) {
          text += rows[++i]!.event.text ?? '';
        }
        lines.push('## AI 助手', '', text, '');
        break;
      }
      case 'tool_call':
        if (!event.id || latest.get(event.id) === seq) lines.push('> 工具调用 ' + (event.name || '') + ' ' + (event.status || ''), '');
        break;
      case 'question_prompt':
        for (const item of event.questions ?? []) if (item.question) lines.push('> ' + item.question, '');
        break;
      case 'assistant_media': lines.push('> 图片 ' + (event.caption ?? ''), ''); break;
      case 'context_compacted': lines.push('> 已压缩上下文', ''); break;
      case 'turn_notice': if (event.text) lines.push('> ' + event.text, ''); break;
    }
  }
  return lines.join('\n');
}
