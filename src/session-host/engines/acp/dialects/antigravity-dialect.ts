import type { NormalizedQuestion, NormalizedQuestionOption } from '../../../questions.ts';
import type { AcpDialect, AcpInteractiveRequest } from './acp-dialect.ts';

export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_SCHEDULE_IDLE_MS = 35 * 60 * 1000;

const ACP_FORM_ELICITATION_METHOD = 'elicitation/create';
const OTHER_SUFFIXES = ['__other', '_custom', '_other'] as const;
const OTHER_CHOICE = 'other';
const QUESTION_FORM_MESSAGE = /^The agent has (?:a question|\d+ questions)\.$/;

// Antigravity parses standalone `/name` tokens after whitespace as built-in slash commands.
// Inserting U+200B after `/` prevents accidental command invocation on user prose (while preserving
// paths containing additional `/` like `/usr/bin/node`, URLs, and explicit `/compact`).
const CONTEXT_COMMAND_SLASH = /(^|[\s\u0085])\/(?=([^\s\u0085/]+)(?![^\s\u0085]))/g;
const ALLOWED_PASSTHROUGH_COMMANDS = new Set(['compact']);

const REBUILD_FAILED = 'Failed to rebuild agent:';

function errorDataText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (!data || typeof data !== 'object') return '';
  const d = data as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ['details', 'message', 'error', 'reason']) {
    if (typeof d[key] === 'string' && d[key]) parts.push(d[key] as string);
  }
  return parts.join(' ');
}

export function isCorruptedThoughtSignature(text: unknown): boolean {
  if (typeof text !== 'string' || !text) return false;
  return /corrupted\s+thought\s+signature|invalid\s+thought\s+signature|thought_signature/i.test(text);
}

export function isAntigravitySessionLostText(text: unknown, sessionId?: string | null): boolean {
  if (typeof text !== 'string' || !text) return false;
  if (isCorruptedThoughtSignature(text)) return true;
  if (text.includes(REBUILD_FAILED)) return true;
  if (sessionId && text.includes(`Session not found: ${sessionId}`)) return true;
  if (/^Session not found:/i.test(text.trim())) return true;
  return false;
}

export function escapeAntigravityPromptText(text: string): string {
  if (typeof text !== 'string' || !text.includes('/')) return text;
  const parts = text.split(/(\r?\n)/);
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i]!;
    if (fenceChar) {
      const trimmed = line.trim();
      if (trimmed.length >= fenceLen && trimmed === fenceChar.repeat(trimmed.length)) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch && !(fenceMatch[1]![0] === '`' && fenceMatch[2]!.includes('`'))) {
      fenceChar = fenceMatch[1]![0]!;
      fenceLen = fenceMatch[1]!.length;
      continue;
    }
    if (!line.includes('/')) continue;
    parts[i] = line.replace(CONTEXT_COMMAND_SLASH, (match, prefix: string, cmd: string) => {
      if (ALLOWED_PASSTHROUGH_COMMANDS.has(cmd.toLowerCase())) return match;
      return `${prefix}/\u200B`;
    });
  }
  return parts.join('');
}

interface ElicitationChoice {
  value: string;
  label: string;
  description?: string;
}

interface ElicitationField {
  key: string;
  otherKey?: string;
  otherChoice: boolean;
  property: Record<string, any>;
  choices?: ElicitationChoice[];
  question: NormalizedQuestion;
}

function readSchemaChoices(property: Record<string, any>): ElicitationChoice[] | undefined {
  if (property.type === 'boolean') {
    return [
      { value: 'true', label: 'Yes' },
      { value: 'false', label: 'No' },
    ];
  }
  const oneOf = Array.isArray(property.oneOf)
    ? property.oneOf
    : (property.type === 'array' && Array.isArray(property.items?.anyOf) ? property.items.anyOf : null);
  if (oneOf) {
    const out: ElicitationChoice[] = [];
    for (const c of oneOf) {
      if (c && typeof c === 'object' && typeof c.const === 'string') {
        out.push({
          value: c.const,
          label: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : c.const,
          ...(typeof c.description === 'string' && c.description.trim() ? { description: c.description.trim() } : {}),
        });
      }
    }
    return out;
  }
  const enumVals = property.type === 'array' ? property.items?.enum : property.enum;
  if (Array.isArray(enumVals)) {
    return enumVals
      .filter((v: unknown): v is string => typeof v === 'string')
      .map((value) => ({ value, label: value }));
  }
  return undefined;
}

function defaultChoiceValues(property: Record<string, any>): Set<string> {
  const raw = property.default;
  const list = Array.isArray(raw) ? raw : (raw === undefined ? [] : [raw]);
  return new Set(list.map((v) => String(v)));
}

function parseElicitationFormRequest(params: any): AcpInteractiveRequest | null {
  if (!params || typeof params !== 'object' || params.mode !== 'form') return null;
  const props = params.requestedSchema?.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return null;
  const required = new Set<string>(Array.isArray(params.requestedSchema?.required) ? params.requestedSchema.required : []);
  const rawMessage = typeof params.message === 'string' ? params.message.trim() : '';
  const sharedMessage = QUESTION_FORM_MESSAGE.test(rawMessage) ? '' : rawMessage;

  const isTextCompanion = (k: string): boolean => {
    const p = props[k];
    return Boolean(p && typeof p === 'object' && p.type === 'string' && !p.enum && !p.oneOf && !required.has(k));
  };

  const otherKeys = new Map<string, string>();
  const otherChoiceKeys = new Set<string>();
  for (const [key, property] of Object.entries<any>(props)) {
    if (!property || typeof property !== 'object') continue;
    const rawChoices = readSchemaChoices(property);
    if (rawChoices?.some((c) => c.value === OTHER_CHOICE) && isTextCompanion(`${key}_other`)) {
      otherKeys.set(key, `${key}_other`);
      otherChoiceKeys.add(key);
      continue;
    }
    if (required.has(key)) continue;
    if (property.type !== 'string' && property.type !== 'array') continue;
    if (!property.enum && !property.oneOf && property.type !== 'array') continue;
    const companion = OTHER_SUFFIXES.map((suffix) => key + suffix).find(isTextCompanion);
    if (companion) otherKeys.set(key, companion);
  }

  const companionSet = new Set(otherKeys.values());
  const keys = Object.keys(props).filter((k) => !companionSet.has(k));
  if (!keys.length) return null;

  const fields: ElicitationField[] = [];
  for (let idx = 0; idx < keys.length && fields.length < 12; idx++) {
    const key = keys[idx]!;
    const property = props[key];
    if (!property || typeof property !== 'object') continue;
    const otherKey = otherKeys.get(key);
    const otherChoice = otherChoiceKeys.has(key);
    const rawChoices = readSchemaChoices(property);
    const choices = otherChoice ? rawChoices?.filter((c) => c.value !== OTHER_CHOICE) : rawChoices;
    const defaults = defaultChoiceValues(property);
    const title = typeof property.title === 'string' ? property.title.trim() : '';
    const desc = typeof property.description === 'string' ? property.description.trim() : '';
    const ownParts = [title, desc].filter(Boolean);
    const shared = sharedMessage && (idx === 0 || ownParts.length === 0) ? [sharedMessage] : [];
    const promptText = [...new Set([...shared, ...ownParts])].join('\n\n') || key;

    const options: NormalizedQuestionOption[] = (choices ?? []).map((c) => ({
      label: c.label,
      rawLabel: defaults.has(c.value) ? `(Recommended) ${c.label}` : c.label,
      ...(c.description ? { description: c.description } : {}),
      ...(defaults.has(c.value) ? { recommended: true } : {}),
    }));

    const question: NormalizedQuestion = {
      id: key,
      ...(title ? { header: title.slice(0, 80) } : {}),
      question: promptText.slice(0, 1200),
      multiSelect: property.type === 'array',
      allowOther: !choices || Boolean(otherKey) || property.type !== 'boolean',
      options,
    };
    fields.push({ key, otherKey, otherChoice, property, choices, question });
  }

  if (!fields.length) return null;

  return {
    kind: 'elicitation_form',
    questions: fields.map((f) => f.question),
    encodeReply(answers, skipped, cancelled = false) {
      if (cancelled) return { action: 'cancel' };
      if (skipped) return { action: 'decline' };
      const content: Record<string, unknown> = {};
      for (const field of fields) {
        const picked = answers[field.question.id] ?? [];
        if (!picked.length) continue;
        if (field.property.type === 'boolean') {
          const v = picked[0]!.toLowerCase();
          content[field.key] = v === 'true' || v === 'yes' || v === '是';
          continue;
        }
        if (field.property.type === 'number' || field.property.type === 'integer') {
          const n = Number(picked[0]);
          const valid = field.property.type === 'integer' ? Number.isInteger(n) : Number.isFinite(n);
          content[field.key] = valid ? n : picked[0]!;
          continue;
        }
        if (!field.choices?.length) {
          content[field.key] = picked.join('\n');
          continue;
        }
        const matchedValues: string[] = [];
        const customTexts: string[] = [];
        for (const item of picked) {
          const found = field.choices.find(
            (c) => c.value === item || c.label === item || `(Recommended) ${c.label}` === item,
          );
          if (found) matchedValues.push(found.value);
          else customTexts.push(item);
        }
        if (field.property.type === 'array') {
          if (customTexts.length && field.otherKey) {
            if (field.otherChoice) matchedValues.push(OTHER_CHOICE);
            content[field.otherKey] = customTexts.join('; ');
          } else if (customTexts.length) {
            matchedValues.push(...customTexts);
          }
          if (matchedValues.length) content[field.key] = matchedValues;
        } else {
          if (matchedValues.length) {
            content[field.key] = matchedValues[0]!;
            if (customTexts.length && field.otherKey) {
              content[field.otherKey] = customTexts.join('; ');
            }
          } else if (customTexts.length) {
            if (field.otherKey) {
              if (field.otherChoice) content[field.key] = OTHER_CHOICE;
              content[field.otherKey] = customTexts.join('; ');
            } else {
              content[field.key] = customTexts[0]!;
            }
          }
        }
      }
      return { action: 'accept', content };
    },
  };
}

function parseInteractionPermissionRequest(params: any): AcpInteractiveRequest | null {
  const toolCallId = String(params?.toolCall?.toolCallId ?? '');
  if (!toolCallId.startsWith('interaction_')) return null;
  const opts = Array.isArray(params?.options) ? params.options : [];
  if (!opts.length) return null;
  const title = String(params?.toolCall?.title ?? params?.toolCall?.name ?? 'Question').trim();
  const options: NormalizedQuestionOption[] = opts.map((o: any) => {
    const label = String(o?.name ?? o?.optionId ?? '').trim();
    return { label, rawLabel: label };
  }).filter((o: NormalizedQuestionOption) => Boolean(o.label));
  if (!options.length) return null;

  const question: NormalizedQuestion = {
    id: 'q1',
    question: title,
    multiSelect: false,
    allowOther: false,
    options,
  };

  return {
    kind: 'interaction_permission',
    questions: [question],
    encodeReply(answers, skipped, cancelled = false) {
      if (skipped || cancelled) return { outcome: { outcome: 'cancelled' } };
      const picked = answers.q1?.[0] ?? '';
      const matched = opts.find((o: any) => o.optionId === picked || o.name === picked);
      if (matched?.optionId) {
        return { outcome: { outcome: 'selected', optionId: matched.optionId } };
      }
      return { outcome: { outcome: 'cancelled' } };
    },
  };
}

export function isScheduleToolUpdate(update: any): boolean {
  if (!update || typeof update !== 'object') return false;
  const name = String(update.name ?? update.toolName ?? '').trim().toLowerCase();
  if (name === 'schedule') return true;
  if (typeof update.title === 'string' && /^schedule\b/i.test(update.title.trim())) return true;
  return false;
}

export function extractScheduleWaitMs(
  update: any,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  maxScheduleIdleMs = DEFAULT_MAX_SCHEDULE_IDLE_MS,
): number {
  if (!isScheduleToolUpdate(update)) return 0;
  const bufferMs = Math.min(idleTimeoutMs, 180000);
  const input = update.args ?? update.rawInput ?? update.input ?? {};
  const rawSecs = input?.DurationSeconds ?? input?.durationSeconds ?? input?.duration_seconds;
  const secs = Number(rawSecs);
  if (Number.isFinite(secs) && secs > 0) {
    return Math.min(Math.round(secs * 1000) + bufferMs, maxScheduleIdleMs);
  }
  if (typeof update.title === 'string') {
    const m = update.title.match(/(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b/i);
    if (m) {
      const value = Number(m[1]);
      const unit = m[2]!.toLowerCase();
      const mult = unit.startsWith('h') ? 3600000 : unit.startsWith('m') ? 60000 : 1000;
      if (Number.isFinite(value) && value > 0) {
        return Math.min(Math.round(value * mult) + bufferMs, maxScheduleIdleMs);
      }
    }
  }
  const cronExpr = input?.CronExpression ?? input?.cronExpression;
  if (typeof cronExpr === 'string' && cronExpr.trim()) {
    return Math.min(Math.max(idleTimeoutMs, 20 * 60 * 1000), maxScheduleIdleMs);
  }
  return 0;
}

export const ANTIGRAVITY_ACP_DIALECT: AcpDialect = {
  name: 'antigravity',
  clientCapabilities: { elicitation: { form: {} } },
  strictMcpSchema: true,
  systemPromptMeta(appendText: string) {
    return { antigravity: { systemPrompt: { append: appendText } } };
  },
  parseInteractiveRequest(method: string, params: any): AcpInteractiveRequest | null {
    if (method === ACP_FORM_ELICITATION_METHOD) {
      return parseElicitationFormRequest(params);
    }
    if (method === 'session/request_permission') {
      return parseInteractionPermissionRequest(params);
    }
    return null;
  },
  escapePromptText: escapeAntigravityPromptText,
  isSessionLostError(error: any, sessionId: string | null): boolean {
    const msg = String(error?.message ?? '');
    const dataText = errorDataText(error?.acpData ?? error?.data);
    return isAntigravitySessionLostText(msg, sessionId) || isAntigravitySessionLostText(dataText, sessionId);
  },
  isSessionLostNotice(text: string): boolean {
    return isAntigravitySessionLostText(text, null);
  },
  isScheduleToolUpdate,
  extractScheduleWaitMs,
};
