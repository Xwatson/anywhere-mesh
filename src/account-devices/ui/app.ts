import { createTimelineAutoScroll, element, formatTokenCount, highlightCode, icon, renderLive, renderThread } from './thread.ts';
import { completeTranscript, transcriptMarkdown } from './parts/transcript.ts';
import { ThreadSearch } from './parts/thread-search.ts';
import {
  createSessionCache,
  createSidebarStatusTracker,
  decideSyncPlan,
  isValidEventRow,
  mergeIncrementalPage,
  mergeOlderPage,
  mergeServerTail,
} from './session-cache.ts';

const $ = (id: string): any => document.getElementById(id);
const native = window.desktopDevice;
const narrow = matchMedia('(max-width: 720px)');
const IS_MAC = (() => {
  const p = String((native as any)?.platform || '');
  if (p) return p === 'darwin';
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
})();
function isModKey(e: KeyboardEvent): boolean {
  return IS_MAC ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
}
function formatShortcut(spec: string): string {
  if (!spec) return '';
  const parts = spec.split('+').map(s => s.trim()).filter(Boolean);
  if (IS_MAC) {
    const map: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥', Ctrl: '⌃', Up: '↑', Down: '↓', Enter: '↵', Esc: 'Esc' };
    return parts.map(p => map[p] ?? p).join('');
  }
  const map: Record<string, string> = { Mod: 'Ctrl', Shift: 'Shift', Alt: 'Alt', Up: '↑', Down: '↓', Enter: 'Enter', Esc: 'Esc' };
  return parts.map(p => map[p] ?? p).join(' ');
}
function hydrateShortcutChips(root: ParentNode = document) {
  for (const el of root.querySelectorAll<HTMLElement>('[data-shortcut]')) {
    const spec = el.dataset.shortcut || '';
    if (spec) el.textContent = formatShortcut(spec);
  }
}
const modes: Record<string, [string, string]> = {
  revoked: ['未授权', '项目文件访问已关闭。'],
  read: ['只读', '允许读取本项目的文件。'],
  edit: ['编辑', '允许读取和修改本项目的文件。'],
  execute: ['完全访问', '允许读取、创建和修改本项目的文件，并以当前用户权限在本机运行项目命令。']
};
const EFFORT_LABELS: Record<string, string> = { none: '关闭', minimal: '极简', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大', ultra: '超高', persistent: '持久' };
const ENGINE_LABELS: Record<string, string> = { codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude', mock: '项目助手' };
const SELECTED_ENGINE_KEY = 'anywhere-selected-engine';
const CHAT_DEFAULTS_PREF_KEY = 'anywhere-new-chat-defaults';
const LAST_CHAT_SELECTION_KEY = 'anywhere-last-chat-selection';
const errors = {
  LOGIN_STORAGE_UNAVAILABLE: '暂时无法读取或保存本机登录凭据。请稍后重试。',
  DEVICE_OFFLINE: '执行设备已离线，草稿已保留。', LOGIN_REQUIRED: '请重新登录。',
  INVALID_CREDENTIALS: '账号或密码不正确。', DEVICE_DISABLED: '管理员已停用这台设备。',
  INCORRECT_CURRENT_PASSWORD: '当前密码不正确。', PASSWORD_UNCHANGED: '请输入与当前密码不同的新密码。',
  INVALID_NEW_PASSWORD: '新密码须为 8–200 个字符，且应包含非空格字符。', PASSWORD_THROTTLED: '尝试次数过多，请在 15 分钟后重试。',
  LOGIN_THROTTLED: '登录尝试过多，请稍后重试。', LOCAL_PERMISSION_REQUIRED: '请在执行设备上给项目授权。',
  WORKSPACE_NOT_READY: '项目正在同步或存在未核对/运行中任务，请先检查或稍后重试。', READ_FILE_BEFORE_EDIT: '请先在本次会话中读取文件。',
  TOOL_UNAVAILABLE_ON_DEVICE: '这台设备暂不支持该操作。', UNSUPPORTED_DEVICE_PERMISSION: '这台设备不支持所选权限。',
  NETWORK_ENROLLMENT_UNAVAILABLE: '服务端暂时无法签发设备连接配置。',
  NETWORK_ADDRESS_LIMIT: '设备连接数已满。', WINDOWS_NETWORK_EXITED: '本机连接进程已中断。',
  WINDOWS_BOOTSTRAP_UNAVAILABLE: '暂时无法连接所填写的服务器验证账号，请检查服务器地址与网络后重试。',
  WINDOWS_AUTH_UNAVAILABLE: '暂时无法通过设备连接验证账号，请稍后重试。',
  WINDOWS_NETWORK_CONFIG_UNAVAILABLE: '暂时无法领取设备连接配置。',
  WINDOWS_STATE_UNAVAILABLE: '设备已连接，暂时无法同步账号状态。',
  LINUX_NETWORK_EXITED: '本机连接进程已中断。',
  LINUX_BOOTSTRAP_UNAVAILABLE: '暂时无法连接所填写的服务器验证账号，请检查服务器地址与网络后重试。',
  SERVER_URL_REQUIRED: '请先填写服务器地址（例如 https://mesh.example.com）。',
  INVALID_SERVER_URL: '服务器地址格式无效，请输入有效的 HTTPS 域名或地址（例如 https://mesh.example.com）。',
  UPDATE_SERVER_UNCONFIGURED: '请先在登录界面填写服务器地址后再检查更新。',
  LINUX_NETWORK_CONFIG_UNAVAILABLE: '暂时无法领取设备连接配置。',
  LINUX_STATE_UNAVAILABLE: '设备已连接，暂时无法同步账号状态。',
  LINUX_TUNNEL_NOT_READY: 'EasyTier 正在建立设备连接。',
  EASYTIER_BINARY_NOT_FOUND: '未找到本机 EasyTier 组件，请重新安装客户端。',
  EADDRINUSE: '本机连接端口正在使用，请关闭其他实验客户端后重试。',
  WINDOWS_TUNNEL_NOT_READY: 'EasyTier 正在建立设备连接。', SESSION_LIMIT: '此账号已达到实验环境的会话上限。',
  WORKSPACE_LIMIT: '这台设备最多可登记 16 个项目。',
  WORKSPACE_ROOT_CHANGED: '项目目录已移动或被替换，请选择其他目录。',
  WORKSPACE_PATH_RESERVED: '请选择应用及其私有数据目录之外的项目文件夹。',
  DEFAULT_WORKSPACE_PROTECTED: '默认项目不能移除。',
  LOCAL_PROJECT_REQUIRED: '请选择固定本机磁盘上的现有文件夹。',
  WORKSPACE_REGISTRATION_UNAVAILABLE: '当前服务端版本暂不支持添加文件夹。',
  DESKTOP_REQUEST_TIMEOUT: '连接超时，请重试。', SESSION_BUSY: '请等当前回复结束后再发送。',
  BROWSER_NOT_AVAILABLE: '当前设备暂不支持内置浏览器。',
  PLUGIN_STORAGE_UNAVAILABLE: '无法安全保存插件配置，请检查系统密钥环和存储权限。',
  PLUGINS_NOT_AVAILABLE: '当前设备暂不支持本地插件。',
  INVALID_PLUGIN_ID: '插件 ID 必须以小写字母或数字开头，长度 1–24，仅含小写字母、数字、- 和 _。',
  INVALID_PLUGIN_CONFIG: '插件配置格式无效，请检查各项字段。',
  INVALID_PLUGIN_COMMAND: '请填写有效的插件启动命令（如 npx、uvx 或可执行文件路径）。',
  INVALID_PLUGIN_ARGS: '插件命令参数格式无效。',
  INVALID_PLUGIN_URL: '请填写有效的 http:// 或 https:// MCP 服务地址。',
  INVALID_PLUGIN_JSON: '未能识别该配置，请粘贴远程 URL、npx/uvx 命令、claude/codex mcp add 命令或合法的 mcpServers JSON。',
  PLUGIN_LIMIT_EXCEEDED: '本机插件数量已达上限（最多 32 个）。',
  PLUGIN_NOT_FOUND: '未找到指定插件。',
  PLUGIN_PRESET_NOT_FOUND: '未找到该推荐插件模板。',
  PLUGIN_CONFIG_TOO_LARGE: '插件配置过大，请精简环境变量或参数。',
  PLUGIN_START_FAILED: '插件启动失败，请点击「日志」查看报错详情。',
  PLUGIN_OUT_OF_SCOPE: '该插件未对当前项目启用，请在插件的「生效项目」中勾选此项目。',
  PROJECT_MCP_NOT_FOUND: '当前项目中未找到对应的 .mcp.json 服务配置。',
  OAUTH_REQUIRED: '该远程 MCP 需要 OAuth 授权，请点击「浏览器登录」完成认证。',
  OAUTH_HTTP_ONLY: '仅远程 HTTP MCP 插件支持 OAuth 登录。',
  OAUTH_NOT_HTTP: '仅远程 HTTP MCP 插件支持 OAuth 登录。',
  OAUTH_INSECURE_URL: '远程 MCP OAuth 仅允许 HTTPS 地址（或 localhost 本地调试）。',
  OAUTH_DISCOVERY_FAILED: '未能从远程 MCP 服务发现 OAuth 元数据，请检查服务是否支持标准 MCP OAuth 或手动配置请求头。',
  OAUTH_NO_CLIENT_REGISTRATION: '该服务不支持动态客户端注册，请在编辑插件时填写 OAuth Client ID。',
  OAUTH_REGISTRATION_FAILED: '该服务不支持动态客户端注册，请在编辑插件时填写 OAuth Client ID。',
  OAUTH_TOKEN_FAILED: 'OAuth 令牌交换失败，请重新尝试登录。',
  OAUTH_TIMEOUT: '浏览器 OAuth 授权超时，请重新点击「浏览器登录」。',
  OAUTH_CANCELLED: '已取消 OAuth 授权流程。',
  OAUTH_STATE_MISMATCH: 'OAuth 回调状态校验失败，请重试。',
  REGISTRY_TIMEOUT: '查询官方 MCP Registry 超时，请检查网络后重试。',
  REGISTRY_UNAVAILABLE: '暂时无法连接官方 MCP Registry，你仍可使用「推荐插件」或「导入 JSON」。',
  BODY_LIMIT: '文件或内容超出大小限制。', REVOKE_BEFORE_REVIEW: '请先撤销本项目权限再提交核对。',
  QUEUE_LIMIT: '待发送指令队列已满（最多 20 条）。',
  QUEUE_ITEM_NOT_FOUND: '该排队指令已开始发送或已移除。',
  REVIEW_STALE: '核对证据已变化，请刷新后重试。',
  USERNAME_TAKEN: '该用户名已存在，请换一个。',
  INVALID_USERNAME: '用户名须为 2–32 个字符，以字母、数字或汉字开头，只能用字母、数字、汉字和 _ . @ -。',
  LAST_ADMIN_PROTECTED: '至少需要保留一名超级管理员，无法执行此操作。',
  CANNOT_DELETE_SELF: '不能删除当前正在登录的管理员账号。',
  DEVICE_BUSY: '该设备或账号仍有运行中的任务，请等待任务结束后重试。',
  INVALID_MEMORY_SCOPE: '记忆作用域无效。',
  MEMORY_TOO_LARGE: '单条记忆超出字数限制（项目记忆 ≤ 500 字，全局偏好 ≤ 300 字）。',
  MEMORY_LIMIT_REACHED: '记忆条数已达上限，请先更新已有条目或删除旧条目。',
  MEMORY_STORAGE_LIMIT: '记忆容量已达上限（项目 8 KB / 全局 2 KB），请精简或删除旧条目。',
  NOTHING_TO_COMPACT: '当前会话尚未产生可压缩的上下文，请先发送消息。',
  COMPACT_UNSUPPORTED: '当前引擎暂不支持主动压缩上下文。',
  COMPACT_TIMEOUT: '压缩上下文超时，请稍后重试。',
  COMPACT_FAILED: '压缩上下文失败，请稍后重试。',
  CODEX_CONTEXT_WINDOW_EXCEEDED: 'Codex 上下文已满，无法压缩。下次发送时会用精简历史恢复会话。',
  UPDATE_NOT_AVAILABLE: '当前暂无可下载的客户端更新包。',
  UPDATE_SIGNATURE_INVALID: '更新清单数字签名校验失败，已拒绝本次更新。',
  UPDATE_CHECKSUM_MISMATCH: '更新包完整性校验（SHA-256）失败，请重新下载。',
  UPDATE_SIZE_MISMATCH: '更新包大小与签名清单不一致，请重试。',
  UPDATE_NETWORK_TIMEOUT: '连接更新服务器超时，请检查网络后重试。',
  UPDATE_DOWNLOAD_INTERRUPTED: '更新包下载中断，请重试。',
  UPDATE_INSTALL_UNSUPPORTED: '当前为开发源码运行模式，不支持自动覆盖安装。',
  UPDATE_NOT_READY: '更新包尚未下载完成，请先下载更新。',
  PLATFORM_UNSUPPORTED: '当前版本暂未发布适用于此系统架构的安装包。',
  RUNTIME_ABI_MISMATCH: '需要完整安装包才能升级，但当前清单未提供完整安装包。',
  NEW_VERSION_STARTUP_FAILED: '新版本启动异常，已自动回滚至稳定版本。',
  VERSION_UNCHANGED_AFTER_INSTALL: '上次安装未能升级到目标版本，已暂停自动重试。',
  QUESTION_NOT_FOUND: '该提问不存在或已失效。',
  QUESTION_ALREADY_ANSWERED: '该提问已回答，无需重复提交。',
  QUESTION_EXPIRED: '该提问已随回合结束而失效，请在输入框继续对话。',
  INVALID_ANSWER: '请先完成所有问题的选择或填写后再提交。',
};
const message = e => Object.entries(errors).find(([key]) => String(e.message).includes(key))?.[1] ?? String(e.message);

const WEB_REQUEST_TIMEOUT_MS = {
  state: 15000,
  history: 15000,
  historyBefore: 15000,
  quota: 25000,
  adminUsage: 30000,
  send: 30000,
  answerQuestion: 30000,
  uploadAttachment: 45000,
  compactSession: 180000,
};
let webStateEtag: string | null = null, webStateCache: any = null;
function clearWebStateCache() { webStateEtag = null; webStateCache = null; }
async function action(method: string, p: any = {}, opts: any = {}) {
  if (native) return native.request(method, p);
  if (method === 'login' || method === 'logout' || method === 'changePassword') clearWebStateCache();
  let path, body, httpMethod = 'GET';
  switch (method) {
    case 'login': path = '/api/auth/login'; body = p; httpMethod = 'POST'; break;
    case 'logout': path = '/api/auth/logout'; body = {}; httpMethod = 'POST'; break;
    case 'changePassword': path = '/api/auth/password'; body = p; httpMethod = 'POST'; break;
    case 'state': path = '/api/state'; break;
    case 'quota': path = '/api/quota' + (p.refresh ? '?refresh=1' : ''); break;
    case 'memoriesList': {
      const q = new URLSearchParams({ scope: p.scope, ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}) });
      path = '/api/memories?' + q.toString(); break;
    }
    case 'memoriesSave': {
      path = '/api/memories';
      body = { scope: p.scope, ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}), key: p.key, content: p.content };
      httpMethod = 'PUT'; break;
    }
    case 'memoriesDelete': {
      const q = new URLSearchParams({ scope: p.scope, key: p.key, ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}) });
      path = '/api/memories?' + q.toString(); httpMethod = 'DELETE'; break;
    }
    case 'memoriesClear': {
      const q = new URLSearchParams({ scope: p.scope, all: '1', ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}) });
      path = '/api/memories?' + q.toString(); httpMethod = 'DELETE'; break;
    }
    case 'workspaceInspect': {
      path = '/api/workspaces/' + p.workspaceId + '/inspect';
      body = { action: p.action };
      for (const k of ['path', 'query', 'depth', 'offset', 'length', 'staged']) {
        if (k in p && p[k] !== undefined) body[k] = p[k];
      }
      httpMethod = 'POST'; break;
    }
    case 'create': path = '/api/sessions'; body = p; httpMethod = 'POST'; break;
    case 'admin': path = '/api/admin/devices'; break;
    case 'disable': path = '/api/admin/devices/' + p.id; body = { disabled: p.disabled }; httpMethod = 'POST'; break;
    case 'deleteDevice': path = '/api/admin/devices/' + p.id; httpMethod = 'DELETE'; break;
    case 'pruneDevices': path = '/api/admin/devices/prune'; body = {}; httpMethod = 'POST'; break;
    case 'adminUsers': path = '/api/admin/users'; break;
    case 'adminUsage': {
      const q = new URLSearchParams();
      if (p.range) q.set('range', p.range);
      if (p.refreshQuota) q.set('refreshQuota', '1');
      path = '/api/admin/usage' + (q.toString() ? '?' + q.toString() : ''); break;
    }
    case 'createUser': path = '/api/admin/users'; body = p; httpMethod = 'POST'; break;
    case 'resetUserPassword': path = '/api/admin/users/' + p.userId + '/password'; body = { password: p.password }; httpMethod = 'POST'; break;
    case 'setUserAdmin': path = '/api/admin/users/' + p.userId + '/role'; body = { isAdmin: p.isAdmin }; httpMethod = 'POST'; break;
    case 'deleteUser': path = '/api/admin/users/' + p.userId; httpMethod = 'DELETE'; break;
    case 'renameSession': path = '/api/sessions/' + p.sessionId; body = { title: p.title }; httpMethod = 'PATCH'; break;
    case 'deleteSession': path = '/api/sessions/' + p.sessionId; httpMethod = 'DELETE'; break;
    case 'setSessionOptions': {
      path = '/api/sessions/' + p.sessionId;
      const options: Record<string, any> = {};
      if ('agent' in p) options.agent = p.agent;
      if ('model' in p) options.model = p.model;
      if ('effort' in p) options.effort = p.effort;
      if ('autonomous' in p) options.autonomous = p.autonomous;
      body = { options }; httpMethod = 'PATCH'; break;
    }
    case 'history': path = '/api/sessions/' + p.sessionId + '/events?afterSeq=' + p.afterSeq; break;
    case 'historyBefore': path = '/api/sessions/' + p.sessionId + '/events?beforeSeq=' + p.beforeSeq; break;
    case 'send': path = '/api/sessions/' + p.sessionId + '/messages'; body = { requestId: p.requestId, text: p.text, ...(p.attachments?.length ? { attachments: p.attachments } : {}), ...(p.localFiles?.length ? { localFiles: p.localFiles } : {}), ...(p.mode ? { mode: p.mode } : {}) }; httpMethod = 'POST'; break;
    case 'stop': path = '/api/sessions/' + p.sessionId + '/stop'; body = { requestId: p.requestId, turnId: p.turnId }; httpMethod = 'POST'; break;
    case 'removeQueuedMessage': path = '/api/sessions/' + p.sessionId + '/queue/' + p.queueId; httpMethod = 'DELETE'; break;
    case 'flushQueuedMessages': path = '/api/sessions/' + p.sessionId + '/queue/flush'; body = {}; httpMethod = 'POST'; break;
    case 'steerQueuedMessage': path = '/api/sessions/' + p.sessionId + '/queue/' + p.queueId + '/steer'; body = {}; httpMethod = 'POST'; break;
    case 'answerQuestion': path = '/api/sessions/' + p.sessionId + '/answer'; body = { requestId: p.requestId, questionId: p.questionId, ...(p.answers !== undefined ? { answers: p.answers } : {}), ...(p.skipped !== undefined ? { skipped: p.skipped } : {}) }; httpMethod = 'POST'; break;
    case 'compactSession': path = '/api/sessions/' + p.sessionId + '/compact'; body = {}; httpMethod = 'POST'; break;
    case 'uploadAttachment': path = '/api/sessions/' + p.sessionId + '/attachments'; body = { name: p.name, mime: p.mime, dataBase64: p.dataBase64 }; httpMethod = 'POST'; break;
    default: throw Error('请在桌面客户端操作。');
  }
  const timeoutMs = opts.timeoutMs ?? WEB_REQUEST_TIMEOUT_MS[method] ?? 20000;
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
  const onExternalAbort = () => ac.abort();
  if (opts.signal) {
    if (opts.signal.aborted) { clearTimeout(timer); throw Error('REQUEST_ABORTED'); }
    opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    const reqHeaders = {};
    if (body) reqHeaders['Content-Type'] = 'application/json';
    if (method === 'state' && webStateEtag && webStateCache) reqHeaders['If-None-Match'] = webStateEtag;
    const response = await fetch(path, {
      method: httpMethod, credentials: 'same-origin', cache: 'no-store', signal: ac.signal,
      ...(Object.keys(reqHeaders).length ? { headers: reqHeaders } : {}),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 304 && method === 'state' && webStateCache) {
      return webStateCache;
    }
    let data: any = {};
    try { data = await response.json(); } catch {
      if (!response.ok) throw Error(response.status === 504 ? 'DESKTOP_REQUEST_TIMEOUT' : '连接失败。');
      throw Error('INVALID_RESPONSE');
    }
    if (!response.ok) throw Error(data.error || (response.status === 504 ? 'DESKTOP_REQUEST_TIMEOUT' : '连接失败。'));
    if (method === 'state') {
      const etag = response.headers.get('etag');
      if (etag) { webStateEtag = etag; webStateCache = data; }
    }
    return data;
  } catch (err: any) {
    if (err?.name === 'AbortError') throw Error(timedOut ? 'DESKTOP_REQUEST_TIMEOUT' : 'REQUEST_ABORTED');
    throw err;
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onExternalAbort);
  }
}

let state: any, selected: any, projectId: any, tab = 'chat', online = false, busy = false, generation = 0, polling: any, syncFailures = 0;
const POLL_FAST_MS = 2000;
const POLL_IDLE_MS = 15000;
const ADMIN_POLL_MS = 15000;
let pollTimer: any = null, lastAdminUsersSyncAt = 0, lastAdminDevicesSyncAt = 0, lastUsageSyncAt = 0;
let knownUiVersion: string | null = null;
const sessionCache = createSessionCache();
const sidebarStatus = createSidebarStatusTracker();
const CONNECT_STEPS: Array<[string, string]> = [
  ['authentication', '验证账号'],
  ['network_enrollment', '领取网络配置'],
  ['peer_start', '启动本机隧道'],
  ['tunnel_readiness', '建立加密连接'],
  ['state_sync', '同步设备与项目状态'],
];
let connectState = new Map<string, any>();
let localConnectUntil = 0;
let rows: any[] = [], seq = 0, firstSeq = 0, hasOlder = false, loadingOlder = false, epoch: any, sidebarKey: any, searchKey: any, fleetKey: any, usersKey: any, usageKey: any, deviceKey: any, historyProblem = false, historyDirty = false;
let historyStatus = 'idle', historySource = 'none', historyErrorText = '', historySyncSlow = false, historySyncPromise: Promise<any> | null = null, historySyncGen = 0, pendingForceHistorySync = false, selectingEvents = false;
let historyAbort: AbortController | null = null, slowLoadTimer: any = null, cacheSaveTimer: any = null, prunedSessionsKey: string | null = null, pendingScrollBottom = false;
let remoteToastTimer: any = null, remoteToastHideTimer: any = null, remoteToastShownFor: any = null;
let fleet: any[] = [], adminUsers: any[] = [], adminTab = 'users', resetTargetUser: any = null, consent: any, projectSource: any, restoring: any = false, reviewWorkspaceId: string | null = null;
let adminUsage: any = null, usageRange = '7d', usageLoading = false, usageReqSeq = 0;
let pendingAgent: string | null = null, pendingModel: string | null = null, pendingEffort: string | null = null, pendingAutonomous = false;
let quotaData: any = null, quotaLoading = false, quotaError = '', quotaAutoLoaded = false;
let projectMemoryToken = 0, userMemoryToken = 0;
const liveContextBySession = new Map<string, any>();
let ctxPopoverOpen = false, ctxPopoverPinned = false, ctxHoverTimer: any = null;
let compactingSessionId: string | null = null, compactStatusText = '', compactStatusKind = '', compactStatusSessionId: string | null = null;
// Pending attachments (uploaded files or local path references) & optimistic send / follow-up queues.
let pendingAttachments: any[] = [];
let pasteCounter = 0;
const optimisticMessagesBySession = new Map<string, any[]>();
const optimisticQueuedBySession = new Map<string, any[]>();
const sessionSendChain = new Map<string, Promise<any>>();
let accountEpoch = 0;
const creatingDrafts = new Set<string>();
const draftAttachments = new Map<string, any[]>();
let visibleDraftKey: string | null = null;
let live: { text: string; thinking: string; toolOutput: Map<any, any> } = { text: '', thinking: '', toolOutput: new Map() };
const questionDrafts = new Map<string, any>();
const questionMeta = new Map<string, any>();
let eventSource: EventSource | null = null, subscribedSessionId: string | null = null, streamReconnectTimer: any = null, streamReconnectAttempts = 0;
let deferredInstallPrompt: any = null;
let pwaBannerDismissed = (() => { try { return localStorage.getItem('anywhere-pwa-dismissed') === '1'; } catch { return false; } })();
let updateState: any = null;
let updateToastShownFor: string | null = null;
let updateActionBusy = false;
let browserStatus: any = null;
let browserBusy = false;
let browserFeedbackText = '';
let browserFeedbackIsError = false;
let pluginsStatus: any = null;
let pluginsBusy = false;
let pluginsTab = 'installed';
let pluginsFeedbackText = '';
let pluginsFeedbackIsError = false;
let pluginsExpandedTools = new Set<string>();
let pluginsExpandedLogs = new Set<string>();
let pluginsExpandedScope = new Set<string>();
let pluginsScopeDrafts = new Map<string, { scope: 'all' | 'only' | 'except'; workspaceIds: string[] }>();
let pluginsOAuthPollTimer: any = null;
let pluginsEditingId: string | null = null;
let pluginsRegistryResults: any[] = [];
let pluginsRegistrySearching = false;
let pluginsRegistryError = '';
let browserDockState: any = null;
let browserDockOpen = false;
let browserDockSyncRaf: any = null;
let browserDockLastSyncKey = '';
let browserDockDragging = false;
let toolDockTab: 'files' | 'browser' | 'plugins' | 'memory' = native ? 'browser' : 'files';
let dockMemoryScope: 'workspace' | 'user' = 'workspace';
let dockMemoryToken = 0;
let dockMemoryLoadedKey = '';
let windowState: { maximized: boolean; fullscreen: boolean; focused: boolean; platform: string; frameless: boolean; appVersion?: string } = {
  maximized: false,
  fullscreen: false,
  focused: true,
  platform: native?.platform || '',
  frameless: Boolean(native?.frameless),
};
const THEME_STORAGE_KEY = 'telra-theme';
const PINNED_SESSIONS_KEY = 'telra-pinned-sessions';
const COLLAPSED_GROUPS_KEY = 'telra-group-open-state';
const SOUND_MUTED_KEY = 'telra-sound-muted';
type RailFilterMode = 'all' | 'running' | 'attention' | 'pinned';
let railFilter: RailFilterMode = 'all';
let attentionPopoverOpen = false;
let soundMuted = (() => { try { return localStorage.getItem(SOUND_MUTED_KEY) === '1'; } catch { return false; } })();
let audioCtx: any = null;
const pinnedSessions = new Set<string>((() => { try { const a = JSON.parse(localStorage.getItem(PINNED_SESSIONS_KEY) || '[]'); return Array.isArray(a) ? a.filter(x => typeof x === 'string') : []; } catch { return []; } })());
const prevSessionSnap = new Map<string, { running: boolean; questionId: string | null; lastSeq: number }>();
let sessionTransitionPrimed = false;
const BROWSER_DOCK_WIDTH_KEY = 'anywhere-browser-dock-width';
const RAIL_WIDTH_KEY = 'anywhere-rail-width';
const RAIL_DEFAULT_WIDTH = 252;
const RAIL_MIN_WIDTH = 200;
const RAIL_MAX_WIDTH = 480;
let railResizing = false;
let preferredRailWidth = RAIL_DEFAULT_WIDTH;
const RENAME_MAX_LENGTH = 80;
const DBLCLICK_WINDOW_MS = 380;
const DBLCLICK_MAX_DISTANCE = 8;
let inlineRename: any = null;
let lastThreadClick: { id: string | null; ts: number; x: number; y: number } = { id: null, ts: 0, x: 0, y: 0 };
let renameRequestSeq = 0;
const pendingRenameTitles = new Map<string, any>();
let suppressNextRenameButtonClick = false;

const MIME_EXT = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
  'image/gif': 'gif', 'image/bmp': 'bmp', 'image/svg+xml': 'svg', 'image/avif': 'avif',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'application/json': 'json',
};
const selectSizer = element('span', '', 'pill-select-sizer');
selectSizer.setAttribute('aria-hidden', 'true');
document.body.append(selectSizer);

function fmtSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}
function fitSelectWidth(sel) {
  if (!sel || sel.hidden || !sel.options.length) return;
  const opt = sel.selectedOptions?.[0] ?? sel.options[sel.selectedIndex] ?? sel.options[0];
  const label = opt?.textContent ?? '';
  selectSizer.textContent = label;
  const textWidth = selectSizer.getBoundingClientRect().width;
  const cs = getComputedStyle(sel);
  const padLeft = parseFloat(cs.paddingLeft) || 8;
  const padRight = parseFloat(cs.paddingRight) || 22;
  const border = (parseFloat(cs.borderLeftWidth) || 1) + (parseFloat(cs.borderRightWidth) || 1);
  sel.style.width = Math.ceil(textWidth + padLeft + padRight + border + 2) + 'px';
  if (sel === $('engine-select')) sel.title = sel.value && label ? 'AI 引擎：' + label : '选择 AI 引擎';
  if (sel === $('model-select')) sel.title = sel.value && label ? '模型：' + label : '选择模型';
  if (sel === $('effort-select')) sel.title = sel.value && label ? label : '选择推理强度';
}
function fitAllModelSelects() {
  fitSelectWidth($('engine-select'));
  fitSelectWidth($('model-select'));
  fitSelectWidth($('effort-select'));
}

const isStandalonePwa = () => Boolean(window.matchMedia?.('(display-mode: standalone)').matches || (window.navigator as any).standalone === true);
const isIOSBrowser = () => /iP(?:hone|ad|od)/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isMobileBrowser = () => Boolean(
  /Android|iPhone|iPad|iPod|Mobile|HarmonyOS|MicroMessenger/i.test(navigator.userAgent) ||
  (navigator.maxTouchPoints > 1 && window.matchMedia?.('(max-width: 900px)').matches)
);
function updatePwaInstallUI() {
  const banner = $('pwa-install-bar');
  const menuRow = $('install-pwa-menu');
  const signinBtn = $('signin-install-pwa');
  if (native || isStandalonePwa()) {
    banner.hidden = true;
    menuRow.hidden = true;
    signinBtn.hidden = true;
    return;
  }
  const canPrompt = Boolean(deferredInstallPrompt);
  const available = canPrompt || isMobileBrowser();
  menuRow.hidden = !available;
  signinBtn.hidden = !available;
  $('install-pwa-menu-label').textContent = canPrompt ? '安装应用到桌面' : '添加到手机桌面';
  signinBtn.lastElementChild.textContent = canPrompt ? '安装 Telra 到桌面' : '安装 Telra 到手机桌面';
  banner.hidden = !available || pwaBannerDismissed || $('app').hidden;
  $('pwa-install-btn').textContent = canPrompt ? '安装' : '添加到桌面';
  $('pwa-banner-desc').textContent = canPrompt
    ? '一键安装到桌面，全屏快速启动'
    : isIOSBrowser()
      ? '在 Safari 点底部分享按钮，选择「添加到主屏幕」'
      : '添加到主屏幕，像原生 App 一样全屏使用';
}
function openInstallGuide() {
  const steps = isIOSBrowser()
    ? [
        '请确保在 Safari 浏览器中打开本页面（若在微信等内置浏览器中，请先点击右上角选择「在 Safari 中打开」）。',
        '点击浏览器底部工具栏的「分享」按钮（带向上箭头的方框图标）。',
        '向上滑动菜单，点击「添加到主屏幕」，再点击右上角「添加」即可在手机桌面看到 Telra 图标。',
      ]
    : [
        '若当前在微信、QQ 等内置浏览器中，请先点击右上角选择「在默认浏览器 / Chrome 中打开」。',
        '点击浏览器右上角或底部的菜单按钮（⋮ 或 ≡）。',
        '选择「安装应用」或「添加到主屏幕」，确认后即可从手机桌面全屏打开 Telra。',
      ];
  $('install-pwa-steps').replaceChildren(...steps.map(t => element('li', t)));
  showDialog('install-pwa-dialog');
}
async function triggerPwaInstall() {
  if (deferredInstallPrompt) {
    const promptEvent = deferredInstallPrompt;
    deferredInstallPrompt = null;
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice?.outcome === 'accepted') pwaBannerDismissed = true;
    } catch {}
    updatePwaInstallUI();
    return;
  }
  openInstallGuide();
}

function localUpdateImpact() {
  const localIds = new Set(
    (native && state?.deviceId && Array.isArray(state?.projects))
      ? state.projects.filter(p => p.deviceId === state.deviceId).map(p => p.id)
      : []
  );
  const localTurns = Array.isArray(state?.sessions)
    ? state.sessions.filter(s => Boolean(s?.activeTurn) && localIds.has(s.workspaceId)).length
    : 0;
  const localOps = Number.isInteger(state?.localRunningOps) && state.localRunningOps > 0
    ? state.localRunningOps
    : 0;
  const bgProcs = Array.isArray(state?.localBgProcesses) ? state.localBgProcesses : [];
  return {
    hasLocalTurn: localTurns > 0 || localOps > 0,
    localTurnCount: localTurns,
    localOpsCount: localOps,
    bgProcs,
    hasAny: localTurns > 0 || localOps > 0 || bgProcs.length > 0,
  };
}
function formatBgProcPreview(bgProcs) {
  const names = bgProcs.slice(0, 2).map(p => {
    const cmd = String(p?.command || p?.processId || '后台进程').replace(/\s+/g, ' ').trim();
    return cmd.length > 36 ? cmd.slice(0, 35) + '…' : cmd;
  });
  return bgProcs.length > 2 ? `${names.join('、')} 等 ${bgProcs.length} 个` : names.join('、');
}
function formatLocalUpdateWarning(impact) {
  if (!impact?.hasAny) return '';
  const bgCount = impact.bgProcs.length;
  const preview = bgCount > 0 ? formatBgProcPreview(impact.bgProcs) : '';
  if (impact.hasLocalTurn && bgCount > 0) {
    return `本机当前有正在执行的 AI 任务，且有 ${bgCount} 个由 Telra 启动的后台进程正在运行（${preview}）。点击「立即重启并更新」将中断本机任务并关闭这些后台服务；建议等待完成后再重启，或先选择「退出时更新」。`;
  }
  if (impact.hasLocalTurn) {
    return `本机当前仍有${impact.localTurnCount > 0 ? ' ' + impact.localTurnCount + ' 个' : ''}正在执行的 AI 任务。点击「立即重启并更新」将中断本机执行中的操作；建议等待完成后再重启，或先选择「退出时更新」。`;
  }
  return `本机当前有 ${bgCount} 个由 Telra 启动的后台进程正在运行（${preview}）。点击「立即重启并更新」会一并关闭这些后台服务并完成更新，也可先选择「退出时更新」。`;
}
function formatUpdateTime(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  } catch { return ''; }
}
function updateModeLabel(upd) {
  if (!upd) return '';
  const sizeText = upd.size ? fmtSize(upd.size) : '';
  const kindText = upd.mode === 'bundle' ? '轻量增量包' : '完整安装包';
  return sizeText ? `${kindText} · ${sizeText}` : kindText;
}
function applyUpdateState(next) {
  if (!next || typeof next !== 'object') return;
  updateState = next;
  renderUpdateUI();
}
async function runUpdateAction(fn) {
  if (!native || updateActionBusy) return;
  updateActionBusy = true;
  if ($('update-dialog').open) renderUpdateDialog();
  try {
    const snap = await fn();
    if (snap && typeof snap === 'object') updateState = snap;
  } catch (err: any) {
    if (updateState) updateState = { ...updateState, status: 'error', error: err?.message || 'UPDATE_CHECK_FAILED' };
    else updateState = { supported: true, status: 'error', error: err?.message || 'UPDATE_CHECK_FAILED' };
  } finally {
    updateActionBusy = false;
    renderUpdateUI();
  }
}
function triggerUpdateRestart(fromQuickButton = false) {
  if (!native || !updateState?.supported) return;
  if (updateState.status !== 'ready') {
    openUpdateDialog(false);
    return;
  }
  if (fromQuickButton && localUpdateImpact().hasAny) {
    openUpdateDialog(false);
    return;
  }
  void runUpdateAction(() => action('updateInstall', { relaunch: true }));
}
function openUpdateDialog(autoCheck = false) {
  if (!native) return;
  if ($('account-dialog').open) $('account-dialog').close();
  renderUpdateDialog();
  showDialog('update-dialog');
  if (!updateState) {
    void runUpdateAction(() => action('updateStatus')).then(() => {
      if (autoCheck && (!updateState || ['idle', 'up-to-date', 'error'].includes(updateState.status))) {
        void runUpdateAction(() => action('updateCheck', { manual: true }));
      }
    });
  } else if (autoCheck && ['idle', 'up-to-date', 'error'].includes(updateState.status)) {
    void runUpdateAction(() => action('updateCheck', { manual: true }));
  }
}
function renderUpdateUI() {
  const menuRow = $('check-updates-menu');
  const menuBadge = $('account-update-badge');
  const railBtn = $('update-rail-btn');
  const topbarBtn = $('topbar-update-btn');
  const signinBtn = $('signin-update-btn');
  if (!native || !updateState?.supported) {
    if (menuRow) menuRow.hidden = !native;
    if (menuBadge) menuBadge.hidden = true;
    if (railBtn) railBtn.hidden = true;
    if (topbarBtn) topbarBtn.hidden = true;
    if (signinBtn) signinBtn.hidden = true;
    if ($('update-dialog')?.open) renderUpdateDialog();
    return;
  }
  const st = updateState;
  const upd = st.update;
  const ver = upd?.version ? 'v' + upd.version : '';
  menuRow.hidden = false;

  if (st.status === 'ready' && ver) {
    menuBadge.textContent = '重启更新 ' + ver;
    menuBadge.className = 'menu-badge accent';
    menuBadge.hidden = false;
  } else if (st.status === 'downloading') {
    const pct = st.progress?.percent ?? 0;
    menuBadge.textContent = `下载中 ${pct}%`;
    menuBadge.className = 'menu-badge accent';
    menuBadge.hidden = false;
  } else if (st.status === 'available' && ver) {
    menuBadge.textContent = '新版本 ' + ver;
    menuBadge.className = 'menu-badge accent';
    menuBadge.hidden = false;
  } else if (st.status === 'installing') {
    menuBadge.textContent = '正在重启…';
    menuBadge.className = 'menu-badge accent';
    menuBadge.hidden = false;
  } else if (st.status === 'up-to-date') {
    menuBadge.textContent = '最新';
    menuBadge.className = 'menu-badge';
    menuBadge.hidden = false;
  } else {
    menuBadge.hidden = true;
  }

  const showPrompt = !st.dismissed && Boolean(upd) && ['available', 'downloading', 'ready', 'installing'].includes(st.status);
  railBtn.hidden = !showPrompt;
  if (showPrompt) {
    if (st.status === 'ready') {
      railBtn.className = 'nav-action update-rail-btn ready';
      $('update-rail-label').textContent = '重启以更新';
      $('update-rail-meta').textContent = ver;
      railBtn.title = `Telra ${ver} 已下载就绪，点击重启并更新`;
    } else if (st.status === 'installing') {
      railBtn.className = 'nav-action update-rail-btn ready installing';
      $('update-rail-label').textContent = '正在重启更新…';
      $('update-rail-meta').textContent = ver;
      railBtn.title = '正在关闭并应用更新…';
    } else if (st.status === 'downloading') {
      const pct = st.progress?.percent ?? 0;
      railBtn.className = 'nav-action update-rail-btn downloading';
      $('update-rail-label').textContent = '正在下载更新';
      $('update-rail-meta').textContent = `${pct}%`;
      railBtn.title = `正在后台下载 ${ver}（${pct}%），点击查看详情`;
    } else {
      railBtn.className = 'nav-action update-rail-btn';
      $('update-rail-label').textContent = '有可用更新';
      $('update-rail-meta').textContent = ver;
      railBtn.title = `发现新版本 ${ver}，点击查看更新内容`;
    }
  }

  const showTopbarPill = showPrompt && (st.status === 'ready' || st.status === 'available');
  topbarBtn.hidden = !showTopbarPill;
  if (showTopbarPill) {
    $('topbar-update-label').textContent = st.status === 'ready' ? `重启更新 ${ver}` : `新版本 ${ver}`;
    topbarBtn.title = st.status === 'ready' ? `点击重启并更新到 ${ver}` : `发现新版本 ${ver}`;
  }

  const showSigninBtn = showPrompt && !$('signin').hidden;
  signinBtn.hidden = !showSigninBtn;
  if (showSigninBtn) {
    $('signin-update-label').textContent = st.status === 'ready'
      ? `重启并更新至 ${ver}`
      : st.status === 'downloading'
        ? `正在下载更新 ${ver} (${st.progress?.percent ?? 0}%)`
        : `发现新版本 ${ver}`;
  }

  if (st.justUpdatedFrom && st.currentVersion && updateToastShownFor !== st.currentVersion && !$('app').hidden) {
    updateToastShownFor = st.currentVersion;
    showRemoteToast(`已更新至 Telra v${st.currentVersion}`);
  }
  if ($('update-dialog').open) renderUpdateDialog();
}
function renderUpdateDialog() {
  const st = updateState;
  const hero = $('update-hero');
  const titleEl = $('update-title');
  const subEl = $('update-subtitle');
  const progWrap = $('update-progress-wrap');
  const activeWarn = $('update-active-turn-warn');
  const errBox = $('update-error-box');
  const notesBox = $('update-notes-box');
  const notesContent = $('update-notes-content');
  const autoCb = $('pref-auto-update');
  const quitCb = $('pref-install-on-quit');
  const metaFoot = $('update-meta-foot');
  const dismissBtn = $('update-dismiss-btn');
  const laterBtn = $('update-later-btn');
  const cancelBtn = $('update-cancel-btn');
  const checkBtn = $('update-check-btn');
  const downloadBtn = $('update-download-btn');
  const installBtn = $('update-install-btn');

  const clientVer = st?.currentVersion || state?.clientVersion || '';
  const serverVer = state?.appVersion || '';
  const versionSummary = [
    clientVer ? `当前客户端 v${clientVer}` : '',
    serverVer && serverVer !== clientVer ? `服务端 v${serverVer}` : '',
  ].filter(Boolean).join(' · ');

  if (!st || !st.supported) {
    hero.className = 'update-hero';
    titleEl.textContent = '软件更新';
    subEl.textContent = versionSummary || '正在读取更新状态…';
    progWrap.hidden = true;
    activeWarn.hidden = true;
    errBox.hidden = true;
    notesBox.hidden = true;
    dismissBtn.hidden = laterBtn.hidden = cancelBtn.hidden = downloadBtn.hidden = installBtn.hidden = true;
    checkBtn.hidden = false;
    checkBtn.disabled = updateActionBusy;
    metaFoot.textContent = '';
    return;
  }

  const upd = st.update;
  const ver = upd?.version ? 'v' + upd.version : '';
  const modeInfo = updateModeLabel(upd);
  hero.className = 'update-hero ' + st.status;
  autoCb.checked = Boolean(st.autoCheck && st.autoDownload);
  quitCb.checked = Boolean(st.installOnQuit);
  autoCb.disabled = quitCb.disabled = updateActionBusy || st.status === 'installing';

  if (st.status === 'checking') {
    titleEl.textContent = '正在检查更新…';
    subEl.textContent = versionSummary;
  } else if (st.status === 'up-to-date') {
    titleEl.textContent = '已是最新版本';
    subEl.textContent = versionSummary;
  } else if (st.status === 'available') {
    titleEl.textContent = `发现新版本 ${ver}`;
    subEl.textContent = [versionSummary, modeInfo].filter(Boolean).join(' · ');
  } else if (st.status === 'downloading') {
    titleEl.textContent = `正在下载 ${ver}`;
    subEl.textContent = [versionSummary, modeInfo].filter(Boolean).join(' · ');
  } else if (st.status === 'ready') {
    titleEl.textContent = `${ver} 已准备就绪`;
    subEl.textContent = `重启应用即可完成更新${modeInfo ? '（' + modeInfo + '）' : ''}`;
  } else if (st.status === 'installing') {
    titleEl.textContent = `正在准备重启更新至 ${ver}…`;
    subEl.textContent = '正在优雅关闭连接并应用更新包，应用将自动重新打开。';
  } else if (st.status === 'error') {
    titleEl.textContent = '更新遇到问题';
    subEl.textContent = versionSummary;
  } else {
    titleEl.textContent = '检查软件更新';
    subEl.textContent = versionSummary;
  }

  const showProg = st.status === 'downloading' && Boolean(st.progress);
  progWrap.hidden = !showProg;
  if (showProg) {
    const pct = Math.max(0, Math.min(100, st.progress.percent ?? 0));
    const dlText = st.progress.totalBytes
      ? `${fmtSize(st.progress.downloadedBytes)} / ${fmtSize(st.progress.totalBytes)}`
      : fmtSize(st.progress.downloadedBytes);
    const spdText = st.progress.speedBps > 0 ? ` · ${fmtSize(st.progress.speedBps)}/s` : '';
    $('update-progress-text').textContent = dlText + spdText;
    $('update-progress-pct').textContent = pct + '%';
    $('update-progress-bar').setAttribute('aria-valuenow', String(pct));
    $('update-progress-fill').style.width = pct + '%';
  }

  const localImpact = st.status === 'ready' ? localUpdateImpact() : null;
  const warnText = localImpact?.hasAny ? formatLocalUpdateWarning(localImpact) : '';
  activeWarn.textContent = warnText;
  activeWarn.hidden = !warnText;

  let alertText = '';
  if (st.error) {
    alertText = message(Error(st.error));
  } else if (st.rolledBackVersion) {
    alertText = `上次更新至 v${st.rolledBackVersion} 时启动异常，已自动回滚到当前版本。`;
  } else if (upd?.blockedByFailure) {
    alertText = `版本 ${ver} 此前多次安装未成功，已暂停自动下载；如已修复，可点击「立即下载」手动重试。`;
  } else if (upd && !st.canInstall) {
    if (st.canInstallReason === 'MACOS_TRANSLOCATED') {
      alertText = '当前应用正从系统临时隔离目录（AppTranslocation）运行，无法自动更新；请将 Telra.app 拖入「应用程序」文件夹后重新打开。';
    } else if (st.canInstallReason === 'MACOS_READONLY') {
      alertText = '当前 Telra.app 所在目录没有写入权限，无法自动覆盖更新；请将其移至当前用户可写的应用程序目录后重试。';
    } else {
      alertText = '当前为开发源码运行模式，可查看新版本信息，不支持自动覆盖安装。';
    }
  }
  errBox.textContent = alertText;
  errBox.hidden = !alertText;
  errBox.className = st.error ? 'update-alert error' : 'update-alert';

  const notes = (upd?.notes || '').trim();
  notesBox.hidden = !notes;
  if (notes) notesContent.textContent = notes;

  const checkedTime = formatUpdateTime(st.lastCheckedAt);
  metaFoot.textContent = checkedTime ? `上次检查 ${checkedTime}` : '';

  const isInstalling = st.status === 'installing';
  const isDownloading = st.status === 'downloading';
  const isChecking = st.status === 'checking';
  const isReady = st.status === 'ready';
  const isAvail = st.status === 'available';

  dismissBtn.hidden = !(isAvail && upd?.version && !st.dismissed);
  laterBtn.hidden = !isReady;
  cancelBtn.hidden = !isDownloading;
  downloadBtn.hidden = !(isAvail && st.canInstall);
  installBtn.hidden = !(isReady && st.canInstall);
  checkBtn.hidden = isDownloading || isReady || isInstalling;

  dismissBtn.disabled = updateActionBusy;
  laterBtn.disabled = updateActionBusy;
  cancelBtn.disabled = updateActionBusy;
  downloadBtn.disabled = updateActionBusy;
  installBtn.disabled = updateActionBusy || isInstalling;
  checkBtn.disabled = updateActionBusy || isChecking;
  checkBtn.textContent = isChecking ? '检查中…' : '立即检查';
}

const groups = new Map(), unfolded = new Set();
try {
  const savedGroups = JSON.parse(localStorage.getItem(COLLAPSED_GROUPS_KEY) || '{}');
  if (savedGroups && typeof savedGroups === 'object') {
    for (const [k, v] of Object.entries(savedGroups)) {
      if (typeof v === 'boolean') groups.set(k, v);
    }
  }
} catch {}
const canUseProject = p => Boolean(state) && isLocal(p) && (!state.workspacePicker || (p.localMode !== undefined && !p.localUnavailable));
const mine = () => (state?.projects || []).filter(canUseProject);
const projectById = id => state?.projects?.find(p => p.id === id);
const deviceById = id => state?.devices?.find(d => d.id === id);
const sessionById = id => state?.sessions?.find(s => s.id === id);
const thread = () => state?.sessions.find(s => s.id === selected);
const project = () => projectById(thread()?.workspaceId ?? projectId);
const currentWorkspaceRoot = () => project()?.localPath || '';
const isLocal = p => Boolean(native && p && p.deviceId === state.deviceId);
const isRemoteAuthorized = p => Boolean(p && !isLocal(p) && p.ready && p.mode && p.mode !== 'revoked' && deviceById(p.deviceId)?.online && !deviceById(p.deviceId)?.disabled);
const selectableProjects = () => [...mine(), ...state.projects.filter(isRemoteAuthorized)];
const connecting = d => d && !d.disabled && !d.online && d.id === state?.deviceId && Date.now() < localConnectUntil;
const status = d => !online ? '状态未知' : !d ? '未连接' : d.disabled ? '已停用' : d.online ? '在线' : connecting(d) ? '连接中' : '离线';
const deviceName = d => d ? d.name + ' · ' + d.id.slice(0, 6) : '未知设备';
const lastSeen = d => d.lastSeen ? '最近在线 ' + new Date(d.lastSeen).toLocaleString('zh-CN', { hour12: false }) : '暂无在线记录';
const activeDialog = (): any => document.querySelector('dialog[open]');
function availableEngines() {
  if (Array.isArray(state?.engines) && state.engines.length) return state.engines;
  return state?.chatEngine && state.chatEngine !== 'mock' ? [state.chatEngine] : [];
}
function cleanEngineValue(eng) {
  const trimmed = typeof eng === 'string' ? eng.trim() : '';
  return trimmed && trimmed !== 'mock' ? trimmed : null;
}
function cleanTextOption(val) {
  const trimmed = typeof val === 'string' ? val.trim() : '';
  return trimmed || null;
}
function loadChatDefaultsPref() {
  const fallback = { mode: 'last', agent: null, model: null, effort: null };
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(CHAT_DEFAULTS_PREF_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    const mode = parsed?.mode === 'fixed' || parsed?.mode === 'none' || parsed?.mode === 'last' ? parsed.mode : 'last';
    const agent = cleanEngineValue(parsed?.agent);
    const model = agent ? cleanTextOption(parsed?.model) : null;
    const effort = model ? cleanTextOption(parsed?.effort) : null;
    return { mode, agent, model, effort };
  } catch {
    return fallback;
  }
}
function saveChatDefaultsPref(pref) {
  try {
    if (typeof localStorage === 'undefined') return;
    const mode = pref?.mode === 'fixed' || pref?.mode === 'none' || pref?.mode === 'last' ? pref.mode : 'last';
    const agent = cleanEngineValue(pref?.agent);
    const model = agent ? cleanTextOption(pref?.model) : null;
    const effort = model ? cleanTextOption(pref?.effort) : null;
    localStorage.setItem(CHAT_DEFAULTS_PREF_KEY, JSON.stringify({ mode, agent, model, effort }));
  } catch {}
}
function loadLastChatSelection() {
  try {
    if (typeof localStorage === 'undefined') return { agent: null, model: null, effort: null };
    const raw = localStorage.getItem(LAST_CHAT_SELECTION_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const agent = cleanEngineValue(parsed?.agent);
      const model = agent ? cleanTextOption(parsed?.model) : null;
      const effort = model ? cleanTextOption(parsed?.effort) : null;
      return { agent, model, effort };
    }
    // 向后兼容旧版单引擎缓存 key
    const legacyAgent = cleanEngineValue(localStorage.getItem(SELECTED_ENGINE_KEY));
    if (legacyAgent) return { agent: legacyAgent, model: null, effort: null };
  } catch {}
  return { agent: null, model: null, effort: null };
}
function saveLastChatSelection(sel) {
  try {
    if (typeof localStorage === 'undefined') return;
    const agent = cleanEngineValue(sel?.agent);
    const model = agent ? cleanTextOption(sel?.model) : null;
    const effort = model ? cleanTextOption(sel?.effort) : null;
    if (agent) {
      localStorage.setItem(LAST_CHAT_SELECTION_KEY, JSON.stringify({ agent, model, effort }));
      localStorage.setItem(SELECTED_ENGINE_KEY, agent);
    } else {
      localStorage.removeItem(LAST_CHAT_SELECTION_KEY);
      localStorage.removeItem(SELECTED_ENGINE_KEY);
    }
  } catch {}
}
function loadCachedEngine() {
  return loadLastChatSelection().agent;
}
function saveCachedEngine(eng) {
  const prev = loadLastChatSelection();
  const agent = cleanEngineValue(eng);
  if (!agent) saveLastChatSelection({ agent: null, model: null, effort: null });
  else if (prev.agent === agent) saveLastChatSelection(prev);
  else saveLastChatSelection({ agent, model: null, effort: null });
}
function normalizeSelectionForState(raw) {
  const engines = availableEngines();
  if (!engines.length) return { agent: null, model: null, effort: null };
  const rawAgent = cleanEngineValue(raw?.agent);
  const rawModel = cleanTextOption(raw?.model);
  const rawEffort = cleanTextOption(raw?.effort);
  let agent: any = null;
  if (engines.length === 1) {
    agent = engines[0];
    if (rawAgent && rawAgent !== agent) return { agent: null, model: null, effort: null };
  } else {
    if (!rawAgent || !engines.includes(rawAgent)) return { agent: null, model: null, effort: null };
    agent = rawAgent;
  }
  const models = modelsForEngine(agent);
  const chosenModel = rawModel ? models.find(m => m.id === rawModel) : null;
  if (!chosenModel) return { agent, model: null, effort: null };
  const efforts = Array.isArray(chosenModel.efforts) ? chosenModel.efforts : [];
  const validEffort = rawEffort && efforts.includes(rawEffort) ? rawEffort : null;
  return { agent, model: chosenModel.id, effort: validEffort };
}
function resolveDefaultPendingSelection() {
  const pref = loadChatDefaultsPref();
  if (pref.mode === 'none') return { agent: null, model: null, effort: null };
  const source = pref.mode === 'fixed' ? pref : loadLastChatSelection();
  if (!state) {
    return { agent: source.agent, model: source.model, effort: source.effort };
  }
  return normalizeSelectionForState(source);
}
function resetPendingSelection() {
  const next = resolveDefaultPendingSelection();
  pendingAgent = next.agent;
  pendingModel = next.model;
  pendingEffort = next.effort;
  pendingAutonomous = false;
}
function activeEngine() {
  const list = availableEngines();
  if (!list.length) return 'mock';
  const s = thread();
  if (s) {
    const chosen = s.options?.agent;
    return chosen && list.includes(chosen) ? chosen : list[0];
  }
  if (list.length === 1) return list[0];
  return pendingAgent && list.includes(pendingAgent) ? pendingAgent : null;
}
function engineLabel(eng = activeEngine()) {
  if (!eng) return 'AI';
  return ENGINE_LABELS[eng] ?? eng;
}
function modelsForEngine(eng = activeEngine()) {
  if (!eng || eng === 'mock') return [];
  if (state?.engineModels && Array.isArray(state.engineModels[eng])) return state.engineModels[eng];
  if (eng === state?.chatEngine && Array.isArray(state?.models)) return state.models;
  return [];
}
function pendingSelectionMissing() {
  if (thread()) return null;
  const engines = availableEngines();
  if (!engines.length) return null;
  const eng = engines.length > 1
    ? (pendingAgent && engines.includes(pendingAgent) ? pendingAgent : null)
    : engines[0];
  if (!eng) return { field: 'engine', targetId: 'engine-select', message: '请先选择 AI 引擎。' };
  const models = modelsForEngine(eng);
  if (models.length) {
    const chosen = pendingModel ? models.find(m => m.id === pendingModel) : null;
    if (!chosen) return { field: 'model', targetId: 'model-select', message: '请先选择模型。' };
    const efforts = Array.isArray(chosen.efforts) ? chosen.efforts : [];
    if (efforts.length && (!pendingEffort || !efforts.includes(pendingEffort))) {
      return { field: 'effort', targetId: 'effort-select', message: '请先选择推理强度。' };
    }
  }
  return null;
}

function notify(text = '') {
  const box = $('error');
  box.textContent = text;
  box.hidden = !text;
}
const sessionDisclosures = new Map<string, { turns: Set<string>; runs: Set<string>; tools: Set<string>; thinks: Set<string> }>();
function disclosureStateFor(sessionId: string | null | undefined) {
  const key = sessionId || '__default__';
  let st = sessionDisclosures.get(key);
  if (!st) {
    if (sessionDisclosures.size >= 40) {
      const oldest = sessionDisclosures.keys().next().value;
      if (oldest) sessionDisclosures.delete(oldest);
    }
    st = { turns: new Set(), runs: new Set(), tools: new Set(), thinks: new Set() };
    sessionDisclosures.set(key, st);
  }
  return st;
}
function drawLiveStream(sessionId: string | null | undefined = selected) {
  renderLive($('live'), live, engineLabel(), {
    workspaceRoot: currentWorkspaceRoot(),
    sessionId: sessionId || '',
    isWeb: !native,
    compactThinking: true,
  });
}
function clearLive() {
  live = { text: '', thinking: '', toolOutput: new Map() };
  renderLive($('live'), live, engineLabel(), { compactThinking: true });
}
function clearStreamReconnect() {
  if (streamReconnectTimer) { clearTimeout(streamReconnectTimer); streamReconnectTimer = null; }
}
function scheduleStreamReconnect(sessionId) {
  clearStreamReconnect();
  if (!sessionId || !state || tab !== 'chat' || selected !== sessionId) return;
  const baseMs = Math.min(5000, 1000 * (2 ** Math.min(streamReconnectAttempts, 3)));
  streamReconnectAttempts++;
  const delayMs = Math.round(baseMs * (0.85 + Math.random() * 0.3));
  streamReconnectTimer = setTimeout(() => {
    streamReconnectTimer = null;
    const current = thread();
    if (!state || !online || tab !== 'chat' || !current || current.id !== sessionId) return;
    ensureStream({ immediate: true });
    void syncHistory({ forceCheck: true });
  }, delayMs);
}
function stopStream({ keepBackoff = false } = {}) {
  clearStreamReconnect();
  if (eventSource) { eventSource.close(); eventSource = null; }
  if (native && subscribedSessionId) { void action('unsubscribe').catch(() => {}); }
  subscribedSessionId = null;
  if (!keepBackoff) streamReconnectAttempts = 0;
}
function ensureStream({ immediate = false } = {}) {
  const target = thread();
  if (!state || tab !== 'chat' || !target || !online || historySource !== 'server' || epoch !== target.historyEpoch) { stopStream(); return; }
  if (subscribedSessionId === target.id) return;
  if (!immediate && streamReconnectTimer) return;
  stopStream({ keepBackoff: true });
  const sid = target.id;
  subscribedSessionId = sid;
  if (native) {
    void action('subscribe', { sessionId: sid, afterSeq: seq })
      .then(res => {
        if (subscribedSessionId === sid && res && res.ok === false) {
          subscribedSessionId = null;
          scheduleStreamReconnect(sid);
        }
      })
      .catch(() => {
        if (subscribedSessionId === sid) {
          subscribedSessionId = null;
          scheduleStreamReconnect(sid);
        }
      });
  } else {
    const es = new EventSource(`/api/sessions/${sid}/stream?afterSeq=${seq}`);
    es.onopen = () => { if (eventSource === es) streamReconnectAttempts = 0; };
    es.addEventListener('events', e => {
      if (eventSource === es) streamReconnectAttempts = 0;
      try { applyStreamMessage({ type: 'events', payload: JSON.parse(e.data) }); } catch {}
    });
    es.addEventListener('delta', e => {
      if (eventSource === es) streamReconnectAttempts = 0;
      try { applyStreamMessage({ type: 'delta', payload: JSON.parse(e.data) }); } catch {}
    });
    es.onerror = () => {
      if (eventSource === es) {
        es.close(); eventSource = null; subscribedSessionId = null;
        scheduleStreamReconnect(sid);
      }
    };
    eventSource = es;
  }
}

function applyEventPage(page, target) {
  if (!target || page.sessionId !== target.id || page.workspaceId !== target.workspaceId) return;
  const local = epoch ? { sessionId: target.id, workspaceId: target.workspaceId, historyEpoch: epoch, events: rows, firstSeq, throughSeq: seq, hasOlder } : null;
  const merged = mergeIncrementalPage(local, page);
  if (merged.status === 'gap' || merged.status === 'resync_needed') {
    void syncHistory({ forceCheck: true });
    return;
  }
  const nextState = merged.state;
  if (page.events?.some(r => r.event?.type === 'assistant_text' || r.event?.type === 'turn_end' || r.event?.type === 'question_prompt' || r.event?.type === 'question_answer' || (r.event?.type === 'user_message' && r.event.steered))) {
    live.text = '';
    live.thinking = '';
  }
  for (const r of page.events ?? []) {
    if (r.event?.type === 'question_answer' && r.event.id) questionDrafts.delete(r.event.id);
  }
  for (const r of page.events ?? []) {
    if (r.event?.type === 'tool_call' && r.event.status !== 'running') live.toolOutput.delete(r.event.id);
  }
  const hadRows = rows.length > 0;
  const hasNewUserMsg = Boolean(page.events?.some(r => r.event?.type === 'user_message'));
  rows = nextState.events;
  epoch = nextState.historyEpoch;
  seq = nextState.throughSeq;
  firstSeq = nextState.firstSeq;
  hasOlder = nextState.hasOlder;
  historySource = 'server';
  historyStatus = 'ready';
  historyErrorText = '';
  historySyncSlow = false;
  if (target.lastSeq < seq) target.lastSeq = seq;
  target.historyEpoch = epoch;
  reconcileOptimisticWithRows(target.id, rows);
  updateOlderUI();
  updateHistoryUI();
  historyDirty = !drawHistory(effectiveRows(target.id, rows), !hadRows, { force: hasNewUserMsg });
  drawLiveStream(target.id);
  hydrateDeferredMedia($('live'));
  renderQueuedMessages();
  if (timelineScroller.isFollowing()) scrollTimelineToBottom();
  historyProblem = false;
  const turnEnded = Boolean(page.events?.some(r => r.event?.type === 'turn_end'));
  if (turnEnded && tab === 'chat' && selected === target.id && state?.user?.id != null) {
    sidebarStatus.markEndedAndRead(state.user.id, target.id, seq);
  }
  for (const r of page.events ?? []) {
    if (r.event?.type === 'turn_end' && r.event.context && typeof r.event.context.used === 'number') {
      liveContextBySession.set(target.id, {
        used: r.event.context.used,
        window: r.event.context.window ?? target.contextUsage?.window ?? null,
        engine: r.event.engine ?? activeEngine(),
        model: r.event.model ?? target.options?.model ?? null,
        updatedAt: r.ts || Date.now(),
      });
    } else if (r.event?.type === 'context_compacted' && r.event.after && typeof r.event.after.used === 'number') {
      liveContextBySession.set(target.id, {
        used: r.event.after.used,
        window: r.event.after.window ?? target.contextUsage?.window ?? null,
        engine: r.event.engine ?? activeEngine(),
        model: target.contextUsage?.model ?? target.options?.model ?? null,
        updatedAt: r.ts || Date.now(),
        compactedAt: r.ts || Date.now(),
      });
    }
  }
  renderContextMeter();
  schedulePersistCurrentSession(turnEnded ? 0 : 350);
  if (turnEnded) {
    fillShortTimeline();
    void refresh();
  }
}

function renderConnectProgress() {
  const box = $('connect-progress');
  const show = Boolean(native && restoring);
  box.hidden = !show;
  if (!show) return;
  let doneCount = 0;
  let activeLabel = '准备连接…';
  let activePercent = 5;
  const items = CONNECT_STEPS.map(([id, label], idx) => {
    const info = connectState.get(id);
    const st = info?.status ?? 'pending';
    if (st === 'done') doneCount++;
    const li = element('li', undefined, 'connect-step ' + (st === 'running' ? 'active' : st));
    li.append(element('i'));
    li.append(element('span', label));
    const badge = st === 'done' ? '完成' : st === 'running' ? '进行中…' : st === 'failed' ? '重试中' : '';
    if (badge) li.append(element('small', badge));
    if (st === 'running') {
      activeLabel = `步骤 ${idx + 1}/${CONNECT_STEPS.length}：正在${label}…`;
      activePercent = Math.round(((idx + 0.5) / CONNECT_STEPS.length) * 100);
    } else if (st === 'failed') {
      activeLabel = `步骤 ${idx + 1}/${CONNECT_STEPS.length}：${label}重试中…`;
      activePercent = Math.round(((idx + 0.3) / CONNECT_STEPS.length) * 100);
    }
    return li;
  });
  if (doneCount === CONNECT_STEPS.length) {
    activeLabel = '连接就绪，正在进入工作区…';
    activePercent = 100;
  } else if (doneCount > 0 && !CONNECT_STEPS.some(([id]) => ['running', 'failed'].includes(connectState.get(id)?.status))) {
    const nextIdx = Math.min(doneCount, CONNECT_STEPS.length - 1);
    activeLabel = `步骤 ${nextIdx + 1}/${CONNECT_STEPS.length}：准备${CONNECT_STEPS[nextIdx][1]}…`;
    activePercent = Math.round((doneCount / CONNECT_STEPS.length) * 100);
  }
  $('progress-step-label').textContent = activeLabel;
  $('progress-percent').textContent = activePercent + '%';
  $('progress-bar').setAttribute('aria-valuenow', String(activePercent));
  $('progress-fill').style.width = activePercent + '%';
  $('connect-steps').replaceChildren(...items);
}

function updateConnectProgress(payload) {
  if (!payload?.phase) return;
  const idx = CONNECT_STEPS.findIndex(([id]) => id === payload.phase);
  if (idx < 0) return;
  if (payload.status === 'running') {
    for (let i = 0; i < idx; i++) {
      const prevId = CONNECT_STEPS[i][0];
      if (connectState.get(prevId)?.status !== 'done') connectState.set(prevId, { status: 'done' });
    }
    for (let i = idx + 1; i < CONNECT_STEPS.length; i++) connectState.delete(CONNECT_STEPS[i][0]);
  }
  connectState.set(payload.phase, { status: payload.status, code: payload.code });
  if (restoring) {
    renderConnectProgress();
    if (payload.status === 'failed' && payload.code && errors[payload.code]) {
      $('restore-status').textContent = errors[payload.code] + '稍后会自动重试。';
      $('forget-login').hidden = false;
    } else if (payload.status === 'running') {
      $('restore-status').textContent = '正在建立到服务端的加密连接，请稍候…';
    }
  }
}

const queueDeadlines = new Map();
function syncQueueDeadlines(sessions) {
  const seen = new Set();
  const now = performance.now();
  for (const s of sessions ?? []) {
    const t = s.activeTurn;
    if (t?.queued && typeof t.queueRemainingMs === 'number') {
      seen.add(t.id);
      const estTarget = now + Math.max(0, t.queueRemainingMs);
      const prev = queueDeadlines.get(t.id);
      if (!prev || Math.abs(prev.targetLocalMs - estTarget) > 650) {
        queueDeadlines.set(t.id, { targetLocalMs: estTarget, position: t.queuePosition ?? 1 });
      } else {
        prev.position = t.queuePosition ?? prev.position ?? 1;
      }
    }
  }
  for (const id of [...queueDeadlines.keys()]) {
    if (!seen.has(id)) queueDeadlines.delete(id);
  }
}
function queuedSecondsLeft(turn) {
  if (!turn?.queued) return 0;
  const tracked = queueDeadlines.get(turn.id);
  const remMs = tracked ? tracked.targetLocalMs - performance.now() : (turn.queueRemainingMs ?? 0);
  return remMs > 0 ? Math.ceil(remMs / 1000) : 0;
}
function formatWorkingStatus(turn, engine) {
  if (!turn) return '';
  if (turn.cancelRequested) return '正在停止…';
  if (turn.queued) {
    const sec = queuedSecondsLeft(turn);
    const pos = queueDeadlines.get(turn.id)?.position ?? turn.queuePosition ?? 1;
    const prefix = pos > 1 ? `排队中（第 ${pos} 位）` : '排队中';
    return sec > 0 ? `${prefix} · ${sec}s` : `排队结束，正在进入 ${engine}…`;
  }
  return engine + ' 正在处理…';
}
function tickQueueCountdowns() {
  if (!queueDeadlines.size || !state?.sessions) return;
  let expiredAny = false;
  const cur = thread();
  if (cur?.activeTurn?.queued) {
    const sec = queuedSecondsLeft(cur.activeTurn);
    if (sec <= 0) expiredAny = true;
    $('working').hidden = false;
    $('working').className = 'working queued';
    $('working').lastElementChild.textContent = formatWorkingStatus(cur.activeTurn, engineLabel());
  }
  for (const badge of $('sessions').querySelectorAll('.thread-queue-badge[data-queue-turn]')) {
    const turnId = badge.dataset.queueTurn;
    const s = state.sessions.find(item => item.activeTurn?.id === turnId);
    if (!s?.activeTurn?.queued) continue;
    const sec = queuedSecondsLeft(s.activeTurn);
    if (sec <= 0) expiredAny = true;
    badge.textContent = sec > 0 ? `排队 ${sec}s` : '即将开始';
  }
  if (expiredAny && !busy && !polling) void refresh();
}
setInterval(tickQueueCountdowns, 250);

function applyStreamMessage(msg) {
  if (msg?.type === 'window_state') { applyWindowState(msg.payload); return; }
  if (msg?.type === 'focus_session') {
    const sid = msg.payload?.sessionId;
    if (sid && state?.sessions?.some(s => s.id === sid)) openThread(sid);
    return;
  }
  if (msg?.type === 'connect_progress') { updateConnectProgress(msg.payload); return; }
  if (msg?.type === 'update_state') { applyUpdateState(msg.payload); return; }
  if (msg?.type === 'browser_state') {
    if (state) state.localBrowser = msg.payload;
    renderBrowserSummary();
    if (!msg.payload?.builtin?.enabled && !browserDockState?.hasActivePage && browserDockOpen && toolDockTab === 'browser') {
      toolDockTab = native ? 'plugins' : 'memory';
    }
    renderBrowserDockUI();
    if ($('browser-dialog')?.open) void refreshBrowserStatus();
    return;
  }
  if (msg?.type === 'plugins_state') {
    if (state) state.localPlugins = msg.payload;
    renderPluginsSummary();
    renderBrowserDockUI();
    if ($('devices-dialog')?.open) renderDevices();
    if ($('plugins-dialog')?.open && !pluginsBusy) void refreshPluginsStatus();
    if (browserDockOpen && toolDockTab === 'plugins' && !pluginsBusy) void refreshPluginsStatus();
    return;
  }
  if (msg?.type === 'builtin_browser_state') {
    applyBuiltinBrowserState(msg.payload);
    return;
  }
  if (msg?.type === 'stream_open') {
    if (msg.payload?.sessionId && subscribedSessionId === msg.payload.sessionId) {
      streamReconnectAttempts = 0;
    }
    return;
  }
  if (msg?.type === 'stream_closed') {
    if (msg.payload?.sessionId && subscribedSessionId === msg.payload.sessionId) {
      subscribedSessionId = null;
      scheduleStreamReconnect(msg.payload.sessionId);
    }
    return;
  }
  if (msg?.type === 'system_resume') {
    streamReconnectAttempts = 0;
    clearStreamReconnect();
    if (!busy && (restoring || state)) {
      void refresh(true).then(() => { if (tab === 'chat' && selected) ensureStream({ immediate: true }); });
    }
    return;
  }
  if (msg?.type === 'delta' && msg.payload?.delta?.kind === 'pending_queue' && state?.sessions) {
    const d = msg.payload.delta;
    const s = state.sessions.find(item => item.id === (d.sessionId || msg.payload.sessionId));
    if (s) {
      s.pendingMessages = Array.isArray(d.pendingMessages) ? d.pendingMessages : [];
      reconcileOptimisticQueue(s.id, s.pendingMessages);
      if (selected === s.id) {
        renderQueuedMessages();
        controls();
      }
    }
    return;
  }
  if (msg?.type === 'delta' && msg.payload?.delta?.kind === 'queue' && state?.sessions) {
    const d = msg.payload.delta;
    const s = state.sessions.find(item => item.id === msg.payload.sessionId);
    if (s?.activeTurn && s.activeTurn.id === d.turnId) {
      if (d.queued === false || (typeof d.remainingMs === 'number' && d.remainingMs <= 0)) {
        s.activeTurn.queued = false;
        s.activeTurn.state = 'running';
        delete s.activeTurn.queueRemainingMs;
        queueDeadlines.delete(d.turnId);
      } else {
        s.activeTurn.queued = true;
        s.activeTurn.state = 'queued';
        s.activeTurn.queuePosition = d.position ?? 1;
        s.activeTurn.queueRemainingMs = d.remainingMs;
        queueDeadlines.set(d.turnId, { targetLocalMs: performance.now() + Math.max(0, d.remainingMs), position: d.position ?? 1 });
      }
      render();
    }
    return;
  }
  const target = thread();
  if (!target || tab !== 'chat') return;
  if (msg.type === 'events' && msg.payload?.sessionId === target.id) {
    streamReconnectAttempts = 0;
    applyEventPage(msg.payload, target);
  } else if (msg.type === 'delta' && msg.payload?.sessionId === target.id) {
    streamReconnectAttempts = 0;
    const d = msg.payload.delta;
    if (!d) return;
    const view = $('timeline');
    const following = timelineScroller.isFollowing();
    let contentUpdated = false;
    if (d.kind === 'live_reset') {
      live.text = '';
      live.thinking = '';
      drawLiveStream(target.id);
      contentUpdated = true;
    } else if (d.kind === 'text' && typeof d.text === 'string') {
      live.text += d.text;
      drawLiveStream(target.id);
      hydrateDeferredMedia($('live'));
      contentUpdated = true;
      if (!following) updateScrollBottomBtn({ hasNew: true });
    } else if (d.kind === 'thinking' && typeof d.text === 'string') {
      live.thinking += d.text;
      drawLiveStream(target.id);
      contentUpdated = true;
      if (!following) updateScrollBottomBtn({ hasNew: true });
    } else if (d.kind === 'tool_output' && d.id && typeof d.text === 'string') {
      const prev = live.toolOutput.get(d.id) ?? '';
      live.toolOutput.set(d.id, (prev + d.text).slice(-12000));
      const pre = $('events').querySelector(`details.tool-step[data-call="${CSS.escape(d.id)}"] pre`);
      if (pre) { pre.textContent = live.toolOutput.get(d.id); contentUpdated = true; }
    } else if (d.kind === 'context' && typeof d.used === 'number' && Number.isFinite(d.used)) {
      const prev = liveContextBySession.get(target.id);
      liveContextBySession.set(target.id, {
        used: d.used,
        window: (typeof d.window === 'number' && d.window > 0) ? d.window : (prev?.window ?? target.contextUsage?.window ?? null),
        engine: activeEngine(),
        model: target.options?.model ?? prev?.model ?? target.contextUsage?.model ?? null,
        updatedAt: Date.now(),
        ...(d.compactedAt ? { compactedAt: d.compactedAt } : (prev?.compactedAt ? { compactedAt: prev.compactedAt } : {})),
      });
      renderContextMeter();
    }
    if (contentUpdated && timelineScroller.isFollowing()) scrollTimelineToBottom(view);
  }
}
if (native?.onEvent) native.onEvent(applyStreamMessage);

function keyFor(id = selected, workspace = projectId) {
  if (!state?.user || (!id && !workspace)) return null;
  return 'device-draft:' + state.user.id + ':' + (id || 'new:' + workspace);
}
function draftAt(key) {
  try { return JSON.parse(sessionStorage.getItem(key || '') || 'null') || {}; } catch { return {}; }
}
function saveDraft(key, entry) {
  if (!key) return;
  if (entry.text || entry.createId) sessionStorage.setItem(key, JSON.stringify(entry));
  else sessionStorage.removeItem(key);
}
function updateOlderUI() {
  const btn = $('load-older');
  btn.hidden = !hasOlder || !rows.length;
  btn.disabled = loadingOlder || !online;
  btn.textContent = loadingOlder ? '正在加载更早消息…' : '↑ 向上滚动或点击加载更早记录';
}
function clearSlowLoadTimer() {
  if (slowLoadTimer) { clearTimeout(slowLoadTimer); slowLoadTimer = null; }
}
function isTimelineVisible(view = $('timeline')) {
  return Boolean(view && !view.hidden && !$('chat').hidden && !$('app').hidden);
}
const timelineScroller = createTimelineAutoScroll($('timeline'), {
  isVisible: isTimelineVisible,
  onFollowChange: () => updateScrollBottomBtn(),
  onScroll: info => {
    hideLinkHover();
    hideLinkMenu();
    updateScrollBottomBtn();
    if (info.scrollingUp && !info.followBottom && info.scrollTop <= Math.min(240, info.clientHeight / 2) && hasOlder && !loadingOlder && online && tab === 'chat') {
      void loadOlderHistory();
    }
  },
});
{
  const view = $('timeline');
  view.addEventListener('scroll', () => timelineScroller.handleScroll(), { passive: true });
  view.addEventListener('wheel', e => {
    timelineScroller.handleWheel(e);
    if (e.deltaY < 0 && view.scrollTop <= 16 && hasOlder && !loadingOlder && online && tab === 'chat') {
      void loadOlderHistory();
    }
  }, { passive: true });
  view.addEventListener('pointerdown', e => timelineScroller.handlePointerDown(e), { passive: true });
  window.addEventListener('pointerup', () => timelineScroller.handlePointerUp(), { passive: true });
  window.addEventListener('pointercancel', () => timelineScroller.handlePointerUp(), { passive: true });
  view.addEventListener('touchstart', e => timelineScroller.handleTouchStart(e), { passive: true });
  view.addEventListener('touchmove', e => timelineScroller.handleTouchMove(e), { passive: true });
  view.addEventListener('touchend', () => timelineScroller.handleTouchEnd(), { passive: true });
  view.addEventListener('touchcancel', () => timelineScroller.handleTouchEnd(), { passive: true });
  view.addEventListener('keydown', e => timelineScroller.handleKeyDown(e));
  if (typeof ResizeObserver === 'function') {
    const timelineResizeObserver = new ResizeObserver(() => timelineScroller.handleResize());
    timelineResizeObserver.observe(view);
    if (view.firstElementChild) timelineResizeObserver.observe(view.firstElementChild);
  }
}
function isTimelinePinned() {
  return timelineScroller.isFollowing();
}
function scrollTimelineToBottom(view = $('timeline'), { pin = false, smooth = false } = {}) {
  if (pin) timelineScroller.pinToBottom({ smooth });
  else timelineScroller.syncIfFollowing();
  pendingScrollBottom = timelineScroller.hasPendingScrollBottom();
  if (view === $('timeline')) updateScrollBottomBtn();
}
function updateHistoryUI() {
  const s = thread();
  const inThread = Boolean(s && tab === 'chat');
  const hasRows = rows.length > 0;
  const view = $('timeline');
  const showLoading = inThread && historyStatus === 'loading' && !hasRows;
  const showError = inThread && historyStatus === 'error' && !hasRows;
  const showEmpty = inThread && historyStatus === 'ready' && !hasRows && !s?.activeTurn && !live.text && !live.thinking;
  $('history-loading').hidden = !showLoading;
  $('history-error').hidden = !showError;
  $('history-empty').hidden = !showEmpty;
  if (showError) {
    $('history-error-text').textContent = historyErrorText || '会话记录加载失败，请检查网络后重试。';
    $('retry-history').disabled = !online;
  }
  const syncBar = $('history-sync');
  const showSyncing = inThread && hasRows && historyStatus === 'syncing';
  const showSyncWarn = inThread && hasRows && !showSyncing && (historyProblem || !online);
  const hasNewerOnServer = Boolean(s && Number.isSafeInteger(s.lastSeq) && s.lastSeq > seq);
  syncBar.hidden = !showSyncing && !showSyncWarn;
  if (!syncBar.hidden) {
    syncBar.classList.toggle('warn', showSyncWarn);
    $('history-sync-spinner').hidden = !showSyncing;
    $('history-sync-text').textContent = showSyncing
      ? historySyncSlow
        ? '网络响应较慢，仍在同步最新消息…'
        : hasNewerOnServer
          ? '正在加载最新消息…'
          : '正在同步最新记录…'
      : !online
        ? '当前离线，显示本地缓存记录'
        : historySource === 'cache'
          ? '当前显示本地缓存，暂时无法同步最新记录'
          : '暂时无法同步最新记录';
    $('history-sync-retry').hidden = !showSyncWarn || !online;
  }
  if (inThread && (pendingScrollBottom || timelineScroller.isFollowing() || timelineScroller.hasPendingScrollBottom())) {
    scrollTimelineToBottom(view);
  }
  updateOlderUI();
}
function currentHistoryRecord(target = thread()) {
  if (!target || !epoch) return null;
  return {
    sessionId: target.id,
    workspaceId: target.workspaceId,
    historyEpoch: epoch,
    events: rows,
    firstSeq,
    throughSeq: seq,
    hasOlder,
  };
}
function persistCurrentSession(target = thread()) {
  if (!state?.user?.id || !target || !epoch || !rows.length) return;
  void sessionCache.set(state.user.id, currentHistoryRecord(target));
}
function schedulePersistCurrentSession(delayMs = 350) {
  if (cacheSaveTimer) { clearTimeout(cacheSaveTimer); cacheSaveTimer = null; }
  const target = thread();
  if (!state?.user?.id || !target || !epoch || !rows.length) return;
  if (delayMs <= 0) { persistCurrentSession(target); return; }
  const snap = { userId: state.user.id, record: currentHistoryRecord(target) };
  cacheSaveTimer = setTimeout(() => {
    cacheSaveTimer = null;
    if (snap.record) void sessionCache.set(snap.userId, snap.record);
  }, delayMs);
}
function resetHistory() {
  generation++;
  if (historyAbort) { try { historyAbort.abort(); } catch {} historyAbort = null; }
  clearSlowLoadTimer();
  if (cacheSaveTimer) { clearTimeout(cacheSaveTimer); cacheSaveTimer = null; }
  hideRemoteToast(true); remoteToastShownFor = null;
  historySyncPromise = null; historySyncGen = 0; pendingForceHistorySync = false;
  stopStream();
  clearLive();
  rows = []; seq = 0; firstSeq = 0; hasOlder = false; loadingOlder = false; epoch = null;
  historyProblem = historyDirty = false;
  historyStatus = 'idle'; historySource = 'none'; historyErrorText = ''; historySyncSlow = false;
  timelineScroller.reset();
  pendingScrollBottom = false;
  $('history-loading-text').textContent = '正在加载会话记录…';
  $('events').replaceChildren();
  updateHistoryUI();
}

function getOptimisticMessages(sessionId) {
  if (!sessionId) return [];
  return optimisticMessagesBySession.get(sessionId) ?? [];
}
function getOptimisticQueue(sessionId) {
  if (!sessionId) return [];
  return optimisticQueuedBySession.get(sessionId) ?? [];
}
function reconcileOptimisticWithRows(sessionId, serverRows) {
  const list = optimisticMessagesBySession.get(sessionId);
  if (!list?.length || !Array.isArray(serverRows) || !serverRows.length) return;
  const maxSeq = serverRows.at(-1)?.seq ?? 0;
  const reqIds = new Set();
  for (const r of serverRows) {
    if (r?.event?.type === 'user_message' && r.event.requestId) reqIds.add(r.event.requestId);
  }
  const remaining = list.filter(item => {
    if (item.requestId && reqIds.has(item.requestId)) return false;
    if (Number.isSafeInteger(item.acceptedSeq) && item.acceptedSeq > 0 && maxSeq >= item.acceptedSeq) return false;
    const matched = serverRows.some(r =>
      r?.event?.type === 'user_message' &&
      r.event.text === item.text &&
      Math.abs((r.ts || 0) - item.createdAt) < 120000
    );
    if (matched && item.status !== 'failed') return false;
    return true;
  });
  if (remaining.length) optimisticMessagesBySession.set(sessionId, remaining);
  else optimisticMessagesBySession.delete(sessionId);
}
function reconcileOptimisticQueue(sessionId, serverPending) {
  const list = optimisticQueuedBySession.get(sessionId);
  if (!list?.length) return;
  const reqIds = new Set((serverPending ?? []).map(m => m.requestId).filter(Boolean));
  const remaining = list.filter(item => !(item.requestId && reqIds.has(item.requestId)));
  if (remaining.length) optimisticQueuedBySession.set(sessionId, remaining);
  else optimisticQueuedBySession.delete(sessionId);
}
function effectiveRows(sessionId = selected, baseRows = rows) {
  const safeBase = Array.isArray(baseRows) ? baseRows : [];
  if (!sessionId) return safeBase;
  reconcileOptimisticWithRows(sessionId, safeBase);
  const opt = getOptimisticMessages(sessionId);
  if (!opt.length) return safeBase;
  const virtualRows = opt.map((item, idx) => ({
    seq: (safeBase.at(-1)?.seq ?? seq ?? 0) + 1000000 + idx,
    ts: item.createdAt,
    event: {
      type: 'user_message',
      text: item.text,
      requestId: item.requestId,
      ...(item.steered ? { steered: true, steerMode: item.steerMode || 'native' } : {}),
      ...(item.attachments?.length ? { attachments: item.attachments } : {}),
      ...(item.localFiles?.length ? { localFiles: item.localFiles } : {}),
      _optimistic: {
        status: item.status,
        label: item.label || '发送中…',
        error: item.error || '',
      },
    },
  }));
  return [...safeBase, ...virtualRows];
}

function applyDirectUserEvent(sessionId, userEvent) {
  if (!userEvent || !isValidEventRow(userEvent) || selected !== sessionId) return;
  const target = thread();
  if (!target || target.id !== sessionId) return;
  if (!epoch && target.historyEpoch) epoch = target.historyEpoch;
  const existing = rows.some(r => r.seq === userEvent.seq);
  if (!existing) {
    rows = [...rows, userEvent].sort((a, b) => a.seq - b.seq);
    if (!firstSeq || userEvent.seq < firstSeq) firstSeq = userEvent.seq;
    if (userEvent.seq > seq) seq = userEvent.seq;
    if ((target.lastSeq ?? 0) < userEvent.seq) target.lastSeq = userEvent.seq;
    historySource = 'server';
    historyStatus = 'ready';
  }
  reconcileOptimisticWithRows(sessionId, rows);
  updateHistoryUI();
  historyDirty = !drawHistory(effectiveRows(sessionId, rows), false, { force: true });
  schedulePersistCurrentSession(200);
}

function renderQueuedMessages() {
  const box = $('queued-messages');
  if (!box) return;
  const s = thread();
  if (!s || tab !== 'chat') {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const serverList = Array.isArray(s.pendingMessages) ? s.pendingMessages : [];
  reconcileOptimisticQueue(s.id, serverList);
  const optList = getOptimisticQueue(s.id);
  const total = serverList.length + optList.length;
  box.hidden = total === 0;
  if (!total) {
    box.replaceChildren();
    return;
  }
  const paused = !s.activeTurn && serverList.length > 0;
  const hasSteeringItem = Boolean(s.activeTurn) && (serverList.some(m => m.steered) || optList.some(m => m.steered));
  const head = element('div', undefined, 'queue-head');
  const title = element('span');
  const headSubtitle = paused
    ? ' · 已暂停（手动停止后保留）'
    : hasSteeringItem
      ? ' · 正在中断当前回复并切换至插队指令…'
      : ' · 当前回复完成后自动依次执行';
  title.append(element('strong', `待发送指令（${total}）`), headSubtitle);
  const headActions = element('div', undefined, 'queue-head-actions');
  if (paused && online) {
    const resumeBtn = element('button', '继续发送', 'queue-btn primary');
    resumeBtn.type = 'button';
    resumeBtn.onclick = () => void flushQueuedForSession(s.id);
    headActions.append(resumeBtn);
  }
  head.append(title, headActions);

  const listEl = element('div', undefined, 'queue-list');
  const makeRow = (idx, item, kind) => {
    const row = element('div', undefined, 'queue-item' + (kind === 'opt' ? (item.status === 'failed' ? ' failed' : ' sending') : ''));
    row.append(element('span', `#${idx + 1}`, 'queue-idx'));
    const body = element('div', undefined, 'queue-body');
    if (item.steered) body.append(element('span', '插队', 'queue-steer-badge'));
    const preview = String(item.text || '').replace(/\s+/g, ' ').trim();
    const txt = element('span', preview || '(仅附件)', 'queue-text');
    txt.title = item.text || '';
    body.append(txt);
    const attCount = (item.attachments?.length || 0) + (item.localFiles?.length || 0);
    if (attCount > 0) body.append(element('span', `+${attCount} 文件`, 'queue-meta'));
    if (kind === 'opt') {
      body.append(element('span', item.status === 'failed' ? (item.error || '加入队列失败') : (item.label || '正在加入…'), 'queue-meta'));
    } else if (item.steered && s.activeTurn) {
      body.append(element('span', '即将插队执行…', 'queue-meta'));
    }
    row.append(body);
    const acts = element('div', undefined, 'queue-actions');
    if (kind === 'server') {
      if (online && !item.steered) {
        const isNative = s.activeTurn?.steerMode === 'native';
        const steerBtn = element('button', s.activeTurn ? (isNative ? '引导' : '插队') : '发送', 'queue-btn steer');
        steerBtn.type = 'button';
        steerBtn.title = s.activeTurn
          ? (isNative ? '立即注入当前回复进行引导' : '中断当前回复并立即插队发送')
          : '立即发送此条指令';
        steerBtn.onclick = () => void steerQueuedItem(s.id, item.id);
        acts.append(steerBtn);
      }
      const editBtn = element('button', '编辑', 'queue-btn');
      editBtn.type = 'button';
      editBtn.title = '撤回至输入框编辑';
      editBtn.onclick = () => void recallQueuedItem(s.id, item);
      const delBtn = element('button', '删除', 'queue-btn danger');
      delBtn.type = 'button';
      delBtn.onclick = () => void removeQueuedItem(s.id, item.id);
      acts.append(editBtn, delBtn);
    } else if (item.status === 'failed') {
      const retryBtn = element('button', '重试', 'queue-btn');
      retryBtn.type = 'button';
      retryBtn.onclick = () => void retryOptimisticItem(s.id, item.requestId, true);
      const revBtn = element('button', '退回', 'queue-btn');
      revBtn.type = 'button';
      revBtn.onclick = () => revertOptimisticItem(s.id, item.requestId, true);
      const delBtn = element('button', '删除', 'queue-btn danger');
      delBtn.type = 'button';
      delBtn.onclick = () => dismissOptimisticItem(s.id, item.requestId, true);
      acts.append(retryBtn, revBtn, delBtn);
    }
    row.append(acts);
    return row;
  };
  serverList.forEach((item, i) => listEl.append(makeRow(i, item, 'server')));
  optList.forEach((item, i) => listEl.append(makeRow(serverList.length + i, item, 'opt')));
  box.replaceChildren(head, listEl);
}

async function steerQueuedItem(sessionId, queueId) {
  try {
    const res = await action('steerQueuedMessage', { sessionId, queueId });
    const target = state?.sessions?.find(x => x.id === sessionId);
    if (target) {
      if (Array.isArray(res?.pendingMessages)) target.pendingMessages = res.pendingMessages;
      if (res?.activeTurn !== undefined) {
        target.activeTurn = res.activeTurn;
        if (res.activeTurn) sidebarStatus.markRunning(state?.user?.id, sessionId);
        syncQueueDeadlines(state.sessions);
      }
    }
    if (res?.userEvent && selected === sessionId) {
      if (res.steered && res.steerMode === 'native') {
        live.text = '';
        live.thinking = '';
        drawLiveStream(sessionId);
      }
      applyDirectUserEvent(sessionId, res.userEvent);
      scrollTimelineToBottom($('timeline'), { pin: true });
    }
    render();
    ensureStream({ immediate: true });
    void refresh(false);
  } catch (err: any) {
    notify(message(err));
  }
}

async function removeQueuedItem(sessionId, queueId) {
  try {
    const res = await action('removeQueuedMessage', { sessionId, queueId });
    const target = state?.sessions?.find(x => x.id === sessionId);
    if (target && Array.isArray(res?.pendingMessages)) target.pendingMessages = res.pendingMessages;
    renderQueuedMessages();
    controls();
  } catch (err: any) {
    notify(message(err));
  }
}
async function recallQueuedItem(sessionId, item) {
  try {
    const res = await action('removeQueuedMessage', { sessionId, queueId: item.id });
    const target = state?.sessions?.find(x => x.id === sessionId);
    if (target && Array.isArray(res?.pendingMessages)) target.pendingMessages = res.pendingMessages;
    if (selected === sessionId) {
      const cur = $('draft').value;
      $('draft').value = cur.trim() ? `${cur}\n${item.text}` : item.text;
      if (Array.isArray(item.localFiles) && item.localFiles.length) {
        attachLocalFileRefs(item.localFiles);
      }
      rememberInput();
      $('draft').focus();
    }
    renderQueuedMessages();
    controls();
  } catch (err: any) {
    notify(message(err));
  }
}
async function flushQueuedForSession(sessionId) {
  try {
    const res = await action('flushQueuedMessages', { sessionId });
    const target = state?.sessions?.find(x => x.id === sessionId);
    if (target) {
      if (Array.isArray(res?.pendingMessages)) target.pendingMessages = res.pendingMessages;
      if (res?.activeTurn) {
        target.activeTurn = res.activeTurn;
        sidebarStatus.markRunning(state?.user?.id, sessionId);
      }
    }
    if (res?.userEvent && selected === sessionId) {
      applyDirectUserEvent(sessionId, res.userEvent);
    }
    render();
    void refresh(false);
  } catch (err: any) {
    notify(message(err));
  }
}

function renderPendingAttachments() {
  const strip = $('pending-attachments');
  strip.hidden = !pendingAttachments.length;
  strip.replaceChildren(...pendingAttachments.map(att => {
    if (att.kind === 'local_ref') {
      const chip = element('span', undefined, 'att-chip local-ref');
      chip.dataset.attId = att.localId;
      chip.title = `本地路径引用（不上传）：${att.localPath}`;
      chip.append(
        icon(att.isDirectory ? 'folder' : 'paperclip'),
        element('span', att.name, 'att-chip-name'),
        element('span', att.isDirectory ? '目录' : '本地路径', 'att-local-badge'),
      );
      const del = element('button', undefined, 'att-chip-del');
      del.type = 'button'; del.title = '移除引用'; del.setAttribute('aria-label', '移除 ' + att.name);
      del.append(icon('close'));
      del.onclick = () => removePendingAttachment(att.localId);
      chip.append(del);
      return chip;
    }
    const isUploading = att.status === 'uploading';
    const isError = att.status === 'error';
    const pct = Math.max(0, Math.min(100, Math.round(att.progress || 0)));
    const tip = `${att.name}${att.size ? ' (' + fmtSize(att.size) + ')' : ''}${att.localPath ? '\n路径：' + att.localPath : ''}${isError && att.error ? ' · ' + att.error : ''}`;
    if (att.isImage && att.previewUrl) {
      const card = element('div', undefined, 'att-card' + (isError ? ' error' : ''));
      card.dataset.attId = att.localId;
      const wrap = element('div', undefined, 'att-thumb-wrap');
      const thumbBtn = element('button', undefined, 'att-thumb-btn');
      thumbBtn.type = 'button';
      thumbBtn.title = `点击预览 ${tip}`;
      thumbBtn.setAttribute('aria-label', `预览图片 ${att.name}`);
      const img = element('img', undefined, 'att-thumb');
      img.src = att.previewUrl; img.alt = att.name;
      thumbBtn.append(img);
      thumbBtn.onclick = () => openImagePreview({ url: att.previewUrl, name: att.name, size: att.size });
      wrap.append(thumbBtn);
      if (isUploading) {
        const overlay = element('div', undefined, 'att-overlay');
        overlay.append(element('span', pct > 0 ? pct + '%' : '上传中', 'att-overlay-text'));
        const bar = element('div', undefined, 'att-overlay-bar');
        const fill = element('div', undefined, 'att-overlay-fill');
        fill.style.width = pct + '%';
        bar.append(fill);
        overlay.append(bar);
        wrap.append(overlay);
      } else if (isError) {
        const overlay = element('div', undefined, 'att-overlay error');
        const retry = element('button', undefined, 'att-retry-btn');
        retry.type = 'button';
        retry.title = att.error || '重新上传';
        retry.append(icon('refresh'), element('span', '重试'));
        retry.onclick = e => { e.stopPropagation(); retryAttachment(att); };
        overlay.append(element('span', '失败'), retry);
        if (att.localPath) {
          const usePath = element('button', '仅传路径', 'att-retry-btn');
          usePath.type = 'button';
          usePath.title = '不上传文件，仅将本地路径和文件名传给 AI';
          usePath.onclick = e => { e.stopPropagation(); convertAttachmentToLocalRef(att); };
          overlay.append(usePath);
        }
        wrap.append(overlay);
      }
      const del = element('button', undefined, 'att-remove');
      del.type = 'button'; del.title = '移除附件'; del.setAttribute('aria-label', '移除 ' + att.name);
      del.append(icon('close'));
      del.onclick = e => { e.stopPropagation(); removePendingAttachment(att.localId); };
      wrap.append(del);
      const cap = element('span', att.name, 'att-card-name');
      cap.title = tip;
      card.append(wrap, cap);
      return card;
    }
    const chip = element('span', undefined, 'att-chip' + (isError ? ' error' : ''));
    chip.dataset.attId = att.localId;
    chip.title = tip;
    chip.append(icon('paperclip'), element('span', att.name, 'att-chip-name'));
    if (isUploading) {
      chip.append(element('span', pct > 0 ? pct + '%' : '上传中', 'att-chip-pct'));
      const bar = element('div', undefined, 'att-chip-bar');
      const fill = element('div', undefined, 'att-chip-fill');
      fill.style.width = pct + '%';
      bar.append(fill);
      chip.append(bar);
    } else if (isError) {
      const retry = element('button', '重试', 'att-chip-retry');
      retry.type = 'button';
      retry.onclick = () => retryAttachment(att);
      chip.append(retry);
      if (att.localPath) {
        const usePath = element('button', '仅传路径', 'att-chip-action');
        usePath.type = 'button';
        usePath.onclick = () => convertAttachmentToLocalRef(att);
        chip.append(usePath);
      }
    }
    const del = element('button', undefined, 'att-chip-del');
    del.type = 'button'; del.title = '移除附件'; del.setAttribute('aria-label', '移除 ' + att.name);
    del.append(icon('close'));
    del.onclick = () => removePendingAttachment(att.localId);
    chip.append(del);
    return chip;
  }));
}
function updateAttachmentProgressDom(att) {
  const node = $('pending-attachments').querySelector(`[data-att-id="${CSS.escape(att.localId)}"]`);
  if (!node) return;
  const pct = Math.max(0, Math.min(100, Math.round(att.progress || 0)));
  const label = pct > 0 ? pct + '%' : '上传中';
  const textEl = node.querySelector('.att-overlay-text, .att-chip-pct');
  if (textEl) textEl.textContent = label;
  const fillEl = node.querySelector('.att-overlay-fill, .att-chip-fill');
  if (fillEl) fillEl.style.width = pct + '%';
}
function disposeAttachment(att) {
  att.aborted = true;
  if (att.xhr) { try { att.xhr.abort(); } catch {} att.xhr = null; }
  if (att.previewUrl && att.previewUrl.startsWith('blob:')) {
    try { URL.revokeObjectURL(att.previewUrl); } catch {}
  }
}
function restoreComposer() {
  const nextKey = keyFor();
  if (visibleDraftKey !== nextKey) {
    if (visibleDraftKey && pendingAttachments.length) draftAttachments.set(visibleDraftKey, pendingAttachments);
    pendingAttachments = nextKey ? draftAttachments.get(nextKey) ?? [] : [];
    if (nextKey) draftAttachments.delete(nextKey);
    visibleDraftKey = nextKey;
    hideComposerPopup();
    closeDockFilePreview();
    dockSearchOverride = null;
    $('dock-files-filter').value = '';
    renderPendingAttachments();
  }
  $('draft').value = draftAt(nextKey).text ?? '';
}
function clearPendingAttachments() {
  for (const att of pendingAttachments) disposeAttachment(att);
  pendingAttachments = [];
  renderPendingAttachments();
}
function removePendingAttachment(localId) {
  const idx = pendingAttachments.findIndex(a => a.localId === localId);
  if (idx < 0) return;
  disposeAttachment(pendingAttachments[idx]);
  pendingAttachments.splice(idx, 1);
  renderPendingAttachments();
  controls();
}
const deferredMediaCache = new Map();
const deferredMediaInflight = new Map();
const MAX_DEFERRED_MEDIA_CACHE = 64;

function cacheDeferredMedia(key, entry) {
  if (deferredMediaCache.has(key)) deferredMediaCache.delete(key);
  deferredMediaCache.set(key, entry);
  while (deferredMediaCache.size > MAX_DEFERRED_MEDIA_CACHE) {
    const oldestKey = deferredMediaCache.keys().next().value;
    const oldest = deferredMediaCache.get(oldestKey);
    deferredMediaCache.delete(oldestKey);
    if (oldest?.url?.startsWith('blob:')) {
      try { URL.revokeObjectURL(oldest.url); } catch {}
    }
  }
}

function base64ToBlobUrl(dataBase64, mime = 'application/octet-stream') {
  const bin = atob(dataBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

async function resolveDeferredMedia({ kind, sessionId, attId = '', wsImgPath = '' }) {
  if (!sessionId) throw Error('NO_SESSION');
  const key = kind === 'attachment' ? `att:${sessionId}:${attId}` : `ws:${sessionId}:${wsImgPath}`;
  if (deferredMediaCache.has(key)) return deferredMediaCache.get(key);
  if (deferredMediaInflight.has(key)) return deferredMediaInflight.get(key);
  const p = (async () => {
    const res = kind === 'attachment'
      ? await action('fetchAttachment', { sessionId, attachmentId: attId })
      : await action('fetchWorkspaceImage', { sessionId, path: wsImgPath });
    const mime = res.mime || 'image/png';
    const url = base64ToBlobUrl(res.dataBase64, mime);
    const entry = { url, mime, name: res.name || 'image.png', size: res.size || 0, dataBase64: res.dataBase64 };
    cacheDeferredMedia(key, entry);
    return entry;
  })().finally(() => deferredMediaInflight.delete(key));
  deferredMediaInflight.set(key, p);
  return p;
}

function hydrateDeferredMedia(root) {
  if (!root || !native) return;
  const imgs = root.querySelectorAll('img[data-deferred-media]');
  for (const img of imgs) {
    if (img.dataset.mediaLoading === '1' || img.getAttribute('src')) continue;
    const kind = img.dataset.deferredMedia;
    const sid = img.dataset.sessionId;
    const attId = img.dataset.attId || '';
    const wsImgPath = img.dataset.wsImgPath || '';
    if (!sid || (kind === 'attachment' && !attId) || (kind === 'workspace' && !wsImgPath)) continue;
    const cacheKey = kind === 'attachment' ? `att:${sid}:${attId}` : `ws:${sid}:${wsImgPath}`;
    const cached = deferredMediaCache.get(cacheKey);
    if (cached?.url) {
      img.src = cached.url;
      const btn = img.closest('button');
      if (btn) {
        btn.dataset.previewUrl = cached.url;
        if (cached.mime) btn.dataset.previewMime = cached.mime;
        if (cached.size && !Number(btn.dataset.previewSize || 0)) btn.dataset.previewSize = String(cached.size);
      }
      continue;
    }
    img.dataset.mediaLoading = '1';
    const btn = img.closest('button');
    btn?.classList?.add('is-loading');
    void resolveDeferredMedia({ kind, sessionId: sid, attId, wsImgPath }).then(entry => {
      img.src = entry.url;
      img.dataset.mediaLoading = '0';
      btn?.classList?.remove('is-loading');
      if (btn) {
        btn.dataset.previewUrl = entry.url;
        if (entry.mime) btn.dataset.previewMime = entry.mime;
        if (entry.size && !Number(btn.dataset.previewSize || 0)) btn.dataset.previewSize = String(entry.size);
      }
      if (timelineScroller.isFollowing()) scrollTimelineToBottom();
    }).catch(() => {
      img.dataset.mediaLoading = '0';
      btn?.classList?.remove('is-loading');
      const card = img.closest('.md-img-card, .media-gallery-btn, .msg-att-img-btn');
      card?.classList?.add('img-failed');
    });
  }
}

async function openExternalUrl(rawUrl) {
  if (!rawUrl) return false;
  if (native) {
    try {
      await action('openExternal', { url: rawUrl });
      return true;
    } catch {
      if (await writeClipboard(rawUrl)) showRemoteToast('无法调用默认浏览器，已复制链接地址');
      return false;
    }
  }
  if (/^mailto:/i.test(rawUrl)) {
    location.href = rawUrl;
    return true;
  }
  window.open(rawUrl, '_blank', 'noopener,noreferrer');
  return true;
}

const previewState: { items: any[]; index: number; zoom: number } = { items: [], index: 0, zoom: 0 };

function applyPreviewZoom() {
  const img = $('image-preview-img');
  const stage = $('image-preview-stage');
  const pctBtn = $('img-zoom-reset');
  if (previewState.zoom <= 0) {
    img.style.width = '';
    img.style.height = '';
    img.style.maxWidth = '100%';
    img.style.maxHeight = 'calc(90dvh - 118px)';
    stage?.classList?.remove('zoomed');
    pctBtn.textContent = '适应';
    return;
  }
  const nw = img.naturalWidth || 512;
  img.style.maxWidth = 'none';
  img.style.maxHeight = 'none';
  img.style.width = Math.round(nw * previewState.zoom) + 'px';
  img.style.height = 'auto';
  stage?.classList?.add('zoomed');
  pctBtn.textContent = Math.round(previewState.zoom * 100) + '%';
}

function renderCurrentPreviewItem() {
  const item = previewState.items[previewState.index];
  if (!item?.url) return;
  const img = $('image-preview-img');
  previewState.zoom = 0;
  $('image-preview-title').textContent = item.name || '图片预览';
  $('image-preview-info').textContent = item.size ? fmtSize(item.size) : '';
  const multi = previewState.items.length > 1;
  $('image-preview-counter').hidden = !multi;
  if (multi) $('image-preview-counter').textContent = `${previewState.index + 1} / ${previewState.items.length}`;
  $('img-prev-btn').hidden = !multi;
  $('img-next-btn').hidden = !multi;
  $('img-prev-btn').disabled = previewState.index <= 0;
  $('img-next-btn').disabled = previewState.index >= previewState.items.length - 1;
  img.onload = () => {
    const dims = img.naturalWidth && img.naturalHeight ? `${img.naturalWidth} × ${img.naturalHeight}` : '';
    $('image-preview-info').textContent = [dims, item.size ? fmtSize(item.size) : ''].filter(Boolean).join(' · ');
    applyPreviewZoom();
  };
  img.src = item.url;
  img.alt = item.name || '图片预览';
  applyPreviewZoom();
}

function openImagePreview({ url, name, size = 0, mime = '', items = null, index = 0 }: any) {
  const list = Array.isArray(items) && items.length ? items.filter(x => x?.url) : (url ? [{ url, name, size, mime }] : []);
  if (!list.length) return;
  previewState.items = list;
  previewState.index = Math.max(0, Math.min(index, list.length - 1));
  renderCurrentPreviewItem();
  showDialog('image-preview-dialog');
}

async function fetchPreviewBlobAndBase64(item) {
  if (!item?.url) throw Error('NO_IMAGE');
  if (item.url.startsWith('data:')) {
    const comma = item.url.indexOf(',');
    const header = item.url.slice(5, comma);
    const mime = header.split(';')[0] || item.mime || 'image/png';
    const isB64 = header.includes(';base64');
    const dataBase64 = isB64 ? item.url.slice(comma + 1) : btoa(unescape(encodeURIComponent(decodeURIComponent(item.url.slice(comma + 1)))));
    const res = await fetch(item.url);
    const blob = await res.blob();
    return { blob, mime, dataBase64 };
  }
  const res = await fetch(item.url);
  if (!res.ok) throw Error('FETCH_FAILED');
  const blob = await res.blob();
  const mime = item.mime || blob.type || 'image/png';
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < buf.length; i += chunk) bin += String.fromCharCode(...buf.subarray(i, i + chunk));
  return { blob, mime, dataBase64: btoa(bin) };
}

async function copyCurrentPreviewImage() {
  const item = previewState.items[previewState.index];
  const img = $('image-preview-img');
  if (!item || !img.complete || !img.naturalWidth) return;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx2d = canvas.getContext('2d')!;
    ctx2d.drawImage(img, 0, 0);
    const pngBlob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(Error('BLOB_FAILED'))), 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    flashCopied($('img-copy-btn'));
    showRemoteToast('已复制图片到剪贴板');
  } catch {
    showRemoteToast('当前环境不支持直接复制图片，请点击保存图片');
  }
}

async function saveCurrentPreviewImage() {
  const item = previewState.items[previewState.index];
  if (!item?.url) return;
  try {
    const { blob, mime, dataBase64 } = await fetchPreviewBlobAndBase64(item);
    const extMap = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/x-icon': 'ico', 'image/avif': 'avif' };
    const ext = extMap[mime] || 'png';
    const base = (item.name || 'image').replace(/[\\/:*?"<>|]/g, '_');
    const filename = /\.[a-z0-9]{2,5}$/i.test(base) ? base : `${base}.${ext}`;
    if (native) {
      const saved = await action('saveImageFile', { name: filename, mime, dataBase64 });
      if (saved?.saved) showRemoteToast(`图片已保存：${filename}`);
    } else {
      const dlUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = filename;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(dlUrl), 3000);
    }
  } catch {
    showRemoteToast('保存图片失败');
  }
}

function updateScrollBottomBtn({ hasNew = false } = {}) {
  const btn = $('scroll-bottom-btn');
  const view = $('timeline');
  if (!btn || !view) return;
  if (view.hidden || !selected) {
    btn.hidden = true;
    btn.classList.remove('has-new');
    return;
  }
  const gap = view.scrollHeight - view.clientHeight - view.scrollTop;
  const show = !timelineScroller.isFollowing() && gap > 160;
  btn.hidden = !show;
  if (!show) {
    btn.classList.remove('has-new');
    $('scroll-bottom-label').textContent = '回到底部';
  } else if (hasNew) {
    btn.classList.add('has-new');
    $('scroll-bottom-label').textContent = '有新内容';
  }
}
function select(id, { forceReload = false, resetPending = false } = {}) {
  const prevWsId = selected ? sessionById(selected)?.workspaceId ?? null : null;
  const nextWsId = id ? sessionById(id)?.workspaceId ?? null : null;
  const changed = id !== selected;
  if (changed || forceReload || (resetPending && id === null)) {
    resetHistory();
    if ((changed || resetPending) && id === null) resetPendingSelection();
    if (changed) {
      closeCtxPopover(true);
      closeThreadSearch();
      closeDockFilePreview();
      if (prevWsId !== nextWsId) {
        dockSearchOverride = null;
        if ($('dock-files-filter')) $('dock-files-filter').value = '';
      }
    }
  }
  selected = id;
  const s = thread();
  if (s && id) {
    if (tab === 'chat' && state?.user?.id != null) {
      sidebarStatus.markRead(state.user.id, id, s.lastSeq);
    }
    groups.set(s.workspaceId, true);
    const index = state.sessions.filter(t => t.workspaceId === s.workspaceId).findIndex(t => t.id === id);
    if (index >= 4) unfolded.add(s.workspaceId);
    if ((changed || forceReload) && state?.user?.id) {
      const cached = sessionCache.getSync(state.user.id, s.id);
      if (cached && cached.workspaceId === s.workspaceId && cached.events?.length && cached.historyEpoch === s.historyEpoch && cached.throughSeq <= (s.lastSeq ?? 0)) {
        rows = cached.events;
        epoch = cached.historyEpoch;
        firstSeq = cached.firstSeq;
        seq = cached.throughSeq;
        hasOlder = Boolean(cached.hasOlder ?? (firstSeq > 1));
        historySource = 'cache';
        historyStatus = 'syncing';
        historySyncSlow = false;
        historyDirty = !drawHistory(effectiveRows(s.id, rows), true);
      } else if ((s.lastSeq ?? 0) > 0) {
        historyStatus = 'loading';
      } else if (getOptimisticMessages(s.id).length) {
        historyDirty = !drawHistory(effectiveRows(s.id, rows), true, { force: true });
      }
      updateHistoryUI();
    }
  }
  restoreComposer();
  renderQueuedMessages();
}

function drawer(open) {
  const isOpen = Boolean(open && narrow.matches);
  if (!isOpen && inlineRename?.source === 'sidebar') finishInlineRename({ commit: true });
  $('app').classList.toggle('drawer', isOpen);
  $('rail-scrim').hidden = !isOpen;
  (document.querySelector('.workspace') as any).inert = isOpen;
  if (isOpen) $('hide-rail').focus();
  scheduleBrowserDockSync(true);
}
function openThread(id) {
  if (busy) return;
  activeDialog()?.close();
  drawer(false);
  tab = 'chat';
  const sameSession = id === selected;
  const needReload = sameSession && Boolean(id) && (historyProblem || historyStatus === 'error' || !rows.length);
  select(id, { forceReload: needReload });
  notify();
  render();
  if (!narrow.matches && (id || native)) $('draft').focus({ preventScroll: true });
  if (id) void syncHistory({ forceCheck: true, manualRetry: needReload });
  void refresh(false);
}
function startNewChatInProject(targetProjectId) {
  if (busy) return;
  const p = projectById(targetProjectId);
  if (!p || !(canUseProject(p) || isRemoteAuthorized(p))) return;
  activeDialog()?.close();
  drawer(false);
  tab = 'chat';
  projectId = p.id;
  groups.set(p.id, true);
  if (selected !== null) {
    resetHistory();
    resetPendingSelection();
    selected = null;
    closeThreadSearch();
  }
  restoreComposer();
  notify();
  render();
  if (!narrow.matches) $('draft').focus({ preventScroll: true });
  void refresh(true);
}
function showDialog(id) {
  activeDialog()?.close();
  drawer(false);
  const dialog = $(id);
  const error = dialog.querySelector('.dialog-error');
  if (error) error.textContent = '';
  dialog.showModal();
  scheduleBrowserDockSync(true);
}
function loginView(localName?: any, restore: any = false, detail?: any, serverUrl?: any) {
  if (state || !$('app').hidden) {
    finishInlineRename({ commit: false });
    pendingRenameTitles.clear();
    lastThreadClick = { id: null, ts: 0, x: 0, y: 0 };
    activeDialog()?.close();
    drawer(false);
    browserDockOpen = false;
    browserDockState = null;
    browserDockLastSyncKey = '';
    resetHistory();
    sessionCache.clearMemory();
    sidebarStatus.resetMemory();
    prunedSessionsKey = null;
    selected = projectId = consent = null;
    clearPendingAttachments();
    resetPendingSelection();
    for (const bucket of [optimisticMessagesBySession, optimisticQueuedBySession]) {
      for (const items of bucket.values()) {
        for (const item of items) item.uploadAtts?.forEach(disposeAttachment);
      }
    }
    optimisticMessagesBySession.clear();
    optimisticQueuedBySession.clear();
    sessionSendChain.clear();
    accountEpoch++;
    creatingDrafts.clear();
    visibleDraftKey = null;
    for (const items of draftAttachments.values()) items.forEach(disposeAttachment);
    draftAttachments.clear();
    sentInputHistory.clear();
    pluginsStatus = null;
    pluginsScopeDrafts.clear();
    pluginsEditingId = null;
    if (pluginsOAuthPollTimer) clearTimeout(pluginsOAuthPollTimer);
    $('plugins-edit-form').reset();
    $('plugins-import-json').value = '';
    questionDrafts.clear();
    questionMeta.clear();
    userMemoryToken++;
    projectMemoryToken++;
    dockMemoryToken++;
    dockMemoryLoadedKey = '';
    dockMemoryScope = 'workspace';
    $('dock-mem-form').reset();
    $('dock-mem-feedback').textContent = '';
    for (const prefix of ['project', 'user']) {
      resetMemoryEditor(prefix);
      $(prefix + '-memory-list').replaceChildren();
    }
    $('dock-mem-list').replaceChildren();
    workspaceTreeCache.clear();
    workspaceGitCache.clear();
    dockSearchOverride = null;
    dockGitPollWs = '';
    closeThreadSearch();
    closeDockFilePreview();
    hideComposerPopup();
    deferredMediaCache.clear();
    deferredMediaInflight.clear();
    sidebarKey = searchKey = fleetKey = deviceKey = null;
    queueDeadlines.clear();
    clearWebStateCache();
    lastAdminUsersSyncAt = 0; lastAdminDevicesSyncAt = 0; lastUsageSyncAt = 0;
    groups.clear(); unfolded.clear(); fleet = []; adminUsers = []; adminUsage = null; usageLoading = false; usersKey = null; fleetKey = null; usageKey = null;
    quotaData = null; quotaLoading = false; quotaError = ''; quotaAutoLoaded = false;
    for (const id of ['sessions', 'devices', 'fleet', 'usage-summary-cards', 'usage-table', 'search-results', 'signed-user', 'account', 'notice', 'session-title', 'project', 'mode', 'consent-copy']) $(id).replaceChildren();
    $('usage-footnote').textContent = '';
    $('devices-session-note').textContent = '';
    $('devices-session-note').hidden = true;
    $('app-version').textContent = '';
    $('app-version').hidden = true;
    $('draft').value = '';
    $('password-form').reset();
    $('account-feedback').textContent = '';
    tab = 'chat';
  }
  state = null; online = false; syncFailures = 0;
  if (!restore) connectState.clear();
  restoring = restore;
  $('restoring').hidden = !restoring; $('login').hidden = restoring;
  renderBrowserDockUI();
  $('restore-title').textContent = restore === 'connecting' ? '正在建立连接' : '正在恢复登录';
  $('restore-status').textContent = detail ? detail + '稍后会自动重试。' :
    restore === 'connecting' ? '账号已验证，正在配置并连接加密隧道…' :
    restore === 'waiting' ? '暂时无法恢复登录，稍后会自动重试。' : '正在检查本机登录状态…';
  $('forget-login').hidden = restore !== 'waiting' && !(restore === 'connecting' && detail);
  renderConnectProgress();
  const serverField = $('server-url-field');
  const serverInput = $('server-url');
  if (serverField && serverInput) {
    serverField.hidden = !native;
    serverInput.required = Boolean(native);
    if (native) {
      let remembered = typeof serverUrl === 'string' && serverUrl.trim() ? serverUrl.trim() : '';
      if (!remembered) {
        try { remembered = localStorage.getItem('anywhere-server-url') || ''; } catch {}
      }
      if (remembered && !serverInput.value.trim()) serverInput.value = remembered;
    }
  }
  $('app').hidden = true; $('signin').hidden = false;
  if ($('status-bar')) $('status-bar').hidden = true;
  closeAttentionPopover();
  $('entry').textContent = localName ? '连接设备 · ' + localName : native ? '填写自建服务器地址并登录，继续本机项目的对话。' : '使用你的 Telra 账号继续。';
  updatePwaInstallUI();
  renderUpdateUI();
}

function isSessionOptimisticSending(sessionId) {
  return getOptimisticMessages(sessionId).some(m => m.status === 'sending');
}
function sessionSidebarIndicator(s) {
  return sidebarStatus.getIndicator(s, {
    compactingSessionId,
    optimisticSending: isSessionOptimisticSending(s.id),
  });
}
function maxRailWidthForViewport(viewportWidth = window.innerWidth) {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return RAIL_MAX_WIDTH;
  return Math.max(RAIL_MIN_WIDTH, Math.min(RAIL_MAX_WIDTH, Math.round(viewportWidth * 0.45), Math.round(viewportWidth - 360)));
}
function clampRailWidth(width, viewportWidth = window.innerWidth) {
  const numeric = Number(width);
  if (!Number.isFinite(numeric)) return RAIL_DEFAULT_WIDTH;
  const maxW = maxRailWidthForViewport(viewportWidth);
  return Math.min(maxW, Math.max(RAIL_MIN_WIDTH, Math.round(numeric)));
}
function applyRailWidth(width, { persist = false } = {}) {
  const maxW = maxRailWidthForViewport();
  const clamped = clampRailWidth(width);
  document.documentElement.style.setProperty('--rail-width', `${clamped}px`);
  const resizer = $('rail-resizer');
  if (resizer) {
    resizer.setAttribute('aria-valuemax', String(maxW));
    resizer.setAttribute('aria-valuenow', String(clamped));
  }
  if (persist) {
    preferredRailWidth = clamped;
    try { localStorage.setItem(RAIL_WIDTH_KEY, String(clamped)); } catch {}
  }
  return clamped;
}
function loadSavedRailWidth() {
  try {
    const saved = Number(localStorage.getItem(RAIL_WIDTH_KEY));
    if (Number.isFinite(saved) && saved >= RAIL_MIN_WIDTH && saved <= RAIL_MAX_WIDTH) {
      preferredRailWidth = Math.round(saved);
    }
  } catch {}
  applyRailWidth(preferredRailWidth);
}
function syncRailWidthToViewport() {
  applyRailWidth(preferredRailWidth);
}
function initRailResizer() {
  loadSavedRailWidth();
  const resizer = $('rail-resizer');
  if (!resizer) return;
  resizer.addEventListener('pointerdown', e => {
    if (e.button !== 0 || narrow.matches || $('app').classList.contains('folded')) return;
    e.preventDefault();
    const rail = $('rail');
    if (!rail) return;
    const startX = e.clientX;
    const startWidth = Math.round(rail.getBoundingClientRect().width) || preferredRailWidth;
    let latestWidth = startWidth;
    let moved = false;
    railResizing = true;
    resizer.classList.add('dragging');
    document.body.classList.add('resizing-rail');
    try { resizer.setPointerCapture(e.pointerId); } catch {}
    scheduleBrowserDockSync(true);
    const onMove = ev => {
      const dx = ev.clientX - startX;
      if (Math.abs(dx) >= 2) moved = true;
      latestWidth = applyRailWidth(startWidth + dx);
    };
    const onEnd = () => {
      resizer.removeEventListener('pointermove', onMove);
      resizer.removeEventListener('pointerup', onEnd);
      resizer.removeEventListener('pointercancel', onEnd);
      resizer.classList.remove('dragging');
      document.body.classList.remove('resizing-rail');
      railResizing = false;
      if (moved) applyRailWidth(latestWidth, { persist: true });
      fitAllModelSelects();
      scheduleBrowserDockSync(true);
    };
    resizer.addEventListener('pointermove', onMove);
    resizer.addEventListener('pointerup', onEnd);
    resizer.addEventListener('pointercancel', onEnd);
  });
  resizer.addEventListener('dblclick', e => {
    if (narrow.matches || $('app').classList.contains('folded')) return;
    e.preventDefault();
    applyRailWidth(RAIL_DEFAULT_WIDTH, { persist: true });
    fitAllModelSelects();
    scheduleBrowserDockSync(true);
  });
  resizer.addEventListener('keydown', e => {
    if (narrow.matches || $('app').classList.contains('folded')) return;
    const step = e.shiftKey ? 48 : 16;
    let next: any = null;
    if (e.key === 'ArrowLeft') next = preferredRailWidth - step;
    else if (e.key === 'ArrowRight') next = preferredRailWidth + step;
    else if (e.key === 'Home') next = RAIL_MIN_WIDTH;
    else if (e.key === 'End') next = maxRailWidthForViewport();
    else if (e.key === 'Enter' || e.key === '0') next = RAIL_DEFAULT_WIDTH;
    if (next === null) return;
    e.preventDefault();
    applyRailWidth(next, { persist: true });
    fitAllModelSelects();
    scheduleBrowserDockSync(true);
  });
}

function applyPendingRenameTitles(sessions) {
  if (!pendingRenameTitles.size || !Array.isArray(sessions)) return;
  for (const s of sessions) {
    const pending = pendingRenameTitles.get(s.id);
    if (pending) s.title = pending.title;
  }
}
function canInlineRenameSession(sessionId) {
  return Boolean(state && online && !busy && sessionById(sessionId));
}
function isDoubleClickOnThread(sessionId, e, now = Date.now()) {
  if (!e || e.detail < 1) return false;
  if (e.detail >= 2) return true;
  if (lastThreadClick.id !== sessionId) return false;
  if ((now - lastThreadClick.ts) > DBLCLICK_WINDOW_MS) return false;
  return Math.hypot((e.clientX ?? 0) - lastThreadClick.x, (e.clientY ?? 0) - lastThreadClick.y) <= DBLCLICK_MAX_DISTANCE;
}
function openRenameDialog(s) {
  if (!s || busy || !online) return;
  $('rename-input').value = s.title;
  showDialog('rename-dialog');
  $('rename-input').focus();
  $('rename-input').select();
}
function appendThreadStatusIndicator(container, s) {
  const indicator = sessionSidebarIndicator(s);
  if (indicator === 'queued' && s.activeTurn) {
    const sec = queuedSecondsLeft(s.activeTurn);
    const badge = element('span', sec > 0 ? `排队 ${sec}s` : '即将开始', 'thread-queue-badge');
    badge.dataset.queueTurn = s.activeTurn.id;
    container.append(badge);
  } else if (indicator === 'loading') {
    const spinner = element('i', undefined, 'thread-status-loading');
    spinner.setAttribute('aria-label', '进行中');
    spinner.title = '进行中';
    container.append(spinner);
  } else if (indicator === 'done') {
    const dot = element('i', undefined, 'thread-status-done');
    dot.setAttribute('aria-label', '已完成');
    dot.title = '已完成';
    container.append(dot);
  }
}
function createThreadRow(s) {
  const b = element('button', undefined, 'thread-row');
  b.type = 'button';
  b.dataset.session = s.id;
  const pinnedSet = typeof pinnedSessions !== 'undefined' ? pinnedSessions : null;
  const isPinned = Boolean(pinnedSet?.has(s.id));
  const pinBtn = element('span', undefined, 'thread-pin-btn' + (isPinned ? ' pinned' : ''));
  pinBtn.setAttribute('role', 'button');
  pinBtn.tabIndex = -1;
  pinBtn.title = isPinned ? '取消置顶' : '置顶会话';
  pinBtn.setAttribute('aria-label', pinBtn.title);
  pinBtn.append(icon('pin'));
  pinBtn.onclick = e => { e.stopPropagation(); e.preventDefault(); if (typeof togglePinSession === 'function') togglePinSession(s.id); };
  pinBtn.ondblclick = e => { e.stopPropagation(); e.preventDefault(); };
  b.title = online ? `${s.title}（双击重命名）` : s.title;
  b.append(element('span', s.title), pinBtn);
  if (s.options?.autonomous) {
    const autoDot = element('i', undefined, 'thread-auto-dot');
    autoDot.title = '无人值守模式已开启';
    autoDot.setAttribute('aria-label', '无人值守');
    b.append(autoDot);
  }
  const agentTag = s.options?.agent === 'claude' ? 'Claude' : s.options?.agent === 'antigravity' ? 'Agy' : s.options?.agent === 'codex' ? 'Codex' : '';
  if (agentTag) {
    b.append(element('span', agentTag, 'thread-engine-pill'));
  }
  appendThreadStatusIndicator(b, s);
  if (selected === s.id && tab === 'chat') b.setAttribute('aria-current', 'page');
  b.onclick = e => {
    const now = Date.now();
    if (!narrow.matches && canInlineRenameSession(s.id) && isDoubleClickOnThread(s.id, e, now)) {
      e.preventDefault();
      e.stopPropagation();
      lastThreadClick = { id: null, ts: 0, x: 0, y: 0 };
      startInlineRename(s.id, 'sidebar');
      return;
    }
    if (e.detail >= 1) lastThreadClick = { id: s.id, ts: now, x: e.clientX ?? 0, y: e.clientY ?? 0 };
    else lastThreadClick = { id: null, ts: 0, x: 0, y: 0 };
    openThread(s.id);
  };
  b.ondblclick = e => {
    if (narrow.matches || !canInlineRenameSession(s.id)) return;
    if (inlineRename?.sessionId === s.id && inlineRename.source === 'sidebar') return;
    e.preventDefault();
    e.stopPropagation();
    lastThreadClick = { id: null, ts: 0, x: 0, y: 0 };
    startInlineRename(s.id, 'sidebar');
  };
  b.onkeydown = e => {
    if (e.key === 'F2' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && canInlineRenameSession(s.id)) {
      e.preventDefault();
      e.stopPropagation();
      startInlineRename(s.id, 'sidebar');
    }
  };
  return b;
}
async function commitSessionRename(sessionId, rawTitle, { deferSidebar = false } = {}) {
  const s = sessionById(sessionId);
  const nextTitle = String(rawTitle ?? '').trim().slice(0, RENAME_MAX_LENGTH);
  if (!s || !nextTitle || nextTitle === s.title) return false;
  if (!online || busy) return false;
  const prevTitle = s.title;
  const seq = ++renameRequestSeq;
  s.title = nextTitle;
  pendingRenameTitles.set(sessionId, { title: nextTitle, seq });
  searchKey = '';
  sidebarKey = '';
  if (selected === sessionId && tab === 'chat' && inlineRename?.source !== 'topbar') {
    $('session-title').textContent = nextTitle;
    $('session-title').title = `${nextTitle}（双击重命名）`;
  }
  if (!deferSidebar) {
    sidebar();
    if ($('search-dialog')?.open) searchResults();
  }
  try {
    const updated = await action('renameSession', { sessionId, title: nextTitle });
    const current = sessionById(sessionId);
    if (pendingRenameTitles.get(sessionId)?.seq === seq) {
      pendingRenameTitles.delete(sessionId);
      if (current && typeof updated?.title === 'string' && updated.title.trim()) {
        current.title = updated.title.trim();
      }
    }
    searchKey = '';
    sidebarKey = '';
    if (state) render();
    void refresh(false);
    return true;
  } catch (error: any) {
    if (pendingRenameTitles.get(sessionId)?.seq === seq) {
      pendingRenameTitles.delete(sessionId);
      const current = sessionById(sessionId);
      if (current && current.title === nextTitle) current.title = prevTitle;
    }
    searchKey = '';
    sidebarKey = '';
    if (state) render();
    notify(message(error));
    return false;
  }
}
function finishInlineRename({ commit = false, restoreFocus = false, deferSidebar = false } = {}) {
  const active = inlineRename;
  if (!active) return;
  inlineRename = null;
  const trimmed = active.input.value.trim().slice(0, RENAME_MAX_LENGTH);
  const willCommit = Boolean(commit && trimmed && trimmed !== active.originalTitle && canInlineRenameSession(active.sessionId));
  if (active.source === 'sidebar') {
    const s = sessionById(active.sessionId);
    if (active.hostEl?.isConnected) {
      if (s) {
        const replacement = createThreadRow(willCommit ? { ...s, title: trimmed } : s);
        active.hostEl.replaceWith(replacement);
        if (restoreFocus) replacement.focus({ preventScroll: true });
      } else {
        active.hostEl.remove();
      }
    }
    sidebarKey = '';
  } else if (active.source === 'topbar') {
    active.input.remove();
    const titleEl = $('session-title');
    const s = sessionById(active.sessionId);
    const displayTitle = willCommit ? trimmed : (s?.title || active.originalTitle);
    titleEl.hidden = false;
    if (tab === 'chat' && selected === active.sessionId) {
      titleEl.textContent = displayTitle;
      titleEl.title = online && !busy ? `${displayTitle}（双击重命名）` : displayTitle;
    }
    if (restoreFocus) $('rename-session')?.focus({ preventScroll: true });
  }
  if (willCommit) {
    void commitSessionRename(active.sessionId, trimmed, { deferSidebar });
  }
  if (deferSidebar) {
    setTimeout(() => { if (!inlineRename && state) sidebar(); }, 0);
  } else if (!willCommit && state) {
    sidebar();
  }
}
function startInlineRename(sessionId, source = 'sidebar') {
  if (!canInlineRenameSession(sessionId)) return false;
  if (inlineRename?.sessionId === sessionId && inlineRename.source === source) {
    inlineRename.input.focus({ preventScroll: true });
    return true;
  }
  if (inlineRename) finishInlineRename({ commit: true });
  const s = sessionById(sessionId);
  if (!s) return false;
  const input = element('input', undefined, 'inline-rename-input');
  input.type = 'text';
  input.maxLength = RENAME_MAX_LENGTH;
  input.value = s.title;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-label', '重命名会话');
  let hostEl: any = null;
  if (source === 'sidebar') {
    const row = $('sessions')?.querySelector('button.thread-row[data-session="' + CSS.escape(sessionId) + '"]');
    if (!row) return false;
    hostEl = element('div', undefined, 'thread-row editing');
    hostEl.dataset.session = sessionId;
    if (selected === sessionId && tab === 'chat') hostEl.setAttribute('aria-current', 'page');
    hostEl.append(input);
    appendThreadStatusIndicator(hostEl, s);
    row.replaceWith(hostEl);
  } else if (source === 'topbar') {
    const titleEl = $('session-title');
    if (!titleEl || tab !== 'chat' || selected !== sessionId) return false;
    input.classList.add('topbar-rename-input');
    titleEl.hidden = true;
    titleEl.after(input);
  } else {
    return false;
  }
  inlineRename = { sessionId, source, originalTitle: s.title, input, hostEl };
  let composing = false;
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; });
  input.addEventListener('keydown', e => {
    if (composing || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      finishInlineRename({ commit: true, restoreFocus: source === 'sidebar' });
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      finishInlineRename({ commit: false, restoreFocus: true });
    }
  });
  input.addEventListener('blur', () => {
    if (inlineRename?.input === input) {
      finishInlineRename({ commit: true, restoreFocus: false, deferSidebar: true });
    }
  });
  input.focus({ preventScroll: true });
  input.select();
  return true;
}

function sidebar() {
  if (inlineRename?.source === 'sidebar') {
    if (!state || !online || !sessionById(inlineRename.sessionId)) {
      finishInlineRename({ commit: false });
    } else {
      return;
    }
  }
  const activeFilter: RailFilterMode = typeof railFilter !== 'undefined' ? railFilter : 'all';
  const pinnedSet = typeof pinnedSessions !== 'undefined' ? pinnedSessions : null;
  const isRun = (s: any) => {
    const ind = sessionSidebarIndicator(s);
    return Boolean(s.activeTurn) || ind === 'loading' || ind === 'queued';
  };
  const isAttn = (s: any) => Boolean(s.pendingQuestion) || sessionSidebarIndicator(s) === 'done';
  const runningCnt = state.sessions.filter(isRun).length;
  const attentionCnt = state.sessions.filter(isAttn).length;
  const pinnedCnt = state.sessions.filter(s => Boolean(pinnedSet?.has(s.id))).length;
  const syncFilterCount = (id: string, n: number) => {
    const el = $(id);
    if (!el) return;
    el.textContent = String(n);
    el.hidden = n <= 0;
  };
  syncFilterCount('filter-count-running', runningCnt);
  syncFilterCount('filter-count-attention', attentionCnt);
  syncFilterCount('filter-count-pinned', pinnedCnt);

  const fingerprint = JSON.stringify([selected, projectId, tab, busy, online, activeFilter,
    state.sessions.map(s => {
      const ind = sessionSidebarIndicator(s);
      return [s.id, s.title, s.workspaceId, Boolean(pinnedSet?.has(s.id)), Boolean(s.pendingQuestion), ind === 'queued' && s.activeTurn ? 'queued:' + s.activeTurn.id : ind];
    }),
    state.projects.map(p => [p.id, p.label, p.deviceId, canUseProject(p) || isRemoteAuthorized(p)]),
    state.devices.map(d => [d.id, d.name, d.online]), [...groups], [...unfolded]]);
  if (fingerprint === sidebarKey) return;
  sidebarKey = fingerprint;
  const focus = (document.activeElement?.closest('#sessions button') as any)?.dataset;
  const parts = document.createDocumentFragment();
  const projects = [...state.projects].sort((a, b) => Number(isLocal(b)) - Number(isLocal(a)));
  const labels = projects.map(p => p.label);
  for (const p of projects) {
    const rawSessions = state.sessions.filter(s => s.workspaceId === p.id);
    const filtered = rawSessions.filter(s => {
      if (activeFilter === 'running') return isRun(s);
      if (activeFilter === 'attention') return isAttn(s);
      if (activeFilter === 'pinned') return Boolean(pinnedSet?.has(s.id));
      return true;
    });
    const sessions = [...filtered].sort((a, b) => Number(Boolean(pinnedSet?.has(b.id))) - Number(Boolean(pinnedSet?.has(a.id))));
    const canCreateHere = canUseProject(p) || isRemoteAuthorized(p);
    if (activeFilter !== 'all' && !sessions.length) continue;
    if (!sessions.length && !isLocal(p) && !canCreateHere) continue;
    const group = element('section', undefined, 'project-group');
    const head = element('div', undefined, 'group-head' + (!selected && tab === 'chat' && projectId === p.id ? ' target' : ''));
    const toggle = element('button', undefined, 'group-toggle');
    const open = activeFilter !== 'all' ? true : (groups.get(p.id) ?? (isLocal(p) || p.id === thread()?.workspaceId));
    toggle.dataset.group = p.id;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.title = p.label + ' · ' + deviceName(deviceById(p.deviceId));
    const chev = icon('down');
    chev.classList.add('group-chevron');
    toggle.append(chev, icon('folder'), element('span', p.label, 'group-title'));
    if (labels.filter(l => l === p.label).length > 1) toggle.append(element('span', deviceById(p.deviceId)?.name, 'group-host'));
    toggle.onclick = () => { groups.set(p.id, !open); if (typeof persistGroupsState === 'function') persistGroupsState(); sidebar(); };
    const addBtn = element('button', undefined, 'icon-button group-add');
    addBtn.type = 'button';
    addBtn.dataset.newProject = p.id;
    addBtn.disabled = !canCreateHere || busy;
    addBtn.title = canCreateHere
      ? `在「${p.label}」下新建会话`
      : isLocal(p)
        ? '本机项目目录暂不可用'
        : !deviceById(p.deviceId)?.online
          ? '设备已离线，暂无法新建会话'
          : '请先在该设备上授权此项目';
    addBtn.setAttribute('aria-label', `在 ${p.label} 下新建会话`);
    addBtn.append(icon('plus'));
    addBtn.onclick = e => { e.stopPropagation(); startNewChatInProject(p.id); };
    head.append(toggle, addBtn);
    group.append(head);
    if (open) {
      const list = element('div', undefined, 'thread-list');
      const visible = unfolded.has(p.id) ? sessions : sessions.slice(0, 4);
      for (const s of visible) {
        list.append(createThreadRow(s));
      }
      if (!sessions.length) list.append(element('p', '还没有会话', 'list-empty'));
      if (sessions.length > 4) {
        const more = element('button', unfolded.has(p.id) ? '收起' : '查看全部 ' + sessions.length + ' 个会话', 'group-more');
        more.dataset.more = p.id;
        more.onclick = () => { if (unfolded.has(p.id)) unfolded.delete(p.id); else unfolded.add(p.id); sidebar(); };
        list.append(more);
      }
      group.append(list);
    }
    parts.append(group);
  }
  if (!parts.childNodes.length) {
    const emptyMap: Record<RailFilterMode, string> = { all: '暂无项目会话', running: '当前没有运行中的会话', attention: '暂无待关注或未读会话', pinned: '暂无置顶会话（悬停会话点击图钉即可置顶）' };
    parts.append(element('p', emptyMap[activeFilter], 'list-empty'));
  }
  $('sessions').replaceChildren(parts);
  if (focus) for (const [key, attr] of [['group', 'group'], ['newProject', 'new-project'], ['session', 'session'], ['more', 'more']]) {
    if (focus[key]) $('sessions').querySelector('[data-' + attr + '="' + CSS.escape(focus[key]) + '"]')?.focus({ preventScroll: true });
  }
}

type PaletteScope = 'all' | 'sessions' | 'projects' | 'commands';
let paletteScope: PaletteScope = 'all';
let paletteSelectedIdx = 0;
let paletteItems: Array<{ id: string; group: string; iconName: string; title: string; subtitle: string; shortcut?: string; run: () => void }> = [];

function toggleRailFolded() {
  if (narrow.matches) {
    drawer(!$('app').classList.contains('drawer'));
    return;
  }
  const folded = $('app').classList.toggle('folded');
  if (!folded) $('hide-rail')?.focus({ preventScroll: true });
  scheduleBrowserDockSync();
}

function cycleSessionsByOffset(delta: number) {
  if (!state?.sessions?.length || tab !== 'chat') return;
  const list = state.sessions;
  const idx = list.findIndex(s => s.id === selected);
  const next = idx < 0 ? (delta > 0 ? 0 : list.length - 1) : (idx + delta + list.length) % list.length;
  if (list[next]) openThread(list[next].id);
}

function buildPaletteCommands() {
  const cmds: Array<{ id: string; title: string; subtitle: string; keywords: string; iconName: string; shortcut?: string; run: () => void }> = [];
  if (native || selectableProjects().length) {
    cmds.push({ id: 'cmd:new-chat', title: '新建对话', subtitle: '在当前项目下开启新会话', keywords: 'new chat create 对话 新建', iconName: 'new', shortcut: 'Mod+N', run: () => openThread(null) });
  }
  cmds.push(
    { id: 'cmd:toggle-rail', title: '展开 / 收起左侧栏', subtitle: '切换工作区侧栏显示状态', keywords: 'sidebar rail panel 侧栏 折叠', iconName: 'panel', shortcut: 'Mod+B', run: () => toggleRailFolded() },
    { id: 'cmd:toggle-dock', title: '展开 / 收起右侧工具面板', subtitle: '查看项目文件、内置浏览器、插件与记忆', keywords: 'dock right browser plugins memory files 右侧 面板', iconName: 'panel-right', shortcut: 'Mod+J', run: () => setBrowserDockOpen(!browserDockOpen) },
    { id: 'cmd:theme-toggle', title: currentResolvedTheme() === 'dark' ? '切换到浅色主题' : '切换到深色主题', subtitle: '在浅色与深色外观之间即时切换', keywords: 'theme dark light 主题 浅色 深色 夜间', iconName: currentResolvedTheme() === 'dark' ? 'sun' : 'moon', shortcut: 'Mod+Shift+D', run: () => applyThemePreference(currentResolvedTheme() === 'dark' ? 'light' : 'dark', true) },
    { id: 'cmd:theme-system', title: '主题跟随系统设置', subtitle: '自动同步操作系统的浅色/深色模式', keywords: 'theme system auto 跟随系统', iconName: 'sliders', run: () => { applyThemePreference('system', true); showRemoteToast('已切换为跟随系统主题'); } },
  );
  if (tab === 'chat' && thread()) {
    const cur = thread();
    const isAuto = Boolean(cur?.options?.autonomous);
    cmds.push(
      { id: 'cmd:toggle-auto', title: isAuto ? '关闭当前会话无人值守' : '开启当前会话无人值守', subtitle: '长任务自动续跑与上下文压缩', keywords: 'autonomous auto 无人值守 自动', iconName: 'spark', shortcut: 'Mod+Shift+A', run: () => $('autonomous-toggle')?.click() },
      { id: 'cmd:compact', title: '压缩当前会话上下文', subtitle: '摘要压缩历史上下文以释放窗口', keywords: 'compact compress 压缩 上下文', iconName: 'compress', run: () => { setBrowserDockOpen(true, 'memory'); $('dock-ctx-compact-btn')?.click(); } },
      { id: 'cmd:thread-search', title: '在当前对话中搜索', subtitle: '高亮并上下跳转匹配消息', keywords: 'find search thread 搜索 对话 查', iconName: 'search', shortcut: 'Mod+Shift+F', run: () => openThreadSearch() },
      { id: 'cmd:export-md', title: '导出当前会话为 Markdown', subtitle: '下载完整对话记录 (.md)', keywords: 'export markdown download 导出 下载', iconName: 'export', run: () => exportCurrentSessionMarkdown() },
      { id: 'cmd:rename', title: '重命名当前会话', subtitle: cur.title || '', keywords: 'rename title 重命名 标题', iconName: 'edit', run: () => { if (canInlineRenameSession(cur.id)) startInlineRename(cur.id, 'topbar'); } },
    );
  }
  cmds.push({ id: 'cmd:dock-files', title: '打开右侧：项目文件与 Git 变更', subtitle: '查看修改文件、彩色 Diff 与项目文件树', keywords: 'files git diff changes tree 文件 变更 代码', iconName: 'diff', run: () => setBrowserDockOpen(true, 'files') });
  if (canUseDockBrowserTab()) {
    cmds.push({ id: 'cmd:dock-browser', title: '打开右侧：内置浏览器', subtitle: '预览本地服务与页面调试', keywords: 'browser web 浏览器', iconName: 'globe', run: () => setBrowserDockOpen(true, 'browser') });
  }
  if (native) {
    cmds.push({ id: 'cmd:dock-plugins', title: '打开右侧：本地插件 (MCP)', subtitle: '查看与管理本机 MCP 工具服务', keywords: 'plugins mcp tools 插件', iconName: 'plug', run: () => setBrowserDockOpen(true, 'plugins') });
  }
  cmds.push(
    { id: 'cmd:dock-memory', title: '打开右侧：记忆与上下文', subtitle: '管理项目记忆、全局偏好与上下文用量', keywords: 'memory context 记忆 上下文', iconName: 'brain', run: () => setBrowserDockOpen(true, 'memory') },
    { id: 'cmd:appearance', title: '阅读外观与排版设置', subtitle: '调节字号、代码字号、行距与阅读宽度', keywords: 'appearance font size width typography 外观 字号 排版', iconName: 'type', run: () => openAppearanceDialog() },
    { id: 'cmd:attention', title: '打开活动收件箱', subtitle: '查看运行中、待确认与刚完成的会话', keywords: 'attention bell inbox activity 活动 通知 铃铛', iconName: 'bell', run: () => toggleAttentionPopover(true) },
    { id: 'cmd:sound-toggle', title: soundMuted ? '开启任务完成提示音' : '关闭任务完成提示音', subtitle: '任务完成或等待人工提问时播放柔和提示音', keywords: 'sound mute audio notify 提示音 静音 通知', iconName: soundMuted ? 'volume' : 'volume-off', run: () => toggleSoundMuted() },
    { id: 'cmd:devices', title: '我的设备', subtitle: '查看当前账号所有设备的在线状态', keywords: 'devices host 设备', iconName: 'devices', run: () => $('my-devices')?.click() },
    { id: 'cmd:project', title: '项目与权限设置', subtitle: '切换当前项目或调整读写执行授权', keywords: 'project workspace permission 项目 权限', iconName: 'lock', run: () => openProject(false) },
  );
  if (availableEngines().length) {
    cmds.push(
      { id: 'cmd:quota', title: '查看使用额度', subtitle: '查看 AI 引擎剩余额度与重置时间', keywords: 'quota usage 额度 用量', iconName: 'gauge', run: () => $('usage-quota')?.click() },
      { id: 'cmd:default-model', title: '配置新会话默认模型', subtitle: '设置默认引擎、模型与推理强度', keywords: 'model default engine 模型 默认', iconName: 'sliders', run: () => openDefaultModelDialog() },
    );
  }
  if (native) {
    cmds.push({ id: 'cmd:check-update', title: '检查客户端更新', subtitle: '检测并安装最新版本', keywords: 'update version 更新 版本', iconName: 'update', run: () => $('check-updates-menu')?.click() });
  }
  cmds.push({ id: 'cmd:shortcuts', title: '快捷键速查', subtitle: '查看全部键盘快捷键绑定', keywords: 'shortcuts keyboard help 快捷键 帮助', iconName: 'keyboard', shortcut: 'Mod+/', run: () => openShortcutsDialog() });
  return cmds;
}

function setPaletteScope(next: PaletteScope) {
  paletteScope = next;
  paletteSelectedIdx = 0;
  searchKey = null;
  for (const btn of document.querySelectorAll<HTMLButtonElement>('#palette-tabs [data-palette-scope]')) {
    const active = btn.dataset.paletteScope === next;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  searchResults();
}

function updatePaletteHighlight(scrollIntoView = true) {
  const rows: HTMLButtonElement[] = [...$('search-results').querySelectorAll('button.result-row')];
  if (!rows.length) { paletteSelectedIdx = 0; return; }
  paletteSelectedIdx = Math.max(0, Math.min(rows.length - 1, paletteSelectedIdx));
  rows.forEach((row, i) => {
    const active = i === paletteSelectedIdx;
    row.dataset.selected = active ? 'true' : 'false';
    row.setAttribute('aria-selected', String(active));
    if (active && scrollIntoView) row.scrollIntoView({ block: 'nearest' });
  });
}

function searchResults() {
  if (!state) return;
  const rawInput = $('search-input').value.trim();
  const commandPrefix = rawInput.startsWith('>');
  const query = (commandPrefix ? rawInput.slice(1).trim() : rawInput).toLocaleLowerCase();
  const effectiveScope: PaletteScope = commandPrefix ? 'commands' : paletteScope;
  const terms = query ? query.split(/\s+/).filter(Boolean) : [];
  const matchesText = (...fields: Array<string | undefined | null>) => {
    if (!terms.length) return true;
    const hay = fields.filter(Boolean).join(' ').toLocaleLowerCase();
    return terms.every(t => hay.includes(t));
  };

  const nextItems: typeof paletteItems = [];
  if (effectiveScope === 'all' || effectiveScope === 'sessions') {
    const sessions = state.sessions.filter(s => matchesText(s.title, projectById(s.workspaceId)?.label, deviceById(s.deviceId)?.name, s.options?.agent));
    for (const s of sessions.slice(0, effectiveScope === 'all' ? 8 : 30)) {
      const sub = [projectById(s.workspaceId)?.label, deviceById(s.deviceId)?.name, s.activeTurn ? '运行中' : ''].filter(Boolean).join(' · ');
      nextItems.push({ id: `s:${s.id}`, group: '会话', iconName: 'chat', title: s.title, subtitle: sub, run: () => openThread(s.id) });
    }
  }
  if (effectiveScope === 'all' || effectiveScope === 'projects') {
    const projects = state.projects.filter(p => (canUseProject(p) || isRemoteAuthorized(p)) && matchesText(p.label, deviceById(p.deviceId)?.name, p.localPath));
    for (const p of projects.slice(0, effectiveScope === 'all' ? 5 : 20)) {
      nextItems.push({
        id: `p:${p.id}`,
        group: '项目 · 新建会话',
        iconName: 'folder',
        title: p.label,
        subtitle: [deviceById(p.deviceId)?.name, p.localPath || ''].filter(Boolean).join(' · '),
        run: () => startNewChatInProject(p.id),
      });
    }
  }
  if (effectiveScope === 'all' || effectiveScope === 'commands') {
    const cmds = buildPaletteCommands().filter(c => matchesText(c.title, c.subtitle, c.keywords));
    for (const c of cmds.slice(0, effectiveScope === 'all' ? (query ? 10 : 6) : 30)) {
      nextItems.push({ id: c.id, group: '命令', iconName: c.iconName, title: c.title, subtitle: c.subtitle, shortcut: c.shortcut, run: c.run });
    }
  }

  const key = JSON.stringify([effectiveScope, query, nextItems.map(x => [x.id, x.title, x.subtitle])]);
  if (key === searchKey) return;
  searchKey = key;
  paletteItems = nextItems;
  paletteSelectedIdx = 0;

  const frag = document.createDocumentFragment();
  let lastGroup = '';
  nextItems.forEach((item, idx) => {
    if (item.group !== lastGroup) {
      lastGroup = item.group;
      frag.append(element('div', item.group, 'palette-group-label'));
    }
    const result = element('button', undefined, 'result-row');
    result.type = 'button';
    result.setAttribute('role', 'option');
    result.dataset.paletteIndex = String(idx);
    if (item.id.startsWith('s:')) result.dataset.session = item.id.slice(2);
    const text = element('span');
    text.append(element('strong', item.title), element('small', item.subtitle));
    result.append(icon(item.iconName), text);
    if (item.shortcut) {
      result.append(element('kbd', formatShortcut(item.shortcut), 'palette-item-kbd'));
    }
    result.onmouseenter = () => { paletteSelectedIdx = idx; updatePaletteHighlight(false); };
    result.onclick = () => {
      $('search-dialog')?.close();
      item.run();
    };
    frag.append(result);
  });
  $('search-results').replaceChildren(...(nextItems.length ? [frag] : [element('p', query ? '没有找到匹配的会话、项目或命令。' : '暂无可跳转项目或会话。', 'list-empty')]));
  updatePaletteHighlight(false);
}
function openSearch(initialPrefix = '') {
  if (!state || busy) return;
  paletteScope = initialPrefix === '>' ? 'commands' : 'all';
  for (const btn of document.querySelectorAll<HTMLButtonElement>('#palette-tabs [data-palette-scope]')) {
    const active = btn.dataset.paletteScope === paletteScope;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  $('search-input').value = initialPrefix;
  searchKey = null;
  searchResults();
  showDialog('search-dialog');
  $('search-input').focus();
}

function openShortcutsDialog() {
  const groups: Array<{ title: string; rows: Array<[string, string, string]> }> = [
    {
      title: '导航与跳转',
      rows: [
        ['快速跳转与命令面板', '搜索会话、项目或输入 > 运行命令', 'Mod+K'],
        ['新建对话', '在当前选中项目下创建新对话', 'Mod+N'],
        ['切换上一个 / 下一个会话', '在最近会话间快速跳转', 'Alt+Up'],
        ['展开 / 收起左侧栏', '隐藏或恢复项目与会话列表', 'Mod+B'],
        ['展开 / 收起右侧工具面板', '切换文件与变更、浏览器、插件与记忆', 'Mod+J'],
      ],
    },
    {
      title: '对话与输入',
      rows: [
        ['发送消息', '输入框内直接发送当前草稿', 'Enter'],
        ['换行', '在输入框内插入换行符', 'Shift+Enter'],
        ['加入待发队列', 'AI 处理中排队等待自动发送', 'Alt+Enter'],
        ['切换无人值守模式', '长任务自动续跑与上下文压缩', 'Mod+Shift+A'],
        ['当前会话内搜索', '搜索并高亮跳转历史消息', 'Mod+Shift+F'],
        ['侧栏内联重命名会话', '选中会话条目后快捷改名', 'F2'],
      ],
    },
    {
      title: '外观与通用',
      rows: [
        ['切换浅色 / 深色主题', '一键切换浅色与深色模式', 'Mod+Shift+D'],
        ['快捷键速查', '打开本快捷键帮助面板', 'Mod+/'],
        ['关闭弹窗 / 浮层', '安静退出当前弹窗或菜单', 'Esc'],
      ],
    },
  ];
  const frag = document.createDocumentFragment();
  for (const g of groups) {
    const sec = element('section', undefined, 'shortcuts-group');
    sec.append(element('div', g.title, 'shortcuts-group-title'));
    for (const [label, desc, keySpec] of g.rows) {
      const row = element('div', undefined, 'shortcut-row');
      const left = element('div');
      left.append(element('strong', label), element('small', desc));
      row.append(left, element('kbd', formatShortcut(keySpec), 'shortcut-chip'));
      sec.append(row);
    }
    frag.append(sec);
  }
  $('shortcuts-body').replaceChildren(frag);
  showDialog('shortcuts-dialog');
}

function deviceBrowserSummary(deviceId) {
  const b = deviceId === state?.deviceId && state?.localBrowser
    ? state.localBrowser
    : state?.projects?.find(p => p.deviceId === deviceId && p.browser)?.browser;
  const pl = deviceId === state?.deviceId && state?.localPlugins
    ? state.localPlugins
    : state?.projects?.find(p => p.deviceId === deviceId && p.plugins)?.plugins;
  const tags: any[] = [];
  if (b?.builtin?.enabled) tags.push('内置浏览器');
  if (pl?.enabledCount > 0) tags.push(`${pl.enabledCount} 个插件`);
  return tags.join(' + ');
}

function renderDevices() {
  const s = thread(), p = project(), targetDev = p ? deviceById(p.deviceId) : null;
  const scopeNote = tab === 'chat' ? remoteScopeText(s, p, targetDev) : '';
  const noteEl = $('devices-session-note');
  noteEl.textContent = scopeNote;
  noteEl.hidden = !scopeNote;
  const key = JSON.stringify([online, state.deviceId, state.devices.map(d => [d.id, d.name, status(d), d.online ? null : d.lastSeen, deviceBrowserSummary(d.id)])]);
  if (key === deviceKey) return;
  deviceKey = key;
  const entries = state.devices.map(d => {
    const box = element('div', undefined, 'device-row');
    const identity = element('div'), badge = element('span', undefined, 'device-state');
    const title = element('strong', d.name + (d.id === state.deviceId ? ' · 本机' : ''));
    const bTag = deviceBrowserSummary(d.id);
    if (bTag) title.append(element('span', bTag, 'device-browser-tag'));
    identity.append(title, element('small', d.online ? '设备 ' + d.id.slice(0, 6) : lastSeen(d)));
    badge.append(element('i', undefined, 'dot ' + (d.online && online ? 'online' : 'offline')), document.createTextNode(status(d)));
    box.append(icon('dev'), identity, badge);
    return box;
  });
  $('devices').replaceChildren(...(entries.length ? entries : [element('p', '还没有登录过的设备。', 'list-empty')]));
}
function formatResetTime(ts) {
  if (!ts) return '';
  const diff = ts - Date.now();
  const abs = new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  if (diff <= 0) return `即将重置（${abs}）`;
  const mins = Math.ceil(diff / 60000);
  if (mins < 60) return `${mins} 分钟后重置（${abs}）`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return `${hours} 小时${remMins ? ` ${remMins} 分钟` : ''}后重置（${abs}）`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return `${days} 天${remHours ? ` ${remHours} 小时` : ''}后重置（${abs}）`;
}
function quotaTone(remainingPercent) {
  if (remainingPercent <= 10) return 'danger';
  if (remainingPercent <= 25) return 'warn';
  return '';
}
function formatPercent(val) {
  const rounded = Math.round(val * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}
function renderQuotaSummary() {
  const btn = $('usage-quota');
  const badge = $('quota-summary');
  const engines = availableEngines();
  btn.hidden = !engines.length;
  if (!engines.length) return;
  const list = Array.isArray(quotaData?.engines) ? quotaData.engines : [];
  const active = list.find(e => e.engine === activeEngine() && e.status === 'ok' && e.groups?.length);
  const pool = active ? [active] : list.filter(e => e.status === 'ok' && e.groups?.length);
  const remaining = pool.flatMap(e => e.groups.flatMap(g => g.windows.map(w => w.remainingPercent))).filter(n => typeof n === 'number');
  if (!remaining.length) {
    badge.textContent = quotaLoading ? '…' : '';
    badge.className = 'foot-state';
    return;
  }
  const minRemain = Math.min(...remaining);
  const tone = quotaTone(minRemain);
  badge.textContent = '余 ' + formatPercent(minRemain);
  badge.className = 'foot-state' + (tone ? ' ' + tone : '');
}
function renderQuotaDialog() {
  const body = $('quota-body');
  const refreshBtn = $('refresh-quota');
  refreshBtn.disabled = quotaLoading || !online;
  refreshBtn.classList.toggle('spinning', quotaLoading);
  $('quota-updated').textContent = quotaLoading
    ? '正在查询使用额度…'
    : quotaData?.fetchedAt
      ? '更新于 ' + new Date(quotaData.fetchedAt).toLocaleTimeString('zh-CN', { hour12: false })
      : '';
  if (quotaLoading && !quotaData) {
    body.replaceChildren(element('p', '正在向服务端查询 Codex 与 Antigravity 的使用额度…', 'list-empty'));
    return;
  }
  if (quotaError && !quotaData) {
    body.replaceChildren(element('p', quotaError, 'inline-error'));
    return;
  }
  const engines = quotaData?.engines ?? [];
  if (!engines.length) {
    body.replaceChildren(element('p', '当前服务端未启用 Codex 或 Antigravity 引擎。', 'list-empty'));
    return;
  }
  const cards = engines.map(item => {
    const card = element('section', undefined, 'quota-card');
    const head = element('div', undefined, 'quota-card-head');
    const title = element('div', undefined, 'quota-engine-title');
    title.append(icon('spark'), element('span', item.label || engineLabel(item.engine)));
    const badges = element('div', undefined, 'quota-badges');
    if (item.plan) badges.append(element('span', item.plan, 'quota-badge'));
    if (item.credits) {
      const creditText = item.credits.unlimited ? '无限额度'
        : item.credits.balance != null ? `余额 ${item.credits.balance}`
        : '含积分额度';
      badges.append(element('span', creditText, 'quota-badge subtle'));
    }
    head.append(title, badges);
    card.append(head);
    if (item.status === 'error') {
      card.append(element('p', item.error || '暂时无法获取该引擎的额度信息。', 'quota-status-msg error'));
      return card;
    }
    if (item.rawSummary) {
      card.append(element('pre', item.rawSummary, 'quota-raw'));
      return card;
    }
    const groups = item.groups ?? [];
    if (!groups.length) {
      card.append(element('p', '当前账号暂无可展示的窗口额度数据。', 'quota-status-msg'));
      return card;
    }
    for (const g of groups) {
      const groupEl = element('div', undefined, 'quota-group');
      if (groups.length > 1 || (g.name && g.name !== 'Codex 通用额度')) {
        groupEl.append(element('div', g.name, 'quota-group-name'));
      }
      for (const w of g.windows ?? []) {
        const tone = quotaTone(w.remainingPercent);
        const winEl = element('div', undefined, 'quota-window');
        const row = element('div', undefined, 'quota-window-head');
        row.append(element('span', w.label, 'quota-window-label'));
        const pctEl = element('span', undefined, 'quota-window-pct' + (tone ? ' ' + tone : ''));
        pctEl.append(document.createTextNode('剩余 ' + formatPercent(w.remainingPercent)), element('small', '已用 ' + formatPercent(w.usedPercent)));
        row.append(pctEl);
        const bar = element('div', undefined, 'quota-bar');
        const fill = element('div', undefined, 'quota-bar-fill' + (tone ? ' ' + tone : ''));
        fill.style.width = Math.max(0, Math.min(100, w.remainingPercent)) + '%';
        bar.append(fill);
        winEl.append(row, bar);
        if (w.resetsAt) winEl.append(element('span', formatResetTime(w.resetsAt), 'quota-reset'));
        groupEl.append(winEl);
      }
      card.append(groupEl);
    }
    return card;
  });
  body.replaceChildren(...cards);
}
async function fetchQuota(force = false) {
  if (quotaLoading || !state?.user || !availableEngines().length) return;
  quotaLoading = true;
  quotaError = '';
  renderQuotaSummary();
  if ($('quota-dialog').open) renderQuotaDialog();
  try {
    quotaData = await action('quota', force ? { refresh: true } : {});
    quotaError = '';
  } catch (err: any) {
    if (String(err.message).includes('LOGIN_REQUIRED')) { loginView(); return; }
    quotaError = message(err);
  } finally {
    quotaLoading = false;
    renderQuotaSummary();
    if ($('quota-dialog').open) renderQuotaDialog();
  }
}
function openQuota() {
  if (!state || !availableEngines().length) return;
  showDialog('quota-dialog');
  renderQuotaDialog();
  const stale = !quotaData || Date.now() - (quotaData.fetchedAt ?? 0) > 60000;
  if (stale && online) void fetchQuota(false);
}
function showAdminFeedback(text = '') {
  const box = $('admin-feedback');
  box.textContent = text;
  box.hidden = !text;
}
function formatDateTime(ts) {
  return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '暂无记录';
}
function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n, idx = 0;
  while (v >= 1024 && idx < units.length - 1) { v /= 1024; idx++; }
  return (idx === 0 ? Math.round(v) : v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)) + ' ' + units[idx];
}
function formatCount(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '0';
  return Math.round(v).toLocaleString('zh-CN');
}
function shortQuotaWindowLabel(item) {
  const group = item.engine === 'codex'
    ? (item.groupKey === 'codex_spark' ? 'Spark' : 'Codex')
    : item.engine === 'antigravity'
      ? (item.groupKey === 'claude_gpt' ? 'Claude/GPT' : 'Gemini')
      : (item.groupName || item.engineLabel || item.engine);
  const mins = Number(item.windowMinutes || 0);
  const win = mins === 300 ? '5h' : mins === 10080 ? '7d' : mins === 1440 ? '24h' : (item.windowLabel || '窗口');
  return `${group} · ${win}`;
}
function renderAdminTabs() {
  const isUsers = adminTab === 'users', isDevices = adminTab === 'devices', isUsage = adminTab === 'usage';
  $('admin-tab-users').classList.toggle('active', isUsers);
  $('admin-tab-users').setAttribute('aria-selected', String(isUsers));
  $('admin-tab-devices').classList.toggle('active', isDevices);
  $('admin-tab-devices').setAttribute('aria-selected', String(isDevices));
  $('admin-tab-usage').classList.toggle('active', isUsage);
  $('admin-tab-usage').setAttribute('aria-selected', String(isUsage));
  $('admin-users-panel').hidden = !isUsers;
  $('admin-devices-panel').hidden = !isDevices;
  $('admin-usage-panel').hidden = !isUsage;
  $('new-user-btn').disabled = busy || !online;
}
function renderUsers() {
  const adminTotal = adminUsers.filter(u => u.isAdmin).length;
  $('users-summary').textContent = `共 ${adminUsers.length} 个账号（其中超级管理员 ${adminTotal} 名）`;
  const key = JSON.stringify([online, busy, state?.user?.id, adminUsers]);
  if (key === usersKey) return;
  usersKey = key;
  const table = element('table'), header = table.createTHead().insertRow(), body = table.createTBody();
  for (const text of ['账号', '设备数', '创建时间', '最近登录', '操作']) header.append(element('th', text));
  for (const u of adminUsers) {
    const row = body.insertRow();
    const isSelf = u.id === state?.user?.id;
    const soleAdmin = u.isAdmin && adminTotal <= 1;
    const nameCell = element('td');
    nameCell.append(element('strong', u.username));
    const roleBadge = element('span', u.isAdmin ? '超级管理员' : '普通用户', 'role-badge' + (u.isAdmin ? ' admin' : ''));
    nameCell.append(roleBadge);
    if (isSelf) nameCell.append(element('span', '当前账号', 'role-badge self'));
    const devCell = element('td', `${u.onlineDevices ?? 0} 在线 / ${u.deviceCount ?? 0} 台`);
    const ops = element('div', undefined, 'row-actions');
    const resetBtn = element('button', '重置密码', 'secondary');
    resetBtn.type = 'button';
    resetBtn.disabled = busy || !online;
    resetBtn.onclick = () => openResetPassword(u);
    const roleBtn = element('button', u.isAdmin ? '取消管理员' : '设为管理员', 'secondary');
    roleBtn.type = 'button';
    roleBtn.disabled = busy || !online || soleAdmin;
    if (soleAdmin) roleBtn.title = '至少需保留一名超级管理员';
    roleBtn.onclick = () => {
      const verb = u.isAdmin ? '取消超级管理员权限' : '授予超级管理员权限';
      if (!confirm(`确定要为账号「${u.username}」${verb}？`)) return;
      void perform(async () => {
        await action('setUserAdmin', { userId: u.id, isAdmin: !u.isAdmin });
        showAdminFeedback(`已更新「${u.username}」的管理员权限。`);
      });
    };
    const delBtn = element('button', '删除', 'secondary danger-btn');
    delBtn.type = 'button';
    delBtn.disabled = busy || !online || isSelf || soleAdmin;
    if (isSelf) delBtn.title = '不能删除当前登录账号';
    else if (soleAdmin) delBtn.title = '至少需保留一名超级管理员';
    delBtn.onclick = () => {
      if (!confirm(`确定删除账号「${u.username}」？其登录会话与设备登记记录将被移除，此操作不可撤销。`)) return;
      void perform(async () => {
        await action('deleteUser', { userId: u.id });
        showAdminFeedback(`已删除账号「${u.username}」。`);
      });
    };
    ops.append(resetBtn, roleBtn, delBtn);
    const opCell = element('td'); opCell.append(ops);
    row.append(nameCell, devCell, element('td', formatDateTime(u.createdAt)), element('td', formatDateTime(u.lastLoginAt)), opCell);
  }
  $('users-table').replaceChildren(adminUsers.length ? table : element('p', '暂无账号记录。', 'list-empty'));
}
function renderFleet() {
  const onlineCount = fleet.filter(d => d.online).length;
  const prunableCount = fleet.filter(d => !d.online && !(d.sessions?.length)).length;
  $('devices-summary').textContent = `共 ${fleet.length} 台设备（${onlineCount} 在线，${prunableCount} 台离线无会话可清理）`;
  $('prune-devices-btn').disabled = busy || !online || prunableCount === 0;
  $('prune-devices-btn').textContent = prunableCount ? `清理离线无会话设备 (${prunableCount})` : '清理离线无会话设备';
  const key = JSON.stringify([online, busy, fleet.map(d => [d.id, d.name, d.username, d.disabled, d.online, d.online ? null : d.lastSeen, d.sessions])]);
  if (key === fleetKey) return;
  fleetKey = key;
  const table = element('table'), header = table.createTHead().insertRow(), body = table.createTBody();
  for (const text of ['账号', '设备', '状态', '绑定会话', '操作']) header.append(element('th', text));
  for (const d of fleet) {
    const row = body.insertRow(), presence = element('td', status(d));
    presence.append(element('small', lastSeen(d)));
    const ops = element('div', undefined, 'row-actions');
    const button = element('button', d.disabled ? '恢复接入' : '停用接入', 'secondary');
    button.type = 'button';
    button.disabled = busy || !online;
    button.onclick = () => perform(() => action('disable', { id: d.id, disabled: !d.disabled }));
    const delBtn = element('button', '删除', 'secondary danger-btn');
    delBtn.type = 'button';
    delBtn.disabled = busy || !online;
    delBtn.onclick = () => {
      const warn = d.sessions?.length ? `该设备仍关联 ${d.sessions.length} 个历史会话，` : '';
      if (!confirm(`确定删除设备「${deviceName(d)}」？${warn}删除后若需使用请在该设备重新登录。`)) return;
      void perform(async () => {
        await action('deleteDevice', { id: d.id });
        showAdminFeedback(`已删除设备「${deviceName(d)}」。`);
      });
    };
    ops.append(button, delBtn);
    const op = element('td'); op.append(ops);
    row.append(element('td', d.username), element('td', deviceName(d)), presence, element('td', d.sessions.map(s => s.title).join('、') || '—'), op);
  }
  $('fleet').replaceChildren(fleet.length ? table : element('p', '暂无设备记录。', 'list-empty'));
}
async function fetchAdminUsage(refreshQuota = false) {
  if (!state?.user?.isAdmin || !online) return;
  const stamp = generation;
  const reqId = ++usageReqSeq;
  usageLoading = true;
  renderUsage();
  try {
    const data = await action('adminUsage', { range: usageRange, ...(refreshQuota ? { refreshQuota: true } : {}) });
    if (stamp !== generation || reqId !== usageReqSeq) return;
    adminUsage = data;
    lastUsageSyncAt = Date.now();
    $('fleet-error').hidden = true;
  } catch (error: any) {
    if (stamp !== generation || reqId !== usageReqSeq) return;
    if (String(error?.message || '').includes('LOGIN_REQUIRED')) { loginView(); return; }
    $('fleet-error').hidden = false;
  } finally {
    if (stamp === generation && reqId === usageReqSeq) {
      usageLoading = false;
      renderUsage();
    }
  }
}
function usageTone(usedPercent) {
  if (usedPercent >= 80) return 'danger';
  if (usedPercent >= 50) return 'warn';
  return '';
}
function renderUsage() {
  for (const btn of document.querySelectorAll('.usage-range-btn') as any) {
    const active = btn.dataset.range === usageRange;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
    btn.disabled = !online;
  }
  const refreshBtn = $('refresh-usage-btn');
  refreshBtn.disabled = usageLoading || busy || !online;
  refreshBtn.classList.toggle('spinning', usageLoading);
  $('usage-updated').textContent = usageLoading
    ? '正在刷新用量与额度…'
    : adminUsage?.generatedAt
      ? '统计于 ' + new Date(adminUsage.generatedAt).toLocaleTimeString('zh-CN', { hour12: false })
        + (adminUsage.quotaFetchedAt ? ' · 额度更新于 ' + new Date(adminUsage.quotaFetchedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '')
      : '';

  const key = JSON.stringify([online, usageLoading, usageRange, state?.user?.id, adminUsage]);
  if (key === usageKey) return;
  usageKey = key;

  if (!adminUsage) {
    $('usage-summary-cards').replaceChildren();
    $('usage-table').replaceChildren(element('p', usageLoading ? '正在加载各账号的流量、AI 用量与额度数据…' : '暂无用量统计数据。', 'list-empty'));
    $('usage-footnote').textContent = '';
    return;
  }

  const totals = adminUsage.totals ?? { traffic: {}, ai: {} };
  const trTot = totals.traffic ?? {};
  const aiTot = totals.ai ?? {};
  const pools = adminUsage.quotaPools ?? [];

  // Summary cards
  const trafficCard = element('article', undefined, 'usage-card');
  trafficCard.append(
    element('div', '全站网络流量', 'usage-card-title'),
    element('div', formatBytes(trTot.totalBytes), 'usage-card-value'),
    element('div', `↑ ${formatBytes(trTot.bytesIn)} · ↓ ${formatBytes(trTot.bytesOut)}`, 'usage-card-meta'),
    element('div', `HTTP ${formatBytes((trTot.httpIn ?? 0) + (trTot.httpOut ?? 0))} · WS ${formatBytes((trTot.wsIn ?? 0) + (trTot.wsOut ?? 0))} · ${formatCount(trTot.requests)} 次请求`, 'usage-card-sub'),
  );

  const aiCard = element('article', undefined, 'usage-card');
  const engineMix = [
    aiTot.codexTurns ? `Codex ${aiTot.codexTurns} 轮` : '',
    aiTot.antigravityTurns ? `Antigravity ${aiTot.antigravityTurns} 轮` : '',
  ].filter(Boolean).join(' · ') || '暂无对话';
  aiCard.append(
    element('div', '全站 AI 用量', 'usage-card-title'),
    element('div', `${formatTokenCount(aiTot.totalTokens ?? 0)} tokens`, 'usage-card-value'),
    element('div', `共 ${formatCount(aiTot.turns)} 轮 · ${engineMix}`, 'usage-card-meta'),
    element('div', `输入 ${formatTokenCount(aiTot.inputTokens ?? 0)} · 输出 ${formatTokenCount(aiTot.outputTokens ?? 0)} · 缓存 ${formatTokenCount(aiTot.cachedTokens ?? 0)} · ${formatCount(aiTot.toolCalls)} 次工具`, 'usage-card-sub'),
  );

  const poolCard = element('article', undefined, 'usage-card usage-card-pools');
  poolCard.append(element('div', '共享额度池状态', 'usage-card-title'));
  if (pools.length) {
    const poolList = element('div', undefined, 'usage-pool-list');
    for (const p of pools) {
      const row = element('div', undefined, 'usage-pool-row');
      if (p.resetsAt) row.title = `${p.groupName} · ${p.windowLabel}（剩余 ${formatPercent(p.remainingPercent)}，${formatResetTime(p.resetsAt)}）`;
      const head = element('div', undefined, 'usage-pool-head');
      head.append(
        element('span', shortQuotaWindowLabel(p), 'usage-pool-label'),
        element('span', `已用 ${formatPercent(p.usedPercent)}`, 'usage-pool-pct' + (usageTone(p.usedPercent) ? ' ' + usageTone(p.usedPercent) : '')),
      );
      const bar = element('div', undefined, 'usage-mini-bar');
      const fill = element('div', undefined, 'usage-mini-fill' + (usageTone(p.usedPercent) ? ' ' + usageTone(p.usedPercent) : ''));
      fill.style.width = Math.max(0, Math.min(100, p.usedPercent)) + '%';
      bar.append(fill);
      row.append(head, bar);
      poolList.append(row);
    }
    poolCard.append(poolList);
  } else {
    poolCard.append(element('div', '暂无活跃额度窗口数据（点击右上角刷新可实时拉取）', 'usage-card-sub'));
  }
  $('usage-summary-cards').replaceChildren(trafficCard, aiCard, poolCard);

  // Per-account table (Network Traffic & AI Usage in separate columns + Quota % column)
  const accounts = adminUsage.accounts ?? [];
  const table = element('table', undefined, 'usage-data-table');
  const header = table.createTHead().insertRow();
  const body = table.createTBody();
  for (const label of ['账号', '网络流量', 'AI 用量', '额度使用占比']) header.append(element('th', label));

  for (const u of accounts) {
    const row = body.insertRow();
    const isSelf = u.id === state?.user?.id;

    // Col 1: Account
    const nameCell = element('td');
    const nameLine = element('div', undefined, 'usage-account-name');
    nameLine.append(element('strong', u.username));
    nameLine.append(element('span', u.isAdmin ? '超级管理员' : '普通用户', 'role-badge' + (u.isAdmin ? ' admin' : '')));
    if (isSelf) nameLine.append(element('span', '当前账号', 'role-badge self'));
    nameCell.append(nameLine, element('small', `${u.onlineDevices ?? 0} 在线 / ${u.deviceCount ?? 0} 台设备`));

    // Col 2: Network Traffic (separate column)
    const tr = u.traffic ?? {};
    const trafficCell = element('td', undefined, 'usage-metric-cell');
    const trMain = element('div', undefined, 'usage-cell-main');
    trMain.append(element('strong', formatBytes(tr.totalBytes)));
    if ((tr.sharePercent ?? 0) > 0) trMain.append(element('span', `占 ${formatPercent(tr.sharePercent)}`, 'usage-share-pill'));
    const trBar = element('div', undefined, 'usage-mini-bar');
    const trFill = element('div', undefined, 'usage-mini-fill');
    trFill.style.width = Math.max(0, Math.min(100, tr.sharePercent ?? 0)) + '%';
    trBar.append(trFill);
    const trDir = element('small', `↑ ${formatBytes(tr.bytesIn)} · ↓ ${formatBytes(tr.bytesOut)}`);
    const trBreak = element('small', `HTTP ${formatBytes((tr.httpIn ?? 0) + (tr.httpOut ?? 0))} · WS ${formatBytes((tr.wsIn ?? 0) + (tr.wsOut ?? 0))} · ${formatCount(tr.requests)} 次`);
    trafficCell.append(trMain, trBar, trDir, trBreak);

    // Col 3: AI Usage (separate column)
    const ai = u.ai ?? {};
    const aiCell = element('td', undefined, 'usage-metric-cell');
    const aiMain = element('div', undefined, 'usage-cell-main');
    aiMain.append(element('strong', ai.turns > 0 ? `${formatTokenCount(ai.totalTokens)} tokens` : '0'));
    if (ai.turns > 0) {
      aiMain.append(element('span', `${formatCount(ai.turns)} 轮`, 'usage-share-pill ai'));
    }
    const aiBar = element('div', undefined, 'usage-mini-bar');
    const aiFill = element('div', undefined, 'usage-mini-fill ai');
    aiFill.style.width = Math.max(0, Math.min(100, ai.sharePercent ?? 0)) + '%';
    aiBar.append(aiFill);
    if (ai.turns > 0) {
      const tokDetail = element('small', `输入 ${formatTokenCount(ai.inputTokens)} · 输出 ${formatTokenCount(ai.outputTokens)} · 缓存 ${formatTokenCount(ai.cachedTokens)}`);
      const parts: any[] = [];
      if (ai.codexTurns) parts.push(`Codex ${ai.codexTurns} 轮`);
      if (ai.antigravityTurns) parts.push(`Antigravity ${ai.antigravityTurns} 轮`);
      if (ai.toolCalls) parts.push(`${formatCount(ai.toolCalls)} 次工具`);
      aiCell.append(aiMain, aiBar, tokDetail, element('small', parts.join(' · ') || '—'));
    } else {
      aiCell.append(aiMain, aiBar, element('small', '所选时段暂无 AI 对话'));
    }

    // Col 4: Quota Percentage Consumed
    const quotaCell = element('td', undefined, 'usage-quota-cell');
    const qList = u.quota ?? [];
    if (qList.length) {
      const wrap = element('div', undefined, 'usage-quota-list');
      for (const q of qList) {
        const qRow = element('div', undefined, 'usage-quota-row');
        const srcLabel = q.source === 'measured' ? '实测增量' : '窗口 Token 归因估算';
        const resetText = q.resetsAt ? `，${formatResetTime(q.resetsAt)}` : '';
        qRow.title = `${q.groupName} · ${q.windowLabel}：消耗总额度 ${formatPercent(q.consumedPercent)}（占全服已用 ${formatPercent(q.poolUsedPercent)} 中的 ${formatPercent(q.shareOfUsedPercent)}；${srcLabel}${resetText}）`;
        const qHead = element('div', undefined, 'usage-quota-head');
        qHead.append(element('span', shortQuotaWindowLabel(q), 'usage-quota-label'));
        const valSpan = element('span', undefined, 'usage-quota-val' + (usageTone(q.consumedPercent) ? ' ' + usageTone(q.consumedPercent) : ''));
        valSpan.append(
          element('strong', formatPercent(q.consumedPercent)),
          element('span', ` (占已用 ${formatPercent(q.shareOfUsedPercent)})`, 'usage-quota-share'),
        );
        qHead.append(valSpan);
        const qBar = element('div', undefined, 'usage-mini-bar');
        const qFill = element('div', undefined, 'usage-mini-fill' + (usageTone(q.consumedPercent) ? ' ' + usageTone(q.consumedPercent) : ''));
        qFill.style.width = Math.max(0, Math.min(100, q.consumedPercent)) + '%';
        qBar.append(qFill);
        qRow.append(qHead, qBar);
        wrap.append(qRow);
      }
      quotaCell.append(wrap);
    } else {
      quotaCell.append(
        element('span', '0%', 'usage-quota-zero'),
        element('small', pools.length ? '当前额度窗口无消耗' : '暂无额度数据'),
      );
    }

    row.append(nameCell, trafficCell, aiCell, quotaCell);
  }
  $('usage-table').replaceChildren(accounts.length ? table : element('p', '暂无账号记录。', 'list-empty'));
  $('usage-footnote').textContent = `网络流量自 ${formatDateTime(adminUsage.trackingSince)} 起实时累计（含 HTTP API、SSE 流、附件传输及 WebSocket 远程工具通道）；额度百分比基于共享订阅当前 5 小时 / 7 天窗口的实测增量与加权 Token 占比计算。`;
}

function renderModelControls() {
  const engines = availableEngines();
  const eng = activeEngine();
  const hasEngines = engines.length > 0;
  const hasSelectedEngine = Boolean(eng && eng !== 'mock');
  const multiEngine = engines.length > 1;
  const models = modelsForEngine(eng);
  const s = thread();
  const isNew = !s;
  const curModel = (s ? s.options?.model : pendingModel) ?? '';
  const curEffort = (s ? s.options?.effort : pendingEffort) ?? '';
  $('engine').hidden = multiEngine || !hasEngines;
  $('engine-select').hidden = !multiEngine;
  if (multiEngine) {
    const engineOpts = isNew
      ? [new Option('选择引擎', ''), ...engines.map(e => new Option(engineLabel(e), e))]
      : engines.map(e => new Option(engineLabel(e), e));
    const prevKey = [...$('engine-select').options].map(o => o.value + ':' + o.textContent).join('|');
    const nextKey = engineOpts.map(o => o.value + ':' + o.textContent).join('|');
    if (prevKey !== nextKey) $('engine-select').replaceChildren(...engineOpts);
    $('engine-select').value = hasSelectedEngine ? eng : '';
    $('engine-select').classList.toggle('unselected', isNew && !hasSelectedEngine);
  } else {
    $('engine-select').classList.remove('unselected');
  }
  const showModel = hasSelectedEngine && models.length > 0;
  $('model-select').hidden = !showModel;
  if (showModel) {
    const placeholder = isNew ? '选择模型' : '默认模型';
    const modelOpts = [new Option(placeholder, ''), ...models.map(m => new Option(m.name || m.id, m.id))];
    const prevKey = [...$('model-select').options].map(o => o.value + ':' + o.textContent).join('|');
    const nextKey = modelOpts.map(o => o.value + ':' + o.textContent).join('|');
    if (prevKey !== nextKey) $('model-select').replaceChildren(...modelOpts);
    const validModel = models.some(m => m.id === curModel) ? curModel : '';
    $('model-select').value = validModel;
    $('model-select').classList.toggle('unselected', isNew && !validModel);
  } else {
    $('model-select').classList.remove('unselected');
  }
  const chosen = !hasSelectedEngine
    ? null
    : isNew
      ? (models.find(m => m.id === curModel) ?? null)
      : (models.find(m => m.id === curModel) ?? models.find(m => m.isDefault) ?? models[0] ?? null);
  const efforts = Array.isArray(chosen?.efforts) ? chosen.efforts : [];
  const showEffort = hasSelectedEngine && efforts.length > 0;
  $('effort-select').hidden = !showEffort;
  if (showEffort) {
    const placeholder = isNew ? '选择推理' : '推理: 默认';
    const effortOpts = [new Option(placeholder, ''), ...efforts.map(e => new Option('推理: ' + (EFFORT_LABELS[e] ?? e), e))];
    const prevKey = [...$('effort-select').options].map(o => o.value + ':' + o.textContent).join('|');
    const nextKey = effortOpts.map(o => o.value + ':' + o.textContent).join('|');
    if (prevKey !== nextKey) $('effort-select').replaceChildren(...effortOpts);
    const validEffort = efforts.includes(curEffort) ? curEffort : '';
    $('effort-select').value = validEffort;
    $('effort-select').classList.toggle('unselected', isNew && !validEffort);
  } else {
    $('effort-select').classList.remove('unselected');
  }
  const locked = busy || !online || Boolean(s?.activeTurn);
  $('engine-select').disabled = locked;
  $('model-select').disabled = locked;
  $('effort-select').disabled = locked;
  const autoBtn = $('autonomous-toggle');
  if (autoBtn) {
    const autoOn = Boolean(s ? s.options?.autonomous : pendingAutonomous);
    autoBtn.hidden = !hasEngines;
    autoBtn.disabled = busy || !online;
    autoBtn.classList.toggle('active', autoOn);
    autoBtn.setAttribute('aria-pressed', autoOn ? 'true' : 'false');
    const autoLabel = $('autonomous-toggle-label');
    if (autoLabel) autoLabel.textContent = autoOn ? '无人值守中' : '无人值守';
    autoBtn.title = autoOn
      ? '无人值守已开启：工具上限或超时后自动压缩上下文并续跑（遇连续失败或需人工确认时自动暂停）；点击可随时关闭'
      : '开启无人值守：工具上限或超时后自动压缩上下文并续跑（遇连续失败或需人工确认时自动暂停）';
  }
  const prefBtn = $('default-model-btn');
  if (prefBtn) {
    prefBtn.hidden = !isNew || !hasEngines;
    prefBtn.disabled = busy;
  }
  fitAllModelSelects();
  renderContextMeter();
}

function formatSelectionSummary(sel, { includeEngine = true } = {}) {
  if (!sel?.agent) return '';
  const parts: any[] = [];
  if (includeEngine) parts.push(engineLabel(sel.agent));
  if (sel.model) {
    const found = modelsForEngine(sel.agent).find(m => m.id === sel.model);
    parts.push(found?.name || sel.model);
    if (sel.effort) parts.push('推理: ' + (EFFORT_LABELS[sel.effort] ?? sel.effort));
  }
  return parts.join(' · ');
}
function formatChatDefaultsSummary(pref = loadChatDefaultsPref()) {
  const engines = availableEngines();
  if (!engines.length) return { badge: '', accent: false, title: '配置新会话默认模型' };
  if (pref.mode === 'none') {
    return { badge: '不默认选择', accent: false, title: '新会话默认：默认不选择（点击配置）' };
  }
  if (pref.mode === 'fixed') {
    const resolved = normalizeSelectionForState(pref);
    if (!resolved.agent || (engines.length === 1 && !resolved.model)) {
      return { badge: '待更新', accent: false, title: '新会话默认：已配置的模型当前不可用（点击重新配置）' };
    }
    const modelObj = resolved.model ? modelsForEngine(resolved.agent).find(m => m.id === resolved.model) : null;
    const badge = modelObj?.name || resolved.model || engineLabel(resolved.agent);
    const detail = formatSelectionSummary(resolved, { includeEngine: engines.length > 1 || !resolved.model });
    return { badge, accent: true, title: `新会话默认：固定 ${detail}（点击配置）` };
  }
  const lastResolved = normalizeSelectionForState(loadLastChatSelection());
  const lastDetail = formatSelectionSummary(lastResolved, { includeEngine: engines.length > 1 || !lastResolved.model });
  return {
    badge: '沿用上次',
    accent: true,
    title: lastDetail ? `新会话默认：沿用上次（${lastDetail}，点击配置）` : '新会话默认：沿用上次选择（点击配置）',
  };
}
function renderDefaultModelSummary() {
  const hasEngines = availableEngines().length > 0;
  const info = formatChatDefaultsSummary();
  const menu = $('default-model-menu');
  if (menu) menu.hidden = !hasEngines;
  const badge = $('account-default-model-badge');
  if (badge) {
    badge.textContent = info.badge;
    badge.classList.toggle('accent', info.accent);
  }
  const btn = $('default-model-btn');
  if (btn) btn.title = info.title;
}
const CTX_RING_CIRCUMFERENCE = 2 * Math.PI * 8.5;
function defaultContextWindow(eng, model) {
  if (eng === 'antigravity') return /claude/i.test(model || '') ? 200000 : 1048576;
  if (eng === 'codex') {
    if (/^gpt-6\.2-sol\b/i.test(model || '')) return 500000;
    if (/^gpt-6\./i.test(model || '')) return 272000;
    return 200000;
  }
  return null;
}
function resolveSessionContext(s) {
  if (!s) return null;
  const eng = activeEngine();
  const liveCtx = liveContextBySession.get(s.id);
  const serverCtx = s.contextUsage && typeof s.contextUsage.used === 'number' ? s.contextUsage : null;
  let picked: any = null;
  if (liveCtx && serverCtx) {
    picked = (liveCtx.updatedAt ?? 0) >= (serverCtx.updatedAt ?? 0) ? liveCtx : serverCtx;
  } else {
    picked = liveCtx || serverCtx;
  }
  if (!picked && rows.length) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const ev = rows[i]?.event;
      if (ev?.type === 'context_compacted' && typeof ev.after?.used === 'number') {
        picked = { used: ev.after.used, window: ev.after.window ?? null, engine: ev.engine ?? eng, compactedAt: rows[i].ts };
        break;
      }
      if (ev?.type === 'turn_end') {
        if (typeof ev.context?.used === 'number') {
          picked = { used: ev.context.used, window: ev.context.window ?? null, engine: ev.engine ?? eng, model: ev.model ?? null };
          break;
        }
        if (ev.engine === 'codex' && ev.usage && (ev.usage.inputTokens || ev.usage.outputTokens)) {
          picked = {
            used: (ev.usage.inputTokens ?? 0) + (ev.usage.outputTokens ?? 0),
            window: null,
            engine: 'codex',
            model: ev.model ?? null,
            estimated: true,
          };
          break;
        }
      }
    }
  }
  if (!picked || typeof picked.used !== 'number') return null;
  const win = (typeof picked.window === 'number' && picked.window > 0)
    ? picked.window
    : defaultContextWindow(picked.engine ?? eng, picked.model ?? s.options?.model);
  return { ...picked, window: win };
}
function positionCtxPopover() {
  const btn = $('ctx-meter-btn');
  const pop = $('ctx-popover');
  if (!btn || !pop || pop.hidden) return;
  const rect = btn.getBoundingClientRect();
  const pw = pop.offsetWidth || 296;
  const ph = pop.offsetHeight || 168;
  const vw = window.innerWidth, vh = window.innerHeight;
  let left = Math.max(10, Math.min(vw - pw - 10, rect.right - pw));
  let top = rect.top - ph - 10;
  if (top < 10) top = Math.min(vh - ph - 10, rect.bottom + 10);
  pop.style.left = Math.round(left) + 'px';
  pop.style.top = Math.round(top) + 'px';
}
function openCtxPopover({ pin = false } = {}) {
  clearTimeout(ctxHoverTimer);
  const btn = $('ctx-meter-btn');
  const pop = $('ctx-popover');
  if (!btn || btn.hidden || !pop) return;
  ctxPopoverOpen = true;
  if (pin) ctxPopoverPinned = true;
  pop.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  renderContextMeter();
  positionCtxPopover();
  scheduleBrowserDockSync(true);
}
function closeCtxPopover(force = false) {
  clearTimeout(ctxHoverTimer);
  if (!force && (ctxPopoverPinned || compactingSessionId)) return;
  ctxPopoverOpen = false;
  ctxPopoverPinned = false;
  const pop = $('ctx-popover');
  const btn = $('ctx-meter-btn');
  if (pop) pop.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
  scheduleBrowserDockSync(true);
}
function scheduleCloseCtxPopover() {
  clearTimeout(ctxHoverTimer);
  if (ctxPopoverPinned || compactingSessionId) return;
  ctxHoverTimer = setTimeout(() => closeCtxPopover(false), 180);
}
function renderContextMeter() {
  const btn = $('ctx-meter-btn');
  const pop = $('ctx-popover');
  if (!btn || !pop) return;
  const s = thread();
  const eng = activeEngine();
  const hasAI = Boolean(eng && eng !== 'mock');
  const show = Boolean(state?.user && tab === 'chat' && hasAI && s);
  btn.hidden = !show;
  if (!show) {
    if (ctxPopoverOpen) closeCtxPopover(true);
    return;
  }
  const ctx = resolveSessionContext(s);
  const hasUsed = Boolean(ctx && typeof ctx.used === 'number');
  const win = ctx?.window ?? null;
  const pct = hasUsed && win > 0 ? Math.min(100, Math.max(0, Math.round((ctx.used / win) * 100))) : null;
  const level = pct == null ? '' : pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : '';
  const isCompacting = Boolean(compactingSessionId === s.id || s.compacting);
  btn.className = 'ctx-ring-btn' + (level ? ' ' + level : '') + (isCompacting ? ' compacting' : '');
  const arc = $('ctx-ring-arc');
  const visualPct = pct == null ? 0 : (ctx.used > 0 ? Math.max(pct, 2) : 0);
  arc.style.strokeDasharray = CTX_RING_CIRCUMFERENCE.toFixed(3);
  arc.style.strokeDashoffset = (CTX_RING_CIRCUMFERENCE * (1 - visualPct / 100)).toFixed(3);
  const usageText = hasUsed
    ? (win ? `已使用 ${formatTokenCount(ctx.used)} / ${formatTokenCount(win)} tokens` : `已使用 ${formatTokenCount(ctx.used)} tokens`)
    : '暂无上下文用量';
  btn.title = pct != null ? `上下文 ${pct}%（${usageText}）` : '上下文用量';
  btn.setAttribute('aria-label', btn.title);

  pop.className = 'ctx-popover' + (level ? ' ' + level : '');
  $('ctx-pop-pct').textContent = pct != null ? pct + '%' : '—';
  $('ctx-pop-fill').style.width = (pct ?? 0) + '%';
  $('ctx-pop-usage').textContent = usageText;
  $('ctx-pop-note').textContent = ctx?.compactedAt
    ? '已压缩历史上下文 · 按最近一次用量计算'
    : hasUsed
      ? '根据最近一次回复的用量计算，不额外请求'
      : '发送一条消息后自动统计当前上下文用量';

  const hasThread = Boolean(s.codexThreadId || s.agySessionId || s.claudeSessionId);
  const compactBtn = $('ctx-compact-btn');
  compactBtn.disabled = !online || busy || isCompacting || Boolean(s.activeTurn) || !hasThread;
  $('ctx-compact-label').textContent = isCompacting ? '正在压缩…' : '压缩上下文';
  compactBtn.title = !hasThread
    ? '发送至少一条 AI 消息后即可压缩上下文'
    : s.activeTurn
      ? '请等待当前回复结束后再压缩'
      : isCompacting
        ? '正在压缩上下文…'
        : '总结当前对话历史以释放上下文窗口';

  const stEl = $('ctx-compact-status');
  const showStatus = compactStatusSessionId === s.id && Boolean(compactStatusText);
  stEl.hidden = !showStatus;
  stEl.textContent = showStatus ? compactStatusText : '';
  stEl.className = 'ctx-compact-status' + (compactStatusKind ? ' ' + compactStatusKind : '');
  if (ctxPopoverOpen && !pop.hidden) positionCtxPopover();
  renderDockContextCard();
}
async function triggerCompactContext() {
  const s = thread();
  if (!s || compactingSessionId || busy || !online || s.activeTurn) return;
  compactingSessionId = s.id;
  sidebarStatus.markRunning(state?.user?.id, s.id);
  compactStatusSessionId = s.id;
  compactStatusKind = '';
  compactStatusText = '正在总结历史并压缩…';
  ctxPopoverPinned = true;
  renderContextMeter();
  if (state?.user) sidebar();
  try {
    const res = await action('compactSession', { sessionId: s.id });
    if (res?.after && typeof res.after.used === 'number') {
      liveContextBySession.set(s.id, {
        used: res.after.used,
        window: res.after.window ?? s.contextUsage?.window ?? null,
        engine: res.engine ?? activeEngine(),
        model: res.after.model ?? s.options?.model ?? null,
        updatedAt: Date.now(),
        compactedAt: Date.now(),
      });
    }
    compactStatusKind = 'ok';
    if (typeof res?.before?.used === 'number' && typeof res?.after?.used === 'number') {
      compactStatusText = `已压缩：${formatTokenCount(res.before.used)} → ${formatTokenCount(res.after.used)}`;
    } else if (typeof res?.after?.used === 'number') {
      compactStatusText = `压缩完成（当前 ${formatTokenCount(res.after.used)}）`;
    } else {
      compactStatusText = '上下文已压缩';
    }
    await refresh();
    if (selected === s.id) void syncHistory({ forceCheck: true });
  } catch (err: any) {
    compactStatusKind = 'error';
    compactStatusText = message(err);
  } finally {
    compactingSessionId = null;
    renderContextMeter();
    if (state?.user) sidebar();
  }
}

function controls() {
  const p = project(), d = p && deviceById(p.deviceId), t = thread()?.activeTurn;
  const localRevoked = isLocal(p) && (p.localMode ?? p.mode) === 'revoked';
  const failedAtt = pendingAttachments.some(a => a.status === 'error');
  const missingSelection = pendingSelectionMissing();
  const inActiveTurn = Boolean(t);
  const isNativeSteer = Boolean(t && t.steerMode === 'native');
  const sendDisabled = busy || failedAtt || !online || !d?.online || d.disabled || !p?.ready ||
    Boolean(missingSelection) || (!localRevoked && p.mode === 'revoked') || (!$('draft').value.trim() && !pendingAttachments.length);

  $('send').hidden = false;
  $('send').classList.toggle('steer-mode', inActiveTurn);
  const sendIconUse = $('send').querySelector('use');
  if (sendIconUse) sendIconUse.setAttribute('href', inActiveTurn ? '#i-steer' : '#i-up');
  $('send').disabled = sendDisabled || creatingDrafts.has(keyFor() ?? '');
  const sendLabel = missingSelection
    ? missingSelection.message
    : failedAtt
      ? '有附件上传失败，请重试或改为仅传路径'
      : inActiveTurn
        ? (isNativeSteer ? '实时引导当前回复 (Enter)' : '中断并插队发送 (Enter)')
        : '发送消息 (Enter)';
  $('send').title = sendLabel;
  $('send').setAttribute('aria-label', inActiveTurn ? (isNativeSteer ? '实时引导当前回复' : '中断并插队发送') : (missingSelection ? missingSelection.message : '发送消息'));

  const queueBtn = $('queue-send');
  if (queueBtn) {
    queueBtn.hidden = !inActiveTurn;
    queueBtn.disabled = sendDisabled;
    queueBtn.title = missingSelection
      ? missingSelection.message
      : failedAtt
        ? '有附件上传失败，请重试或改为仅传路径'
        : '加入待发队列，等当前回复完成后发送 (Alt + Enter)';
  }

  $('stop').hidden = !t;
  $('stop').disabled = busy || !online || Boolean(t?.cancelRequested);
  const stopLabel = t?.queued ? '取消排队' : '停止生成';
  $('stop').title = stopLabel;
  $('stop').setAttribute('aria-label', stopLabel);
  $('draft').readOnly = busy;

  const hintEl = $('input-hint');
  if (hintEl) {
    const hintKey = inActiveTurn ? (isNativeSteer ? 'steer-native' : 'steer-interrupt') : 'idle';
    if (hintEl.dataset.mode !== hintKey) {
      hintEl.dataset.mode = hintKey;
      const parts = hintKey === 'steer-native'
        ? ['Enter 实时引导', 'Alt + Enter 排队', 'Shift + Enter 换行']
        : hintKey === 'steer-interrupt'
          ? ['Enter 中断并插队', 'Alt + Enter 排队', 'Shift + Enter 换行']
          : ['Enter 发送', 'Shift + Enter 换行', '支持粘贴或拖入文件/图片'];
      const nodes: any[] = [];
      parts.forEach((part, idx) => {
        if (idx > 0) nodes.push(element('span', '·'));
        nodes.push(document.createTextNode(part));
      });
      hintEl.replaceChildren(...nodes);
    }
  }
  $('attach-file').disabled = busy || !online || pendingAttachments.length >= 16;
  $('context').disabled = busy || (!p && !(state.workspacePicker && !selected) && !selectableProjects().length);
  $('choose-workspace').disabled = busy || !online;
  $('rename-session').disabled = busy || !online || !selected;
  $('delete-session').disabled = busy || !online || !selected || Boolean(t);
  $('logout').disabled = busy;
  $('change-password').disabled = busy;
  $('cancel-password').disabled = busy;
  $('save-password').disabled = busy;
  $('save-password').textContent = busy ? '正在保存…' : '保存密码';
  $('password-dialog').querySelector('.dialog-close').disabled = busy;
  $('allow-send').disabled = $('consent-mode').disabled = busy;
  $('cancel-consent').disabled = busy;
  $('apply').disabled = busy;
}

function remoteScopeText(s, p, d) {
  if (!s || !d || isLocal(p)) return '';
  return '此会话只会操作「' + deviceName(d) + '」上的项目。';
}
function hideRemoteToast(immediate = false) {
  if (remoteToastTimer) { clearTimeout(remoteToastTimer); remoteToastTimer = null; }
  if (remoteToastHideTimer) { clearTimeout(remoteToastHideTimer); remoteToastHideTimer = null; }
  const toast = $('remote-toast');
  if (!toast) return;
  toast.classList.remove('show');
  if (immediate) {
    toast.hidden = true;
  } else if (!toast.hidden) {
    remoteToastHideTimer = setTimeout(() => {
      remoteToastHideTimer = null;
      toast.hidden = true;
    }, 300);
  }
}
function showRemoteToast(text) {
  hideRemoteToast(true);
  const toast = $('remote-toast');
  if (!toast || !text) return;
  $('remote-toast-text').textContent = text;
  toast.hidden = false;
  void toast.offsetHeight;
  toast.classList.add('show');
  remoteToastTimer = setTimeout(() => {
    remoteToastTimer = null;
    hideRemoteToast(false);
  }, 3000);
}

function renderNotice(s, p, d) {
  let notice = '';
  const other = Boolean(s && d && !isLocal(p));
  const scopeText = remoteScopeText(s, p, d);
  const hasLocalUnknown = Boolean(isLocal(p) && (p.unknownCount ?? 0) > 0);
  if (!online) notice = '暂时无法同步服务端状态，正在重试。草稿已保留。';
  if (hasLocalUnknown) notice += (notice ? ' ' : '') + `本项目有 ${p.unknownCount} 条结果未知的任务阻塞新操作，请先在本地核对。`;
  else if (online && isLocal(p) && p.localUnavailable) notice += '本机项目目录已无法访问。';
  else if (online && d && !d.online && !connecting(d)) notice += '执行设备' + (d.disabled ? '已停用。' : '已离线。') + (s ? '仍可查看会话历史。' : '');
  else if (online && p && !p.ready && (s || !isLocal(p))) notice += '项目正在连接…';
  else if (online && other && p?.mode === 'revoked') notice += '请在该设备上授权。';
  else if (online && isLocal(p) && p.localMode && p.localMode !== p.mode) notice += '正在同步项目权限…';
  if (s && historyProblem) notice += (notice ? ' ' : '') + '会话记录暂时无法同步，稍后会自动重试。';
  $('notice').textContent = notice;
  $('notice-bar').hidden = !notice;
  $('review-banner-btn').hidden = !hasLocalUnknown;
  $('notice-bar').className = '';
  if (tab === 'chat' && online && scopeText && !notice) {
    const toastKey = s.id + ':' + d.id;
    if (remoteToastShownFor !== toastKey) {
      remoteToastShownFor = toastKey;
      showRemoteToast(scopeText);
    }
  } else {
    hideRemoteToast(true);
    if (tab !== 'chat' || !scopeText) remoteToastShownFor = null;
  }
}

function versionMeta() {
  const primary = native ? (state?.clientVersion || state?.appVersion) : (state?.appVersion || null);
  const shortUi = state?.uiVersion ? String(state.uiVersion).slice(0, 7) : '';
  const badge = primary ? 'v' + primary : (shortUi ? '#' + shortUi : '');
  const parts: any[] = [];
  if (native) {
    if (state?.clientVersion) parts.push('客户端 v' + state.clientVersion);
    if (state?.appVersion && state.appVersion !== state.clientVersion) parts.push('服务端 v' + state.appVersion);
    else if (!state?.clientVersion && state?.appVersion) parts.push('服务端 v' + state.appVersion);
  } else {
    if (state?.appVersion) parts.push('v' + state.appVersion);
    if (shortUi) parts.push('UI ' + shortUi);
  }
  const detail = parts.join(' · ');
  return { badge, detail };
}

function render() {
  if (!state?.user) return;
  const s = thread(), p = project(), d = p ? deviceById(p.deviceId) : deviceById(state.deviceId);
  const canStart = Boolean(native || selectableProjects().length);
  const webEmpty = !s && !canStart, home = !s;
  const eng = activeEngine();
  const hasAI = Boolean(eng && eng !== 'mock');
  const engine = engineLabel(eng);
  $('signin').hidden = true; $('app').hidden = false;
  $('account').textContent = state.user.username;
  $('avatar').textContent = [...state.user.username][0] || 'A';
  const ver = versionMeta();
  $('app-version').textContent = ver.badge;
  $('app-version').hidden = !ver.badge;
  $('app-version').title = ver.detail || ver.badge;
  $('account-menu').title = ver.detail ? `${state.user.username}（${ver.detail}）` : state.user.username;
  let serverHost = '';
  if (native && state.serverUrl) {
    try { serverHost = new URL(state.serverUrl).host; } catch { serverHost = state.serverUrl; }
    try { localStorage.setItem('anywhere-server-url', state.serverUrl); } catch {}
  }
  $('signed-user').textContent = [state.user.username, state.localName || '网页端', serverHost, ver.detail || ver.badge].filter(Boolean).join(' · ');
  $('device-count').textContent = online ? state.devices.filter(d => d.online).length + ' 在线' : '';
  $('settings-project').hidden = !state.workspacePicker && !mine().length;
  $('admin-nav').hidden = !state.user.isAdmin;
  $('new-chat').hidden = !canStart;
  $('chat').hidden = tab !== 'chat'; $('management').hidden = tab !== 'admin';
  $('crumb-project').textContent = tab === 'chat' && p && !webEmpty ? p.label : '工作区';
  const canEditTopbarTitle = Boolean(tab === 'chat' && s && online && !busy);
  if (inlineRename?.source === 'topbar' && (tab !== 'chat' || selected !== inlineRename.sessionId || !online)) {
    finishInlineRename({ commit: false });
  }
  const topbarTitleText = tab === 'admin' ? '系统管理' : s?.title || (webEmpty ? '会话' : '新对话');
  const titleEl = $('session-title');
  if (inlineRename?.source !== 'topbar') {
    titleEl.hidden = false;
    titleEl.textContent = topbarTitleText;
  }
  titleEl.classList.toggle('editable', canEditTopbarTitle);
  titleEl.title = canEditTopbarTitle ? `${topbarTitleText}（双击重命名）` : topbarTitleText;
  $('session-actions').hidden = tab !== 'chat' || !s;
  $('target').textContent = d ? d.id === state.deviceId ? '本机' : d.name : '我的设备';
  $('presence').textContent = d ? status(d) : '';
  $('status-dot').className = 'dot ' + (d?.online && online ? 'online' : 'offline');
  $('status-dot').hidden = !d;
  $('device-status').title = d ? deviceName(d) + ' · ' + status(d) : '我的设备';
  $('device-status').setAttribute('aria-label', $('device-status').title);
  const tbSub = $('titlebar-subtitle');
  if (tbSub) {
    const subText = p ? `${p.label} · ${deviceName(d)}` : (d ? deviceName(d) : '');
    tbSub.textContent = subText;
    tbSub.hidden = !subText;
  }
  renderNotice(s, p, d);
  $('chat').classList.toggle('home', home);
  $('welcome').hidden = !home; $('welcome-title').textContent = webEmpty ? '从桌面开启对话' : '从哪里开始？';
  $('timeline').hidden = home; $('compose').hidden = webEmpty;
  $('web-empty').hidden = !webEmpty;
  $('web-devices').textContent = state.user.isAdmin ? '系统管理' : '查看设备';
  $('input-hint').hidden = home;
  const fullProjectLabel = p ? (isLocal(p) ? p.label : p.label + ' · ' + (deviceById(p.deviceId)?.name ?? '远程')) : '选择项目文件夹';
  $('project-label').textContent = s && p ? modes[p.localMode ?? p.mode]?.[0] ?? '项目权限' : fullProjectLabel;
  $('context').querySelector('use').setAttribute('href', s ? '#i-lock' : '#i-folder');
  $('context').title = !s ? (p ? `目标项目：${fullProjectLabel}（点击切换）` : '选择本机或在线远程设备项目') : p ? '查看「' + p.label + '」项目与权限' : '暂无可用项目';
  $('engine-name').textContent = engine; $('recipient').textContent = hasAI ? '发给 ' + engine : '发给 AI';
  $('draft').placeholder = home ? '描述任务，或问问项目里的代码…' : (s?.activeTurn ? '执行中可继续输入，按 Enter 加入待发队列…' : '继续对话…');
  $('working').hidden = !s?.activeTurn;
  $('working').className = s?.activeTurn?.queued && !s.activeTurn.cancelRequested ? 'working queued' : 'working';
  $('working').lastElementChild.textContent = formatWorkingStatus(s?.activeTurn, engine);
  if (!s?.activeTurn && (live.text || live.thinking)) clearLive();
  renderModelControls();
  renderQueuedMessages();
  controls(); sidebar();
  renderQuotaSummary();
  updatePwaInstallUI();
  renderUpdateUI();
  renderBrowserSummary();
  renderPluginsSummary();
  renderDefaultModelSummary();
  renderBrowserDockUI();
  renderAttentionUI();
  renderStatusBar();
  if ($('devices-dialog').open) renderDevices();
  if ($('search-dialog').open) searchResults();
  if ($('quota-dialog').open) renderQuotaDialog();
  if (online && !quotaAutoLoaded && availableEngines().length) {
    quotaAutoLoaded = true;
    void fetchQuota(false);
  }
  if (tab === 'admin') { renderAdminTabs(); renderUsers(); renderFleet(); renderUsage(); }
  updateHistoryUI();
  ensureStream();
}

function renderHistoryRows(events, next) {
  renderThread(events, next, {
    sessionId: selected,
    isWeb: !native,
    liveToolOutput: live.toolOutput,
    hasActiveTurn: Boolean(thread()?.activeTurn),
    questionDrafts,
    questionMeta,
    workspaceRoot: currentWorkspaceRoot(),
    disclosureState: disclosureStateFor(selected),
  });
  hydrateDeferredMedia(events);
}

function drawHistory(next, fromStart = false, { force = false, scrollToBottom = false } = {}) {
  const selection = document.getSelection(), events = $('events'), view = $('timeline');
  const hasEventsSelection = Boolean(selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(events));
  if (!force && native && (selectingEvents || (document.activeElement !== $('draft') && hasEventsSelection))) return false;
  if (force && !selectingEvents && hasEventsSelection) {
    try { selection?.removeAllRanges(); } catch {}
  }
  const activeEl = document.activeElement;
  let focusRestore: any = null;
  const activeInput: any = activeEl;
  if (activeInput?.classList?.contains('q-other-input') && events.contains(activeInput)) {
    const qCard: any = activeInput.closest('.ai-question-card');
    if (qCard?.dataset.questionId && activeInput.dataset.qid) {
      focusRestore = {
        questionId: qCard.dataset.questionId,
        qid: activeInput.dataset.qid,
        start: activeInput.selectionStart,
        end: activeInput.selectionEnd,
      };
    }
  }
  const shouldPin = fromStart || scrollToBottom;
  const shouldFollow = shouldPin || timelineScroller.isFollowing() || timelineScroller.hasPendingScrollBottom() || pendingScrollBottom;
  renderHistoryRows(events, next);
  if (focusRestore) {
    const targetInput = events.querySelector(
      `.ai-question-card[data-question-id="${CSS.escape(focusRestore.questionId)}"] .q-other-input[data-qid="${CSS.escape(focusRestore.qid)}"]`
    );
    if (targetInput && !targetInput.disabled) {
      targetInput.focus({ preventScroll: true });
      if (typeof focusRestore.start === 'number' && typeof focusRestore.end === 'number') {
        try { targetInput.setSelectionRange(focusRestore.start, focusRestore.end); } catch {}
      }
    }
  }
  if (!$('thread-search-bar').hidden && $('thread-search-input').value.trim()) {
    threadSearch.match($('thread-search-input').value, true);
  } else if (shouldPin) scrollTimelineToBottom(view, { pin: true });
  else if (shouldFollow) scrollTimelineToBottom(view);
  updateScrollBottomBtn({ hasNew: !shouldFollow });
  return true;
}
$('events').addEventListener('pointerdown', () => { selectingEvents = true; });
window.addEventListener('pointerup', () => {
  if (!selectingEvents) return;
  selectingEvents = false;
  if (historyDirty) historyDirty = !drawHistory(effectiveRows());
});
$('draft').addEventListener('focus', () => {
  if (historyDirty) historyDirty = !drawHistory(effectiveRows(), false, { force: true });
});
document.addEventListener('selectionchange', () => {
  if (historyDirty) historyDirty = !drawHistory(effectiveRows());
});

function validateServerPage(page, target) {
  if (
    !page ||
    page.sessionId !== target.id ||
    page.workspaceId !== target.workspaceId ||
    typeof page.historyEpoch !== 'string' ||
    !Array.isArray(page.events) ||
    !page.events.every(isValidEventRow)
  ) {
    throw Error('INVALID_HISTORY_PAGE');
  }
}
function applyHistoryState(nextState, target, { fromStart = false, persist = true } = {}) {
  const prevSeq = seq;
  const newlyAdded = nextState.events.filter(r => r.seq > prevSeq);
  const hasNewUserMsg = newlyAdded.some(r => r.event?.type === 'user_message');
  if (!target.activeTurn || newlyAdded.some(r => r.event?.type === 'assistant_text' || r.event?.type === 'turn_end' || r.event?.type === 'question_prompt' || r.event?.type === 'question_answer')) {
    if (live.text || live.thinking) {
      live.text = '';
      live.thinking = '';
      drawLiveStream(target.id);
    }
  }
  for (const r of newlyAdded) {
    if (r.event?.type === 'tool_call' && r.event.status !== 'running') live.toolOutput.delete(r.event.id);
    if (r.event?.type === 'question_answer' && r.event.id) questionDrafts.delete(r.event.id);
  }
  rows = nextState.events;
  epoch = nextState.historyEpoch;
  seq = nextState.throughSeq;
  firstSeq = nextState.firstSeq;
  hasOlder = nextState.hasOlder;
  historySource = 'server';
  historyStatus = 'ready';
  historyErrorText = '';
  historySyncSlow = false;
  historyProblem = false;
  target.historyEpoch = epoch;
  if (target.lastSeq < seq) target.lastSeq = seq;
  reconcileOptimisticWithRows(target.id, rows);
  clearSlowLoadTimer();
  updateHistoryUI();
  historyDirty = !drawHistory(effectiveRows(target.id, rows), fromStart, { force: hasNewUserMsg });
  ensureStream();
  if (persist) persistCurrentSession(target);
  fillShortTimeline();
}
async function syncHistory({ forceCheck = false, manualRetry = false } = {}) {
  const target = thread(), stamp = generation;
  if (!target || tab !== 'chat') return;
  if (historySyncPromise && historySyncGen === stamp) {
    if (forceCheck || manualRetry) pendingForceHistorySync = true;
    if (!manualRetry) return historySyncPromise;
    await historySyncPromise;
    if (generation !== stamp || tab !== 'chat' || selected !== target.id) return;
  }
  const alreadySynced =
    !forceCheck &&
    !manualRetry &&
    !historyProblem &&
    historySource === 'server' &&
    historyStatus === 'ready' &&
    target.lastSeq === seq &&
    target.historyEpoch === epoch;
  if (alreadySynced) { ensureStream(); return; }

  let run: Promise<any>;
  run = (async () => {
    const userId = state?.user?.id;
    // Step 1: Hydrate from IndexedDB asynchronously if we have no in-memory rows yet.
    if (historySource === 'none' && !rows.length && userId != null && (target.lastSeq > 0 || forceCheck)) {
      historyStatus = 'loading';
      historyErrorText = '';
      $('history-loading-text').textContent = '正在加载会话记录…';
      updateHistoryUI();
      const cached = await sessionCache.get(userId, target.id);
      if (generation !== stamp || tab !== 'chat' || selected !== target.id) return;
      if (
        cached &&
        cached.workspaceId === target.workspaceId &&
        cached.events?.length &&
        cached.historyEpoch === target.historyEpoch &&
        cached.throughSeq <= (target.lastSeq ?? 0)
      ) {
        rows = cached.events;
        epoch = cached.historyEpoch;
        firstSeq = cached.firstSeq;
        seq = cached.throughSeq;
        hasOlder = Boolean(cached.hasOlder ?? (firstSeq > 1));
        historySource = 'cache';
        historyStatus = 'syncing';
        historySyncSlow = false;
        historyDirty = !drawHistory(effectiveRows(target.id, rows), true);
        updateHistoryUI();
      }
    }

    const plan = decideSyncPlan(currentHistoryRecord(target), target);
    const needsServerCheck = forceCheck || manualRetry || historyProblem || historySource !== 'server' || plan.action !== 'up_to_date';
    if (!needsServerCheck) {
      historyStatus = 'ready';
      updateHistoryUI();
      ensureStream();
      return;
    }
    if (!online && !manualRetry) {
      if (rows.length) {
        historyStatus = 'ready';
      } else {
        historyStatus = 'error';
        historyErrorText = '当前离线且本地无缓存记录，网络恢复后会自动加载。';
      }
      updateHistoryUI();
      return;
    }

    const hadRows = rows.length > 0;
    historyStatus = hadRows ? 'syncing' : 'loading';
    historyErrorText = '';
    historySyncSlow = false;
    clearSlowLoadTimer();
    if (!hadRows) {
      $('history-loading-text').textContent = '正在加载会话记录…';
      slowLoadTimer = setTimeout(() => {
        if (generation === stamp && historyStatus === 'loading' && !rows.length) {
          $('history-loading-text').textContent = '网络响应较慢，仍在加载会话记录…';
        }
      }, 5000);
    } else {
      slowLoadTimer = setTimeout(() => {
        if (generation === stamp && historyStatus === 'syncing' && rows.length) {
          historySyncSlow = true;
          updateHistoryUI();
        }
      }, 5000);
    }
    updateHistoryUI();

    if (historyAbort) { try { historyAbort.abort(); } catch {} }
    const ac = new AbortController();
    historyAbort = ac;

    const fetchAndApplyTail = async () => {
      const beforeSeq = Math.max((target.lastSeq ?? 0) + 1, 2147483647);
      const page = await action('historyBefore', { sessionId: target.id, beforeSeq }, { signal: ac.signal });
      if (generation !== stamp || tab !== 'chat' || selected !== target.id) return;
      validateServerPage(page, target);
      const merged = mergeServerTail(currentHistoryRecord(target), page);
      applyHistoryState(merged, target, { fromStart: !hadRows || merged.replaced, persist: merged.events.length > 0 });
      if (!merged.events.length && userId != null) void sessionCache.delete(userId, target.id);
    };

    try {
      if (plan.action === 'empty' && !forceCheck && !manualRetry) {
        if (plan.invalidateCache && userId != null) void sessionCache.delete(userId, target.id);
        applyHistoryState({
          sessionId: target.id, workspaceId: target.workspaceId, historyEpoch: target.historyEpoch,
          events: [], firstSeq: 0, throughSeq: 0, hasOlder: false,
        }, target, { fromStart: true, persist: false });
      } else if (plan.action === 'tail' || plan.action === 'tail_merge') {
        await fetchAndApplyTail();
      } else {
        // plan is 'incremental', 'up_to_date' (confirming cache/fresh open), or 'empty' with forceCheck.
        let cursor = plan.action === 'empty' ? 0 : seq;
        let working = currentHistoryRecord(target);
        let fellBackToTail = false;
        let rounds = 0;
        while (rounds++ < 6) {
          let page;
          try {
            page = await action('history', { sessionId: target.id, afterSeq: cursor }, { signal: ac.signal });
          } catch (err: any) {
            if (String(err?.message).includes('INVALID_CURSOR')) {
              await fetchAndApplyTail();
              fellBackToTail = true;
              break;
            }
            throw err;
          }
          if (generation !== stamp || tab !== 'chat' || selected !== target.id) return;
          validateServerPage(page, target);
          const merged = mergeIncrementalPage(working, page);
          if (merged.status === 'resync_needed' || merged.status === 'gap') {
            await fetchAndApplyTail();
            fellBackToTail = true;
            break;
          }
          working = merged.state;
          cursor = working?.throughSeq ?? cursor;
          if (!page.more) break;
          if (rounds >= 6) {
            await fetchAndApplyTail();
            fellBackToTail = true;
            break;
          }
        }
        if (!fellBackToTail && working && generation === stamp && tab === 'chat' && selected === target.id) {
          applyHistoryState(working, target, { fromStart: !hadRows, persist: working.events.length > 0 });
          if (!working.events.length && userId != null) void sessionCache.delete(userId, target.id);
        }
      }
    } catch (error: any) {
      if (generation !== stamp || tab !== 'chat' || selected !== target.id) return;
      if (error.message === 'REQUEST_ABORTED') return;
      if (error.message.includes('LOGIN_REQUIRED')) { loginView(); return; }
      clearSlowLoadTimer();
      historySyncSlow = false;
      historyProblem = true;
      historyErrorText = message(error) || '会话记录加载失败，请稍后重试。';
      historyStatus = rows.length ? 'ready' : 'error';
      updateHistoryUI();
      console.warn('会话记录同步失败', error.message === 'INVALID_HISTORY_PAGE' ? 'INVALID_HISTORY_PAGE' : error.name);
    } finally {
      if (historyAbort === ac) historyAbort = null;
      clearSlowLoadTimer();
    }
    if (generation === stamp && tab === 'chat' && selected === target.id) {
      const p = project();
      renderNotice(target, p, deviceById(p?.deviceId ?? state.deviceId));
    }
  })();
  historySyncGen = stamp;
  historySyncPromise = run.finally(() => {
    if (historySyncPromise === run) {
      historySyncPromise = null;
      historySyncGen = 0;
      if (pendingForceHistorySync && generation === stamp && tab === 'chat' && selected === target.id) {
        pendingForceHistorySync = false;
        void syncHistory({ forceCheck: true });
      }
    }
  });
  return historySyncPromise;
}

function fillShortTimeline() {
  const view = $('timeline');
  if (hasOlder && !historyDirty && timelineScroller.isFollowing() && isTimelineVisible(view)
      && view.clientHeight > 0 && view.scrollHeight <= view.clientHeight + 1) {
    void loadOlderHistory({ fill: true });
  }
}

async function loadOlderHistory({ fill = false } = {}) {
  const target = thread(), stamp = generation, view = $('timeline');
  if (!target || !hasOlder || firstSeq <= 1 || loadingOlder || !online) return;
  loadingOlder = true;
  if (!fill) timelineScroller.unpin();
  updateOlderUI();
  const startSeq = firstSeq;
  try {
    // A byte-limited page can fit entirely inside the existing collapsed turn.
    // Keep fetching until there's room to scroll, with a bounded request budget.
    const maxPages = fill ? 8 : 16;
    for (let i = 0; i < maxPages; i++) {
      const beforeSeq = firstSeq;
      const page = await action('historyBefore', { sessionId: target.id, beforeSeq });
      if (generation !== stamp || tab !== 'chat' || selected !== target.id || firstSeq !== beforeSeq) return;
      validateServerPage(page, target);
      const merged = mergeOlderPage(currentHistoryRecord(target), page);
      if (merged.status === 'resync_needed') {
        resetHistory();
        await syncHistory({ forceCheck: true });
        return;
      }
      if (merged.status === 'exhausted') {
        hasOlder = false;
        break;
      }
      if (!merged.state || merged.state.firstSeq >= beforeSeq) break;

      const prevHeight = view.scrollHeight;
      const prevTop = view.scrollTop;
      rows = merged.state.events;
      firstSeq = merged.state.firstSeq;
      seq = merged.state.throughSeq;
      hasOlder = merged.state.hasOlder;
      updateOlderUI();
      renderHistoryRows($('events'), effectiveRows(target.id, rows));
      if (timelineScroller.isFollowing()) {
        scrollTimelineToBottom(view);
      } else {
        view.scrollTop = prevTop + (view.scrollHeight - prevHeight);
        timelineScroller.syncPosition();
        updateScrollBottomBtn();
      }
      if (!hasOlder || !online || !isTimelineVisible(view) || view.clientHeight <= 0) break;
      if (timelineScroller.isFollowing()) {
        if (!fill || view.scrollHeight > view.clientHeight + 1) break;
      } else if (view.scrollTop >= view.clientHeight) break;
    }
  } catch (error: any) {
    if (generation === stamp && String(error.message).includes('LOGIN_REQUIRED')) { loginView(); return; }
  } finally {
    if (generation === stamp) {
      loadingOlder = false;
      updateHistoryUI();
      if (firstSeq < startSeq) schedulePersistCurrentSession(0);
    }
  }
}

async function sync({ forceAdmin = false } = {}) {
  const version = generation;
  let latest;
  try { latest = await action('state'); }
  catch (error: any) {
    if (version !== generation) return;
    if (error.message.includes('LOGIN_REQUIRED')) { loginView(); return; }
    syncFailures++;
    if (state) {
      if (syncFailures >= 3) { online = false; stopStream(); render(); }
    } else if (restoring) {
      online = false; stopStream();
      loginView(undefined, restoring === 'connecting' ? restoring : 'waiting',
        message(error) === error.message ? '暂时无法同步登录状态。' : message(error));
    }
    return;
  }
  if (version !== generation) return;
  if (!latest.user) {
    loginView(latest.localName, latest.restoring && (restoring === 'connecting' ? restoring : 'waiting'),
      latest.connectionError && errors[latest.connectionError], latest.serverUrl);
    return;
  }
  if (!native && latest.uiVersion) {
    if (knownUiVersion && knownUiVersion !== latest.uiVersion && !$('draft').value.trim()) {
      location.reload();
      return;
    }
    knownUiVersion = latest.uiVersion;
  }
  restoring = false; syncFailures = 0; connectState.clear();
  const first = !state || state.user.id !== latest.user.id;
  if (first && state) loginView();
  state = latest; online = true;
  applyPendingRenameTitles(state.sessions);
  syncQueueDeadlines(state.sessions);
  const sessionIdKey = state.user.id + ':' + state.sessions.map(s => s.id).sort().join(',');
  if (sessionIdKey !== prunedSessionsKey) {
    prunedSessionsKey = sessionIdKey;
    void sessionCache.pruneMissing(state.user.id, new Set(state.sessions.map(s => s.id)));
  }
  if (first) localConnectUntil = native ? Date.now() + 12000 : 0;
  if (deviceById(state.deviceId)?.online) localConnectUntil = 0;
  const projects = selectableProjects();
  if (!projects.some(p => p.id === projectId)) {
    projectId = projects[0]?.id;
    if (!selected) select(null);
  }
  if (first || (selected && !thread())) {
    if (first && !native && state.user.isAdmin && new URLSearchParams(location.search).get('view') === 'devices') tab = 'admin';
    select(!native ? state.sessions[0]?.id ?? null : null, { resetPending: first });
  }
  sidebarStatus.syncSessions(state.user.id, state.sessions, {
    viewingSessionId: tab === 'chat' ? selected : null,
    compactingSessionId,
  });
  observeSessionTransitions();
  render();
  if (first && native && !narrow.matches) $('draft').focus({ preventScroll: true });
  if (tab === 'chat') void syncHistory();
  else if (state.user.isAdmin) {
    renderAdminTabs();
    const stamp = generation;
    const now = Date.now();
    const needDevices = adminTab === 'devices' && (forceAdmin || !fleet.length || now - lastAdminDevicesSyncAt >= ADMIN_POLL_MS);
    const needUsers = adminTab === 'users' && (forceAdmin || !adminUsers.length || now - lastAdminUsersSyncAt >= ADMIN_POLL_MS);
    const needUsage = adminTab === 'usage' && (forceAdmin || !adminUsage || now - lastUsageSyncAt >= ADMIN_POLL_MS);
    if (needDevices || needUsers || needUsage) {
      try {
        const [list, users, usageRes] = await Promise.all([
          needDevices ? action('admin') : Promise.resolve(null),
          needUsers ? action('adminUsers') : Promise.resolve(null),
          needUsage ? action('adminUsage', { range: usageRange }).catch(() => null) : Promise.resolve(null),
        ]);
        if (stamp !== generation || tab !== 'admin') return;
        const doneAt = Date.now();
        if (list) { fleet = list; lastAdminDevicesSyncAt = doneAt; }
        if (users) { adminUsers = users; lastAdminUsersSyncAt = doneAt; }
        if (usageRes) { adminUsage = usageRes; lastUsageSyncAt = doneAt; }
        renderUsers(); renderFleet(); renderUsage(); $('fleet-error').hidden = true;
      } catch (error: any) {
        if (stamp !== generation || tab !== 'admin') return;
        if (error.message.includes('LOGIN_REQUIRED')) { loginView(); return; }
        $('fleet-error').hidden = false;
      }
    }
  }
}
function desiredPollIntervalMs() {
  if (restoring || !state || !online) return POLL_FAST_MS;
  if (localConnectUntil && Date.now() < localConnectUntil) return POLL_FAST_MS;
  if (state.sessions?.some(s => s.activeTurn || s.compacting)) return POLL_FAST_MS;
  return POLL_IDLE_MS;
}
function scheduleNextPoll() {
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  if (document.hidden) return;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (!busy && (restoring || (state && !document.hidden))) {
      void refresh(false);
    } else {
      scheduleNextPoll();
    }
  }, desiredPollIntervalMs());
}
async function refresh(force = false) {
  if (polling) { await polling; if (force) return refresh(true); return; }
  polling = sync({ forceAdmin: force })
    .catch(error => console.error('界面同步失败', error.name))
    .finally(() => {
      polling = null;
      scheduleNextPoll();
    });
  return polling;
}
async function perform(fn, { refreshState = true } = {}) {
  if (busy) return;
  busy = true; render(); notify();
  $('login-error').textContent = ''; $('login-submit').disabled = $('forget-login').disabled = true;
  try {
    await fn();
    if (refreshState) await refresh(true);
  } catch (error: any) {
    const field = activeDialog()?.querySelector('.dialog-error');
    if (!state) $('login-error').textContent = message(error);
    else if (field) field.textContent = message(error);
    else notify(message(error));
  } finally {
    busy = false; $('login-submit').disabled = $('forget-login').disabled = false; render();
  }
}

function openProject(fromAccount = false) {
  if (busy || !state) return;
  projectSource = fromAccount ? 'settings' : 'context';
  const bound = Boolean(thread() && !fromAccount);
  const available = fromAccount ? mine() : selectableProjects();
  if (bound ? !project() : !state.workspacePicker && !available.length) return;
  showDialog('project-dialog');
  projectChoices(bound, bound ? thread().workspaceId : projectId);
}
function projectChoices(bound, preferred) {
  const modalProjects = bound ? [project()].filter(Boolean) : projectSource === 'settings' ? mine() : selectableProjects();
  const initial = modalProjects.find(p => p.id === preferred) ?? modalProjects[0];
  const optionLabel = p => isLocal(p) ? p.label : `${p.label} · ${deviceById(p.deviceId)?.name ?? '远程设备'}（${modes[p.mode]?.[0] ?? '已授权'}）`;
  $('project').replaceChildren(...modalProjects.map(p => new Option(optionLabel(p), p.id)));
  $('project').value = initial?.id ?? '';
  $('project').disabled = modalProjects.length < 2;
  $('project-caption').textContent = bound ? '会话绑定项目' : projectSource === 'settings' ? '本机项目' : '对话目标项目（本机或在线远程设备）';
  $('choose-workspace').hidden = bound || !native || !state.workspacePicker;
  showProject(initial?.id);
}
async function chooseProject() {
  const picked = await action('chooseWorkspace');
  if (!picked) return;
  const index = state.projects.findIndex(p => p.id === picked.id);
  if (index < 0) state.projects.push(picked);
  else state.projects[index] = { ...state.projects[index], ...picked };
  if (!selected && projectSource === 'context') {
    projectId = picked.id;
    select(null);
  }
  projectChoices(false, picked.id);
}
function showProject(id) {
  const p = projectById(id), d = deviceById(p?.deviceId), usable = canUseProject(p);
  $('project-identity').textContent = p ? deviceName(d) + ' · ' + status(d) : '';
  $('project-path').textContent = p?.localPath ?? '';
  $('project-path').hidden = !p?.localPath;
  $('grant').hidden = !usable; $('remote-mode').hidden = !p || usable;
  $('remote-mode').textContent = isLocal(p) ? '本机项目目录已无法访问。' : '当前权限 · ' + (modes[p?.mode]?.[0] ?? '未知') + '。请在执行设备上更改。';
  const allowed = p?.localModes ?? Object.keys(modes);
  $('mode').replaceChildren(...allowed.map(m => new Option(modes[m][0], m)));
  $('mode').value = p?.localMode ?? p?.mode ?? 'revoked';
  const hasUnknown = Boolean(isLocal(p) && (p.unknownCount ?? 0) > 0);
  $('project-unknown-box').hidden = !hasUnknown;
  if (hasUnknown) $('project-unknown-text').textContent = `存在 ${p.unknownCount} 条结果未知的任务，需核对后才能继续操作本项目。`;
  $('remove-workspace').hidden = !(isLocal(p) && p.canRemove && !thread());
  updateMode();
  resetMemoryEditor('project');
  const showMem = Boolean(p);
  $('project-memory-section').hidden = !showMem;
  if (showMem) void loadMemoryPanel('workspace', p.id);
}
function memoryPanelEls(prefix) {
  return {
    quota: $(`${prefix}-memory-quota`),
    clear: $(`${prefix}-memory-clear`),
    list: $(`${prefix}-memory-list`),
    key: $(`${prefix}-memory-key`),
    content: $(`${prefix}-memory-content`),
    status: $(`${prefix}-memory-status`),
    cancel: $(`${prefix}-memory-cancel`),
    save: $(`${prefix}-memory-save`),
  };
}
function resetMemoryEditor(prefix) {
  const el = memoryPanelEls(prefix);
  el.key.value = '';
  el.key.readOnly = false;
  el.content.value = '';
  el.status.textContent = '';
  el.cancel.hidden = true;
  el.save.textContent = prefix === 'user' ? '保存偏好' : '保存记忆';
}
function renderMemoryPanel(scope, workspaceId, data) {
  const prefix = scope === 'user' ? 'user' : 'project';
  const el = memoryPanelEls(prefix);
  const limits = data.limits ?? (scope === 'user' ? { maxItems: 10, maxTotalBytes: 2048 } : { maxItems: 30, maxTotalBytes: 8192 });
  el.quota.textContent = `${data.count}/${limits.maxItems} 条 · ${fmtSize(data.usedBytes)} / ${fmtSize(limits.maxTotalBytes)}`;
  el.clear.hidden = !data.items.length;
  if (!data.items.length) {
    el.list.replaceChildren(element('p', scope === 'user' ? '暂无全局偏好。可在对话里让 AI 记住，或在下方手动添加。' : '暂无项目记忆。可在对话里说“记住这个项目的…”，或在下方手动添加。', 'list-empty memory-empty'));
    return;
  }
  el.list.replaceChildren(...data.items.map(item => {
    const card = element('div', undefined, 'memory-item');
    const head = element('div', undefined, 'memory-item-head');
    head.append(element('strong', item.key));
    const acts = element('div', undefined, 'memory-item-actions');
    const editBtn = element('button', '编辑', 'memory-item-btn');
    editBtn.type = 'button';
    editBtn.onclick = () => {
      el.key.value = item.key;
      el.key.readOnly = true;
      el.content.value = item.content;
      el.cancel.hidden = false;
      el.save.textContent = '更新条目';
      el.status.textContent = `正在编辑「${item.key}」`;
      el.content.focus();
    };
    const delBtn = element('button', '删除', 'memory-item-btn danger-text');
    delBtn.type = 'button';
    delBtn.onclick = () => void perform(async () => {
      await action('memoriesDelete', { scope, ...(workspaceId ? { workspaceId } : {}), key: item.key });
      if (el.key.readOnly && el.key.value === item.key) resetMemoryEditor(prefix);
      await loadMemoryPanel(scope, workspaceId);
    }, { refreshState: false });
    acts.append(editBtn, delBtn);
    head.append(acts);
    card.append(head, element('p', item.content, 'memory-item-body'));
    return card;
  }));
}
async function loadMemoryPanel(scope, workspaceId: any = null) {
  const prefix = scope === 'user' ? 'user' : 'project';
  const el = memoryPanelEls(prefix);
  const token = scope === 'user' ? ++userMemoryToken : ++projectMemoryToken;
  el.list.replaceChildren(element('p', '正在加载记忆…', 'list-empty memory-empty'));
  el.clear.hidden = true;
  try {
    const data = await action('memoriesList', { scope, ...(workspaceId ? { workspaceId } : {}) });
    if ((scope === 'user' ? userMemoryToken : projectMemoryToken) !== token) return;
    if (scope === 'workspace' && $('project').value !== workspaceId) return;
    renderMemoryPanel(scope, workspaceId, data);
  } catch (err: any) {
    if ((scope === 'user' ? userMemoryToken : projectMemoryToken) !== token) return;
    el.quota.textContent = '';
    el.list.replaceChildren(element('p', message(err), 'inline-error'));
  }
}
async function saveMemoryFromPanel(scope) {
  const prefix = scope === 'user' ? 'user' : 'project';
  const el = memoryPanelEls(prefix);
  const workspaceId = scope === 'workspace' ? $('project').value : null;
  if (scope === 'workspace' && !workspaceId) return;
  const key = el.key.value.trim();
  const content = el.content.value.trim();
  if (!key) { el.key.focus(); throw Error('请填写记忆主题键。'); }
  if (!content) { el.content.focus(); throw Error('请填写记忆内容。'); }
  await action('memoriesSave', { scope, ...(workspaceId ? { workspaceId } : {}), key, content });
  resetMemoryEditor(prefix);
  el.status.textContent = `已保存「${key}」`;
  await loadMemoryPanel(scope, workspaceId);
}
async function clearMemoryPanel(scope) {
  const prefix = scope === 'user' ? 'user' : 'project';
  const workspaceId = scope === 'workspace' ? $('project').value : null;
  if (scope === 'workspace' && !workspaceId) return;
  const label = scope === 'user' ? '所有全局偏好记忆' : `项目「${projectById(workspaceId)?.label ?? ''}」的全部项目记忆`;
  if (!confirm(`确定清空${label}？此操作不可撤销。`)) return;
  await action('memoriesClear', { scope, ...(workspaceId ? { workspaceId } : {}) });
  resetMemoryEditor(prefix);
  await loadMemoryPanel(scope, workspaceId);
}
function openUserMemoryDialog() {
  if (busy || !state) return;
  resetMemoryEditor('user');
  showDialog('user-memory-dialog');
  void loadMemoryPanel('user', null);
}
function selectedDefaultModelMode() {
  const checked: any = document.querySelector('input[name="default-model-mode"]:checked');
  return checked?.value === 'fixed' || checked?.value === 'none' || checked?.value === 'last' ? checked.value : 'last';
}
function renderDefaultModelDialogMode() {
  const mode = selectedDefaultModelMode();
  for (const card of document.querySelectorAll('#default-model-dialog .pref-option') as any) {
    card.classList.toggle('selected', card.dataset.mode === mode);
  }
  $('pref-fixed-fields').hidden = mode !== 'fixed';
  $('default-model-error').textContent = '';
}
function syncDefaultModelDialogFields(preferred: any = null) {
  const engines = availableEngines();
  const multiEngine = engines.length > 1;
  const engField = $('pref-default-engine-field');
  const engSel = $('pref-default-engine');
  const modField = $('pref-default-model-field');
  const modSel = $('pref-default-model');
  const effField = $('pref-default-effort-field');
  const effSel = $('pref-default-effort');

  engField.hidden = !multiEngine;
  let eng = multiEngine ? (preferred ? preferred.agent : engSel.value || null) : (engines[0] ?? null);
  if (multiEngine) {
    engSel.replaceChildren(...engines.map(e => new Option(engineLabel(e), e)));
    if (!eng || !engines.includes(eng)) eng = engines[0] ?? null;
    engSel.value = eng ?? '';
  }

  const models = eng ? modelsForEngine(eng) : [];
  modField.hidden = !models.length;
  let modelId = preferred ? preferred.model : (modSel.value || null);
  if (models.length) {
    modSel.replaceChildren(new Option('每次手动选择', ''), ...models.map(m => new Option(m.name || m.id, m.id)));
    if (!modelId || !models.some(m => m.id === modelId)) modelId = '';
    modSel.value = modelId;
  } else {
    modSel.replaceChildren();
    modelId = '';
  }

  const chosenModel = modelId ? models.find(m => m.id === modelId) : null;
  const efforts = Array.isArray(chosenModel?.efforts) ? chosenModel.efforts : [];
  effField.hidden = !efforts.length;
  if (efforts.length) {
    let effortVal = preferred ? preferred.effort : (effSel.value || null);
    effSel.replaceChildren(new Option('每次手动选择', ''), ...efforts.map(e => new Option('推理: ' + (EFFORT_LABELS[e] ?? e), e)));
    if (!effortVal || !efforts.includes(effortVal)) effortVal = '';
    effSel.value = effortVal;
  } else {
    effSel.replaceChildren();
  }
}
function openDefaultModelDialog() {
  if (busy || !state || !availableEngines().length) return;
  const pref = loadChatDefaultsPref();
  const lastRaw = loadLastChatSelection();
  const lastNormalized = normalizeSelectionForState(lastRaw);
  const engines = availableEngines();

  for (const input of document.querySelectorAll('input[name="default-model-mode"]') as any) {
    input.checked = input.value === pref.mode;
  }
  const lastText = formatSelectionSummary(lastNormalized, { includeEngine: engines.length > 1 || !lastNormalized.model });
  $('pref-last-preview').textContent = lastText
    ? `当前记忆：${lastText}`
    : (lastRaw.agent ? '上次记忆的选项当前不可用，重新选择后会自动更新' : '暂无历史选择，下次选择后会自动记住');

  const curActive = activeEngine();
  const curThread = thread();
  const fallbackAgent = pref.agent && engines.includes(pref.agent)
    ? pref.agent
    : (curActive && curActive !== 'mock' && engines.includes(curActive) ? curActive : (lastNormalized.agent || engines[0]));
  const fallbackModel = pref.agent === fallbackAgent && pref.model
    ? pref.model
    : (!pref.agent ? ((curThread ? curThread.options?.model : pendingModel) || lastNormalized.model || (engines.length === 1 ? (modelsForEngine(fallbackAgent).find(m => m.isDefault)?.id ?? modelsForEngine(fallbackAgent)[0]?.id ?? null) : null)) : null);
  const fallbackEffort = pref.agent === fallbackAgent && pref.model === fallbackModel
    ? pref.effort
    : (!pref.agent ? ((curThread ? curThread.options?.effort : pendingEffort) || lastNormalized.effort || null) : null);

  syncDefaultModelDialogFields({ agent: fallbackAgent, model: fallbackModel, effort: fallbackEffort });
  renderDefaultModelDialogMode();
  showDialog('default-model-dialog');
}
function saveDefaultModelDialog(e) {
  if (e) e.preventDefault();
  const mode = selectedDefaultModelMode();
  const prev = loadChatDefaultsPref();
  if (mode === 'fixed') {
    const engines = availableEngines();
    const eng = engines.length === 1 ? engines[0] : cleanEngineValue($('pref-default-engine').value);
    if (!eng || !engines.includes(eng)) {
      $('default-model-error').textContent = '请先选择默认 AI 引擎。';
      return;
    }
    const models = modelsForEngine(eng);
    const rawModel = cleanTextOption($('pref-default-model').value);
    const chosen = rawModel ? models.find(m => m.id === rawModel) : null;
    if (engines.length === 1 && models.length && !chosen) {
      $('default-model-error').textContent = '当前仅有一个可用引擎，请指定默认模型，或选择“默认不选择”。';
      $('pref-default-model').focus();
      return;
    }
    const efforts = Array.isArray(chosen?.efforts) ? chosen.efforts : [];
    const rawEffort = chosen && efforts.length ? cleanTextOption($('pref-default-effort').value) : null;
    const validEffort = rawEffort && efforts.includes(rawEffort) ? rawEffort : null;
    saveChatDefaultsPref({ mode: 'fixed', agent: eng, model: chosen?.id ?? null, effort: validEffort });
  } else {
    saveChatDefaultsPref({ ...prev, mode });
  }
  $('default-model-dialog').close();
  if (!selected) {
    resetPendingSelection();
    notify();
  }
  render();
}
resetPendingSelection();

function updateMode() {
  $('mode-description').textContent = modes[$('mode').value]?.[1] || '';
  const p = projectById($('project').value);
  $('apply').textContent = canUseProject(p) && $('mode').value !== (p.localMode ?? p.mode) ? ($('mode').value === 'execute' ? '授予完全访问' : '保存权限') : '完成';
}
async function saveProject() {
  const p = projectById($('project').value), mode = $('mode').value;
  if (canUseProject(p) && mode !== (p.localMode ?? p.mode)) {
    await action('permission', { workspaceId: p.id, mode });
  }
  if (!selected && p && projectSource === 'context' && projectId !== p.id) {
    projectId = p.id; select(null);
  }
  $('project-dialog').close();
}
async function removeCurrentWorkspace() {
  const p = projectById($('project').value);
  if (!p || !p.canRemove) return;
  if (!confirm(`确定从设备移除项目「${p.label}」？（不会删除本地文件夹）`)) return;
  await action('removeWorkspace', { workspaceId: p.id });
  $('project-dialog').close();
}

async function openReviewDialog(workspaceId) {
  if (!workspaceId || !native) return;
  reviewWorkspaceId = workspaceId;
  showDialog('review-dialog');
  await refreshReviewList();
}
async function refreshReviewList() {
  if (!reviewWorkspaceId) return;
  const info = await action('reviewList', { workspaceId: reviewWorkspaceId });
  $('review-revoke-row').hidden = info.revoked || !info.items.length;
  const list = $('review-list');
  if (!info.items.length) {
    list.replaceChildren(element('p', '本项目当前没有待核对的未知任务。', 'list-empty'));
    return;
  }
  list.replaceChildren(...info.items.map(item => {
    const card = element('div', undefined, 'review-card');
    card.append(
      element('strong', `${item.tool} · 任务 ${item.operationId.slice(0, 8)}`),
      element('small', `原因：${item.reason || 'unknown'} · 启动次数：${item.starts}`),
      element('pre', JSON.stringify(item.args ?? {}, null, 2)),
    );
    if (item.needsRevoke) {
      card.append(element('p', '请先点击上方「立即撤销权限」以生成核对摘要。', 'muted'));
    } else if (item.error) {
      card.append(element('p', message({ message: item.error }), 'inline-error'));
    } else {
      const noteInput = element('textarea');
      noteInput.placeholder = '记录你在本地核实的文件状态（例如：已检查 notes.txt，内容完整）…';
      noteInput.maxLength = 2048;
      const submitBtn = element('button', '确认已核对（保留未知结论，解除阻塞）', 'primary');
      submitBtn.type = 'button';
      submitBtn.onclick = () => perform(async () => {
        const note = noteInput.value.trim();
        if (!note) throw Error('请先填写本地核对说明。');
        await action('reviewSubmit', {
          workspaceId: reviewWorkspaceId,
          requestId: crypto.randomUUID(),
          operationId: item.operationId,
          expectedDigest: item.expectedDigest,
          note,
        });
        await refreshReviewList();
      });
      card.append(noteInput, submitBtn);
    }
    return card;
  }));
}

function readFileAsBase64(file, onProgress) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    if (onProgress) {
      reader.onprogress = e => {
        if (e.lengthComputable && e.total > 0) onProgress(Math.round((e.loaded / e.total) * 100));
      };
    }
    reader.onload = () => {
      const str = String(reader.result || '');
      const comma = str.indexOf(',');
      resolve(comma >= 0 ? str.slice(comma + 1) : str);
    };
    reader.onerror = () => reject(Error('无法读取所选文件。'));
    reader.readAsDataURL(file);
  });
}
function normalizeAttachmentName(file, { pasted = false } = {}) {
  const mime = (file.type || 'application/octet-stream').toLowerCase();
  const raw = (file.name || '').trim();
  const extFromRaw = raw.includes('.') ? raw.slice(raw.lastIndexOf('.') + 1).toLowerCase() : '';
  const ext = MIME_EXT[mime] || extFromRaw || (mime.startsWith('image/') ? 'png' : 'bin');
  const genericPaste = !raw || (pasted && /^(?:image|blob|clipboard|screenshot|pasted?)(?:\.[a-z0-9]+)?$/i.test(raw));
  let candidate = raw;
  if (genericPaste) {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    const stamp = `${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    candidate = `paste-${stamp}-${++pasteCounter}.${ext}`;
  }
  const existing = new Set(pendingAttachments.map(a => a.name.toLowerCase()));
  if (!existing.has(candidate.toLowerCase())) return candidate;
  const dot = candidate.lastIndexOf('.');
  const base = dot > 0 ? candidate.slice(0, dot) : candidate;
  const suffix = dot > 0 ? candidate.slice(dot) : '';
  let n = 2;
  while (existing.has(`${base}-${n}${suffix}`.toLowerCase())) n++;
  return `${base}-${n}${suffix}`;
}
function uploadAttachmentWeb(sessionId, item, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    item.xhr = xhr;
    xhr.open('POST', `/api/sessions/${sessionId}/attachments`);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', item.mime || 'application/octet-stream');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(item.name));
    xhr.upload.onprogress = e => {
      if (e.lengthComputable && e.total > 0) onProgress(Math.min(99, Math.round((e.loaded / e.total) * 100)));
    };
    xhr.onload = () => {
      item.xhr = null;
      let data: any = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && data.id) {
        onProgress(100);
        resolve(data);
      } else if (xhr.status === 413) {
        reject(Error(errors.BODY_LIMIT));
      } else {
        reject(Error(data.error || '附件上传失败。'));
      }
    };
    xhr.onerror = () => { item.xhr = null; reject(Error('网络异常，附件上传失败。')); };
    xhr.onabort = () => { item.xhr = null; reject(Error('UPLOAD_ABORTED')); };
    xhr.send(item.file);
  });
}
function getFileLocalPath(file) {
  if (!file) return '';
  try {
    const p = native?.getPathForFile?.(file) || file.path || '';
    return typeof p === 'string' ? p.trim() : '';
  } catch {
    return typeof file.path === 'string' ? file.path.trim() : '';
  }
}
function convertAttachmentToLocalRef(att) {
  if (!att || !att.localPath) return;
  if (att.xhr) { try { att.xhr.abort(); } catch {} att.xhr = null; }
  if (att.previewUrl && att.previewUrl.startsWith('blob:')) {
    try { URL.revokeObjectURL(att.previewUrl); } catch {}
  }
  att.kind = 'local_ref';
  att.id = null;
  att.file = null;
  att.previewUrl = null;
  att.isImage = false;
  att.status = 'ready';
  att.progress = 100;
  att.error = '';
  att.aborted = false;
  att.uploadPromise = null;
  renderPendingAttachments();
  controls();
}
function attachLocalFileRefs(entries) {
  const list = [...(entries || [])].filter(e => e && typeof e.path === 'string' && e.path.trim());
  if (!list.length) return 0;
  const existingPaths = new Set(pendingAttachments.filter(a => a.kind === 'local_ref' && a.localPath).map(a => a.localPath));
  let added = 0;
  for (const entry of list) {
    if (pendingAttachments.length >= 16) {
      notify('最多可同时附加 16 个文件或路径。');
      break;
    }
    const cleanPath = entry.path.trim();
    if (existingPaths.has(cleanPath)) continue;
    existingPaths.add(cleanPath);
    const fallbackName = cleanPath.split(/[/\\]/).filter(Boolean).pop() || cleanPath;
    pendingAttachments.push({
      localId: crypto.randomUUID(),
      kind: 'local_ref',
      id: null,
      localPath: cleanPath,
      name: (entry.name || fallbackName).trim() || fallbackName,
      mime: entry.mime || (entry.isDirectory ? 'inode/directory' : 'application/octet-stream'),
      size: typeof entry.size === 'number' && entry.size >= 0 ? entry.size : 0,
      isDirectory: Boolean(entry.isDirectory),
      file: null,
      previewUrl: null,
      isImage: false,
      status: 'ready',
      progress: 100,
      error: '',
      xhr: null,
      aborted: false,
      uploadPromise: null,
    });
    added++;
  }
  if (added > 0) {
    renderPendingAttachments();
    controls();
  }
  return added;
}
async function uploadPendingItem(item, sessionId) {
  if (!item || item.kind === 'local_ref' || !sessionId) return null;
  if (item.id) return { id: item.id, name: item.name, size: item.size, mime: item.mime };
  if (!item.file || item.aborted) return null;
  if (item.uploadPromise) return item.uploadPromise;
  const refreshUi = () => {
    if (pendingAttachments.includes(item)) {
      renderPendingAttachments();
      controls();
    }
  };
  item.status = 'uploading';
  item.progress = 2;
  item.error = '';
  refreshUi();
  let ticker: any = null;
  const run = (async () => {
    try {
      let uploaded;
      if (!native) {
        uploaded = await uploadAttachmentWeb(sessionId, item, pct => {
          item.progress = Math.max(2, pct);
          updateAttachmentProgressDom(item);
        });
      } else {
        const dataBase64 = await readFileAsBase64(item.file, pct => {
          item.progress = Math.max(2, Math.round(pct * 0.4));
          updateAttachmentProgressDom(item);
        });
        if (item.aborted || item.kind === 'local_ref') return null;
        item.progress = 45;
        updateAttachmentProgressDom(item);
        ticker = setInterval(() => {
          if (item.progress < 92) {
            item.progress = Math.min(92, item.progress + 7);
            updateAttachmentProgressDom(item);
          }
        }, 180);
        uploaded = await action('uploadAttachment', { sessionId, name: item.name, mime: item.mime, dataBase64 });
      }
      if (item.aborted || item.kind === 'local_ref') return null;
      item.id = uploaded.id;
      item.name = uploaded.name || item.name;
      item.size = uploaded.size ?? item.size;
      item.status = 'ready';
      item.progress = 100;
      item.error = '';
      refreshUi();
      return uploaded;
    } catch (err: any) {
      if (err.message === 'UPLOAD_ABORTED' || item.aborted || item.kind === 'local_ref') return null;
      item.status = 'error';
      item.error = message(err);
      refreshUi();
      if (pendingAttachments.includes(item)) notify(item.error);
      return null;
    } finally {
      if (ticker) clearInterval(ticker);
      if (item.uploadPromise === run!) item.uploadPromise = null;
    }
  })();
  item.uploadPromise = run;
  return run;
}
function retryAttachment(item) {
  if (!item || !pendingAttachments.includes(item) || item.kind === 'local_ref') return;
  item.aborted = false;
  if (selected) {
    void uploadPendingItem(item, selected);
  } else {
    item.status = 'staged';
    item.error = '';
    item.progress = 0;
    renderPendingAttachments();
    controls();
  }
}
function attachLocalFiles(files, { pasted = false, localPathsByName = null }: any = {}) {
  const list = [...(files || [])].filter(Boolean);
  if (!list.length) return;
  const targetSession = selected;
  const addedUploads: any[] = [];
  const addedRefs: any[] = [];
  for (const file of list) {
    if (pendingAttachments.length + addedRefs.length >= 16) {
      notify('最多可同时附加 16 个文件或路径。');
      break;
    }
    const mime = file.type || 'application/octet-stream';
    const isImage = /^image\//.test(mime);
    const matchedMeta = localPathsByName?.get?.(file.name) ?? null;
    const localPath = native ? (getFileLocalPath(file) || matchedMeta?.path || '') : '';
    const isLikelyDir = Boolean(matchedMeta?.isDirectory || (localPath && file.size === 0 && !file.type));
    if (native && localPath && (!isImage || file.size > 10 * 1024 * 1024 || isLikelyDir)) {
      addedRefs.push({
        path: localPath,
        name: matchedMeta?.name || file.name || localPath.split(/[/\\]/).filter(Boolean).pop() || 'file',
        size: matchedMeta?.size ?? file.size ?? 0,
        mime: matchedMeta?.mime || (isLikelyDir ? 'inode/directory' : mime),
        isDirectory: isLikelyDir,
      });
      continue;
    }
    if (file.size > 10 * 1024 * 1024) {
      notify(errors.BODY_LIMIT);
      continue;
    }
    const name = normalizeAttachmentName(file, { pasted });
    const item = {
      localId: crypto.randomUUID(),
      kind: 'upload',
      id: null,
      localPath: localPath || '',
      name,
      mime,
      size: file.size,
      isDirectory: false,
      file,
      previewUrl: isImage ? URL.createObjectURL(file) : null,
      isImage,
      status: targetSession ? 'uploading' : 'staged',
      progress: targetSession ? 2 : 0,
      error: '',
      xhr: null,
      aborted: false,
      uploadPromise: null,
    };
    pendingAttachments.push(item);
    addedUploads.push(item);
  }
  if (addedRefs.length) attachLocalFileRefs(addedRefs);
  renderPendingAttachments();
  controls();
  if (targetSession) {
    for (const item of addedUploads) void uploadPendingItem(item, targetSession);
  }
}

function rememberInput() {
  const key = keyFor(), old = draftAt(key);
  saveDraft(key, { text: $('draft').value, ...(old.createId ? { createId: old.createId, title: old.title } : {}),
    ...(old.text === $('draft').value && old.requestId ? { requestId: old.requestId } : {}) });
  controls();
}
function newTitle(text) {
  const first = text.trim().split(/\r?\n/, 1)[0].replace(/\s+/g, ' ');
  const chars = Array.from(first);
  return chars.length > 32 ? chars.slice(0, 31).join('') + '…' : first;
}
function enqueueSessionSend(sessionId, task) {
  const prev = sessionSendChain.get(sessionId) || Promise.resolve();
  const next = prev.then(task, task).finally(() => {
    if (sessionSendChain.get(sessionId) === next) sessionSendChain.delete(sessionId);
  });
  sessionSendChain.set(sessionId, next);
  return next;
}
function renderOptimisticView(sessionId) {
  if (state?.user) sidebar();
  if (selected !== sessionId || tab !== 'chat') return;
  renderQueuedMessages();
  historyDirty = !drawHistory(effectiveRows(sessionId, rows), false, { force: true });
  controls();
}
function removeFromOptimisticBucket(map, sessionId, requestId) {
  const list = map.get(sessionId);
  if (!list?.length) return null;
  const idx = list.findIndex(item => item.requestId === requestId);
  if (idx < 0) return null;
  const [removed] = list.splice(idx, 1);
  if (!list.length) map.delete(sessionId);
  return removed;
}
function pushToOptimisticBucket(map, sessionId, item) {
  const list = map.get(sessionId) ?? [];
  if (!list.some(x => x.requestId === item.requestId)) list.push(item);
  map.set(sessionId, list);
}
function releaseOptimisticUploadPreviews(optItem) {
  for (const att of optItem?.uploadAtts ?? []) {
    if (att?.previewUrl && att.previewUrl.startsWith('blob:')) {
      try { URL.revokeObjectURL(att.previewUrl); } catch {}
      att.previewUrl = null;
    }
  }
}
async function deliverOptimisticItem(sessionId, optItem, isQueuedTarget) {
  const currentAccount = () => accountEpoch === optItem.ownerEpoch && state?.user?.id === optItem.ownerId;
  if (!currentAccount()) return;
  try {
    const attIds: any[] = [];
    for (const att of optItem.uploadAtts ?? []) {
      if (att.kind === 'local_ref') continue;
      if (att.id) {
        attIds.push(att.id);
      } else {
        optItem.label = `正在上传附件「${att.name}」…`;
        renderOptimisticView(sessionId);
        const uploaded = await uploadPendingItem(att, sessionId);
        if (!currentAccount()) return;
        if (!uploaded?.id) throw Error(att.error || '附件上传失败，请重试。');
        attIds.push(uploaded.id);
        const meta = optItem.attachments.find(a => a.localId === att.localId);
        if (meta) meta.id = uploaded.id;
      }
    }
    optItem.label = optItem.sendMode === 'steer'
      ? (isQueuedTarget ? '正在中断并插队…' : '正在发送引导…')
      : (isQueuedTarget ? '正在加入队列…' : '发送中…');
    renderOptimisticView(sessionId);
    const sent = await action('send', {
      sessionId,
      requestId: optItem.requestId,
      text: optItem.text,
      ...(attIds.length ? { attachments: attIds } : {}),
      ...(optItem.localFiles?.length ? { localFiles: optItem.localFiles } : {}),
      ...(optItem.sendMode ? { mode: optItem.sendMode } : {}),
    });
    if (!currentAccount()) return;
    const target = state?.sessions?.find(item => item.id === sessionId) ?? null;
    if (sent?.queued) {
      removeFromOptimisticBucket(optimisticMessagesBySession, sessionId, optItem.requestId);
      removeFromOptimisticBucket(optimisticQueuedBySession, sessionId, optItem.requestId);
      releaseOptimisticUploadPreviews(optItem);
      if (target) {
        if (Array.isArray(sent.pendingMessages)) target.pendingMessages = sent.pendingMessages;
        if (sent.activeTurn !== undefined) {
          target.activeTurn = sent.activeTurn;
          if (sent.activeTurn) sidebarStatus.markRunning(state?.user?.id, sessionId);
          syncQueueDeadlines(state.sessions);
        }
      }
      renderOptimisticView(sessionId);
      if (selected === sessionId) render();
      ensureStream({ immediate: true });
      if (sent.steered) void refresh(false);
      return;
    }
    removeFromOptimisticBucket(optimisticQueuedBySession, sessionId, optItem.requestId);
    if (sent?.userEvent?.seq) optItem.acceptedSeq = sent.userEvent.seq;
    if (target) {
      if (Array.isArray(sent?.pendingMessages)) target.pendingMessages = sent.pendingMessages;
      if (sent?.activeTurn !== undefined) {
        target.activeTurn = sent.activeTurn;
        if (sent.activeTurn) sidebarStatus.markRunning(state?.user?.id, sessionId);
        syncQueueDeadlines(state.sessions);
      }
    }
    if (sent?.userEvent && selected === sessionId) {
      if (sent.steered && sent.steerMode === 'native') {
        live.text = '';
        live.thinking = '';
        drawLiveStream(sessionId);
      }
      applyDirectUserEvent(sessionId, sent.userEvent);
      releaseOptimisticUploadPreviews(optItem);
    } else {
      removeFromOptimisticBucket(optimisticMessagesBySession, sessionId, optItem.requestId);
      releaseOptimisticUploadPreviews(optItem);
    }
    if (selected === sessionId) {
      render();
      if (timelineScroller.isFollowing()) scrollTimelineToBottom();
    } else {
      sidebar();
    }
    ensureStream({ immediate: true });
    if (!sent?.userEvent && selected === sessionId) {
      void syncHistory({ forceCheck: true });
    }
  } catch (err: any) {
    if (!currentAccount()) return;
    optItem.status = 'failed';
    optItem.error = message(err);
    renderOptimisticView(sessionId);
    if (selected === sessionId) notify(optItem.error);
    else showRemoteToast('其他会话有一条消息发送失败，可返回重试。');
  }
}
function retryOptimisticItem(sessionId, requestId, isQueued = false) {
  const map = isQueued ? optimisticQueuedBySession : optimisticMessagesBySession;
  const item = (map.get(sessionId) ?? []).find(x => x.requestId === requestId);
  if (!item || item.status === 'sending') return;
  item.status = 'sending';
  item.error = '';
  item.label = item.sendMode === 'steer'
    ? (isQueued ? '重新插队中…' : '重新引导中…')
    : (isQueued ? '重新加入队列…' : '重新发送中…');
  for (const att of item.uploadAtts ?? []) {
    if (att.status === 'error') { att.aborted = false; att.error = ''; }
  }
  notify();
  renderOptimisticView(sessionId);
  void enqueueSessionSend(sessionId, () => deliverOptimisticItem(sessionId, item, isQueued));
}
function revertOptimisticItem(sessionId, requestId, isQueued = false) {
  const map = isQueued ? optimisticQueuedBySession : optimisticMessagesBySession;
  const removed = removeFromOptimisticBucket(map, sessionId, requestId);
  if (!removed) return;
  if (selected === sessionId) {
    const cur = $('draft').value;
    const restoredText = removed.rawText ?? removed.text ?? '';
    $('draft').value = cur.trim() ? `${restoredText}\n${cur}` : restoredText;
    rememberInput();
    for (const att of removed.uploadAtts ?? []) {
      if (pendingAttachments.length >= 16) break;
      if (!pendingAttachments.some(x => x.localId === att.localId)) pendingAttachments.push(att);
    }
    if (removed.localFiles?.length) attachLocalFileRefs(removed.localFiles);
    renderPendingAttachments();
    $('draft').focus();
  }
  renderOptimisticView(sessionId);
}
function dismissOptimisticItem(sessionId, requestId, isQueued = false) {
  const map = isQueued ? optimisticQueuedBySession : optimisticMessagesBySession;
  const removed = removeFromOptimisticBucket(map, sessionId, requestId);
  if (removed) releaseOptimisticUploadPreviews(removed);
  renderOptimisticView(sessionId);
}
async function sendMessage(requestedMode: any = null) {
  const p = project(), originalKey = keyFor();
  const rawText = $('draft').value;
  const stagedAtts = [...pendingAttachments];
  const text = rawText.trim() ? rawText : (stagedAtts.length ? '请查看附件。' : '');
  const entry = draftAt(originalKey);
  if (!p || !originalKey || !text.trim() || creatingDrafts.has(originalKey)) return;
  const ownerEpoch = accountEpoch, ownerId = state.user.id;
  const currentAccount = () => accountEpoch === ownerEpoch && state?.user?.id === ownerId;
  const requestId = entry.text === rawText && entry.requestId || crypto.randomUUID();

  let sessionId = selected;
  if (!sessionId) {
    const missing = pendingSelectionMissing();
    if (missing) { notify(missing.message); $(missing.targetId)?.focus?.(); return; }
    if (!isLocal(p) && !isRemoteAuthorized(p)) { notify('请先在目标设备上给项目授权。'); return; }
  }

  const uploadAtts = stagedAtts.filter(a => a.kind !== 'local_ref');
  const localFiles = stagedAtts
    .filter(a => a.kind === 'local_ref' && a.localPath)
    .map(a => ({
      name: a.name,
      path: a.localPath,
      ...(typeof a.size === 'number' && a.size >= 0 ? { size: a.size } : {}),
      ...(a.mime ? { mime: a.mime } : {}),
      ...(a.isDirectory ? { isDirectory: true } : {}),
    }));

  if (rawText.trim()) rememberSentPrompt(rawText, originalKey);
  // 立即清空输入区（不中断已在上传中的图片 XHR），实现零等待响应
  $('draft').value = '';
  pendingAttachments = [];
  sessionStorage.removeItem(originalKey);
  renderPendingAttachments();
  notify();

  if (!sessionId) {
    const title = entry.title || newTitle(text), createId = entry.createId || crypto.randomUUID();
    const options: Record<string, any> = {};
    const eng = activeEngine();
    const resolvedAgent = eng && eng !== 'mock' ? eng : null;
    if (resolvedAgent) options.agent = resolvedAgent;
    if (pendingModel) options.model = pendingModel;
    if (pendingEffort) options.effort = pendingEffort;
    if (pendingAutonomous) options.autonomous = true;
    creatingDrafts.add(originalKey);
    controls();
    let created;
    try {
      created = await action('create', {
        requestId: createId, title, workspaceId: p.id,
        ...(Object.keys(options).length ? { options } : {}),
      });
      if (created.workspaceId !== p.id || created.deviceId !== p.deviceId) throw Error('会话绑定设备不一致。');
    } catch (err: any) {
      if (!currentAccount()) { stagedAtts.forEach(disposeAttachment); return; }
      const visible = keyFor() === originalKey;
      const nextText = visible ? $('draft').value : draftAt(originalKey).text;
      const restored = nextText ? rawText + '\n' + nextText : rawText;
      saveDraft(originalKey, { text: restored, ...(nextText ? {} : { requestId, title, createId }) });
      if (visible) {
        $('draft').value = restored;
        pendingAttachments = [...stagedAtts, ...pendingAttachments];
        renderPendingAttachments();
        notify(message(err));
      } else {
        draftAttachments.set(originalKey, [...stagedAtts, ...(draftAttachments.get(originalKey) ?? [])]);
        showRemoteToast('「' + p.label + '」创建会话失败，已保留原草稿');
      }
      return;
    } finally {
      if (currentAccount()) { creatingDrafts.delete(originalKey); controls(); }
    }
    if (!currentAccount()) { stagedAtts.forEach(disposeAttachment); return; }
    const s = sessionById(created.id) ?? created;
    state.sessions = [s, ...state.sessions.filter(t => t.id !== s.id)];
    sessionId = s.id;
    if (keyFor() === originalKey && tab === 'chat') {
      selected = s.id;
      visibleDraftKey = keyFor();
      if ($('draft').value) {
        saveDraft(visibleDraftKey, { text: $('draft').value });
        sessionStorage.removeItem(originalKey);
      }
      sidebarStatus.markRead(ownerId, s.id, s.lastSeq ?? 0);
      if (resolvedAgent) saveLastChatSelection({ agent: resolvedAgent, model: options.model, effort: options.effort });
      resetPendingSelection();
      resetHistory();
      epoch = s.historyEpoch;
      historySource = 'server'; historyStatus = 'ready';
      groups.set(s.workspaceId, true);
      render();
      if (s.lastSeq) void syncHistory({ forceCheck: true });
      else ensureStream({ immediate: true });
    }
    if (rawText.trim()) rememberSentPrompt(rawText, keyFor(sessionId)!);
  }

  const targetSession = state?.sessions?.find(item => item.id === sessionId) ?? null;
  const activeTurn = targetSession?.activeTurn ?? null;
  const hasInFlightDirect = getOptimisticMessages(sessionId).some(m => m.status === 'sending');
  const hasActiveOrSending = Boolean(activeTurn) || hasInFlightDirect;
  const sendMode = hasActiveOrSending
    ? (requestedMode === 'queue' ? 'queue' : 'steer')
    : (requestedMode === 'queue' ? 'queue' : null);
  const isNativeSteer = Boolean(sendMode === 'steer' && activeTurn?.steerMode === 'native' && !hasInFlightDirect);
  const isQueuedTarget = sendMode === 'queue' || (sendMode === 'steer' && !isNativeSteer);

  const optItem = {
    ownerEpoch, ownerId,
    requestId,
    text,
    rawText,
    createdAt: Date.now(),
    status: 'sending',
    sendMode,
    steered: sendMode === 'steer',
    steerMode: isNativeSteer ? 'native' : (sendMode === 'steer' ? 'interrupt' : null),
    label: sendMode === 'steer'
      ? (isNativeSteer ? '正在发送引导…' : '正在中断并插队…')
      : isQueuedTarget
        ? '正在加入队列…'
        : (uploadAtts.some(a => !a.id) ? '正在上传附件并发送…' : '发送中…'),
    error: '',
    uploadAtts,
    attachments: uploadAtts.map(a => ({
      localId: a.localId,
      id: a.id || null,
      name: a.name,
      mime: a.mime,
      size: a.size,
      previewUrl: a.previewUrl || null,
    })),
    localFiles,
    acceptedSeq: null,
  };

  if (isQueuedTarget) {
    pushToOptimisticBucket(optimisticQueuedBySession, sessionId, optItem);
  } else {
    pushToOptimisticBucket(optimisticMessagesBySession, sessionId, optItem);
  }
  renderOptimisticView(sessionId);
  if (selected === sessionId) {
    scrollTimelineToBottom($('timeline'), { pin: true });
  }
  void enqueueSessionSend(sessionId, () => deliverOptimisticItem(sessionId, optItem, isQueuedTarget));
}
function requestSend(sendMode: any = null) {
  if (busy || $('send').hidden) return;
  const missing = pendingSelectionMissing();
  if (missing) {
    const p = project(), d = p && deviceById(p.deviceId);
    const localRevoked = isLocal(p) && (p.localMode ?? p.mode) === 'revoked';
    const hasContent = Boolean($('draft').value.trim() || pendingAttachments.length);
    if (online && d?.online && !d.disabled && p?.ready && (localRevoked || p.mode !== 'revoked') && hasContent) {
      notify(missing.message);
      $(missing.targetId)?.focus?.();
    }
    return;
  }
  if ($('send').disabled) return;
  const p = project();
  if (isLocal(p) && (p.localMode ?? p.mode) === 'revoked') {
    consent = { key: keyFor(), project: p.id, user: state.user.id, sendMode };
    const allowed = (p.localModes ?? Object.keys(modes)).filter(mode => mode !== 'revoked');
    $('consent-mode').replaceChildren(...allowed.map(mode => new Option(modes[mode][0], mode)));
    $('consent-mode').value = 'read';
    updateConsent();
    showDialog('consent-dialog');
  } else void sendMessage(sendMode);
}
function updateConsent() {
  const mode = $('consent-mode').value;
  $('consent-heading').textContent = mode === 'read' ? '允许读取这个项目？' : '授予「' + project().label + '」项目权限？';
  $('consent-copy').textContent = '项目「' + project().label + '」 · ' + modes[mode][1];
  $('allow-send').textContent = mode === 'read' ? '允许只读并发送' : '授予' + modes[mode][0] + '并发送';
}
async function allowAndSend() {
  const p = project(), approved = consent;
  if (!$('consent-dialog').open || !approved || approved.key !== keyFor() || approved.project !== p?.id || approved.user !== state.user.id || !isLocal(p)) throw Error('目标会话已改变，请重新发送。');
  const currentMode = p.localMode ?? p.mode;
  const requested = currentMode === 'revoked' ? $('consent-mode').value : currentMode;
  if (currentMode === 'revoked') await action('permission', { workspaceId: p.id, mode: requested });
  const end = Date.now() + 18000;
  do {
    const next = await action('state');
    if (next.user?.id !== approved.user || next.deviceId !== p.deviceId) throw Error('LOGIN_REQUIRED');
    const scope = next.projects.find(w => w.id === p.id);
    if (scope?.ready && scope.mode === requested && scope.localMode === requested) {
      state = next;
      applyPendingRenameTitles(state.sessions);
      $('consent-dialog').close();
      void sendMessage(approved.sendMode);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 350));
  } while (Date.now() < end);
  throw Error('授权已保存，设备仍在同步。草稿已保留，请稍后发送。');
}

function showDevices() { if (!busy) { renderDevices(); showDialog('devices-dialog'); } }
function showAccount(feedback = '') {
  if ($('password-dialog').open) $('password-form').reset();
  showDialog('account-dialog');
  $('account-feedback').textContent = feedback;
}
async function savePassword() {
  const userId = state.user.id;
  const current = $('current-password').value, password = $('new-password').value;
  if (password !== $('confirm-password').value) {
    $('confirm-password').focus();
    throw Error('两次输入的新密码不一致。');
  }
  if (!password.trim()) throw Error('INVALID_NEW_PASSWORD');
  if (password === current) throw Error('PASSWORD_UNCHANGED');
  try {
    await action('changePassword', { current, password });
  } catch (error: any) {
    if (error.message.includes('LOGIN_REQUIRED')) loginView();
    if (error.message.includes('INCORRECT_CURRENT_PASSWORD')) {
      $('current-password').value = '';
      $('current-password').focus();
    }
    if (error instanceof TypeError || /TIMEOUT|ECONNRESET|ERR_NETWORK|Failed to fetch/.test(error.message)) {
      throw Error('暂时无法确认保存结果。请在另一个浏览器中用新密码登录以确认。');
    }
    throw error;
  }
  if (state?.user.id === userId) showAccount('密码已更改。');
}
function showAdmin(initialSubTab?: any) {
  if (!state?.user.isAdmin || busy) return;
  if (initialSubTab) adminTab = initialSubTab;
  showAdminFeedback();
  activeDialog()?.close(); drawer(false); stopStream(); tab = 'admin'; sidebarKey = null; renderAdminTabs(); render(); void refresh(true);
}
function openCreateUser() {
  if (busy || !state?.user.isAdmin) return;
  $('create-user-form').reset();
  $('create-user-error').textContent = '';
  showDialog('create-user-dialog');
  $('create-username').focus();
}
async function submitCreateUser() {
  const username = $('create-username').value.trim();
  const password = $('create-password').value;
  const confirmPw = $('create-password-confirm').value;
  const isAdmin = $('create-is-admin').checked;
  if (password !== confirmPw) {
    $('create-password-confirm').focus();
    throw Error('两次输入的密码不一致。');
  }
  await action('createUser', { username, password, isAdmin });
  $('create-user-dialog').close();
  showAdminFeedback(`已创建账号「${username}」（${isAdmin ? '超级管理员' : '普通用户'}）。`);
}
function openResetPassword(userObj) {
  if (busy || !state?.user.isAdmin || !userObj) return;
  resetTargetUser = userObj;
  $('reset-password-form').reset();
  $('reset-password-error').textContent = '';
  $('reset-password-note').textContent = `正在为「${userObj.username}」设置新密码。重置后该账号的所有设备和浏览器需要用新密码重新登录。`;
  showDialog('reset-password-dialog');
  $('reset-new-password').focus();
}
async function submitResetPassword() {
  if (!resetTargetUser) return;
  const password = $('reset-new-password').value;
  const confirmPw = $('reset-confirm-password').value;
  if (password !== confirmPw) {
    $('reset-confirm-password').focus();
    throw Error('两次输入的新密码不一致。');
  }
  const targetName = resetTargetUser.username;
  await action('resetUserPassword', { userId: resetTargetUser.id, password });
  $('reset-password-dialog').close();
  showAdminFeedback(`已重置「${targetName}」的密码。`);
}

$('login').onsubmit = e => {
  e.preventDefault();
  if (busy) return;
  const serverUrl = native ? $('server-url').value.trim() : '';
  if (native && !serverUrl) {
    $('login-error').textContent = errors.SERVER_URL_REQUIRED;
    $('server-url').focus();
    return;
  }
  const password = $('password').value;
  $('password').value = '';
  const label = $('login-submit').querySelector('span');
  label.textContent = '正在验证账号…';
  void perform(async () => {
    generation++;
    connectState.clear();
    connectState.set('authentication', { status: 'running' });
    const res = await action('login', {
      username: $('username').value.trim(),
      password,
      ...(native ? { serverUrl } : {}),
    });
    if (native) {
      const savedUrl = res?.serverUrl || serverUrl;
      if (savedUrl) {
        $('server-url').value = savedUrl;
        try { localStorage.setItem('anywhere-server-url', savedUrl); } catch {}
      }
    }
    connectState.set('authentication', { status: 'done' });
    loginView(undefined, 'connecting', undefined, res?.serverUrl || serverUrl);
  }).finally(() => { label.textContent = '登录'; });
};
$('logout').onclick = $('forget-login').onclick = () => perform(async () => {
  const uid = state?.user?.id;
  generation++;
  await action('logout');
  if (uid != null) void sessionCache.clearUser(uid);
  loginView();
});
$('account-menu').onclick = () => { if (!busy) showAccount(); };
$('change-password').onclick = () => {
  $('password-form').reset();
  $('password-user').value = state.user.username;
  showDialog('password-dialog');
  $('current-password').focus();
};
$('password-form').onsubmit = e => { e.preventDefault(); void perform(savePassword, { refreshState: false }); };
$('password-form').oninput = () => { $('password-error').textContent = ''; };
$('cancel-password').onclick = () => showAccount();
$('password-dialog').addEventListener('close', () => {
  if (!$('password-dialog').open) $('password-form').reset();
});
$('admin-nav').onclick = () => showAdmin();
$('admin-tab-users').onclick = () => {
  adminTab = 'users'; renderAdminTabs(); renderUsers();
  if (!adminUsers.length || Date.now() - lastAdminUsersSyncAt >= ADMIN_POLL_MS) void refresh(true);
};
$('admin-tab-devices').onclick = () => {
  adminTab = 'devices'; renderAdminTabs(); renderFleet();
  if (!fleet.length || Date.now() - lastAdminDevicesSyncAt >= ADMIN_POLL_MS) void refresh(true);
};
$('admin-tab-usage').onclick = () => {
  adminTab = 'usage'; renderAdminTabs(); renderUsage();
  void fetchAdminUsage(false);
};
for (const btn of document.querySelectorAll('.usage-range-btn') as any) {
  btn.onclick = () => {
    if (!btn.dataset.range || btn.dataset.range === usageRange) return;
    usageRange = btn.dataset.range; usageKey = null; renderUsage(); void fetchAdminUsage(false);
  };
}
$('refresh-usage-btn').onclick = () => void fetchAdminUsage(true);
$('new-user-btn').onclick = openCreateUser;
$('cancel-create-user').onclick = () => $('create-user-dialog').close();
$('create-user-form').oninput = () => { $('create-user-error').textContent = ''; };
$('create-user-form').onsubmit = e => { e.preventDefault(); void perform(submitCreateUser); };
$('create-user-dialog').addEventListener('close', () => { if (!$('create-user-dialog').open) $('create-user-form').reset(); });
$('cancel-reset-password').onclick = () => $('reset-password-dialog').close();
$('reset-password-form').oninput = () => { $('reset-password-error').textContent = ''; };
$('reset-password-form').onsubmit = e => { e.preventDefault(); void perform(submitResetPassword); };
$('reset-password-dialog').addEventListener('close', () => {
  if (!$('reset-password-dialog').open) { $('reset-password-form').reset(); resetTargetUser = null; }
});
$('prune-devices-btn').onclick = () => {
  const count = fleet.filter(d => !d.online && !(d.sessions?.length)).length;
  if (!count || busy) return;
  if (!confirm(`确定清理 ${count} 台离线且无绑定会话的历史设备记录？在线设备与已有会话的设备不会被影响。`)) return;
  void perform(async () => {
    const res = await action('pruneDevices');
    showAdminFeedback(`已清理 ${res.removed ?? 0} 台离线无会话设备。`);
  });
};
$('back-chat').onclick = () => openThread(selected);
$('usage-quota').onclick = openQuota;
$('refresh-quota').onclick = () => void fetchQuota(true);
$('close-quota').onclick = () => $('quota-dialog').close();
$('my-devices').onclick = $('device-status').onclick = showDevices;
$('web-devices').onclick = () => state.user.isAdmin ? showAdmin() : showDevices();
$('hide-rail').onclick = () => {
  if (inlineRename?.source === 'sidebar') finishInlineRename({ commit: true });
  if (narrow.matches) drawer(false); else $('app').classList.add('folded');
  $('show-rail').focus();
  scheduleBrowserDockSync();
};
$('show-rail').onclick = () => {
  if (narrow.matches) drawer(true); else { $('app').classList.remove('folded'); $('hide-rail').focus(); }
  scheduleBrowserDockSync();
};
$('rail-scrim').onclick = () => { drawer(false); $('show-rail').focus(); };
narrow.addEventListener('change', () => { if (!narrow.matches) drawer(false); syncRailWidthToViewport(); fitAllModelSelects(); scheduleBrowserDockSync(); });
window.addEventListener('resize', () => { syncRailWidthToViewport(); fitAllModelSelects(); scheduleBrowserDockSync(); });
document.fonts?.ready.then(fitAllModelSelects);
$('new-chat').onclick = () => openThread(null);
$('find-chat').onclick = () => openSearch('');
$('shortcuts-menu').onclick = () => { $('account-dialog').close(); openShortcutsDialog(); };
for (const tabBtn of document.querySelectorAll<HTMLButtonElement>('#palette-tabs [data-palette-scope]')) {
  tabBtn.onclick = () => {
    const scope = (tabBtn.dataset.paletteScope || 'all') as PaletteScope;
    if (scope !== 'commands' && $('search-input').value.trim().startsWith('>')) {
      $('search-input').value = $('search-input').value.trim().slice(1).trim();
    }
    setPaletteScope(scope);
    $('search-input').focus();
  };
}
$('search-input').oninput = searchResults;
$('search-dialog').onkeydown = e => {
  if (e.isComposing) return;
  const results: HTMLButtonElement[] = [...$('search-results').querySelectorAll('button.result-row')];
  if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    const order: PaletteScope[] = ['all', 'sessions', 'projects', 'commands'];
    const curIdx = order.indexOf(paletteScope);
    const nextScope = order[(curIdx + (e.shiftKey ? order.length - 1 : 1)) % order.length]!;
    if (nextScope !== 'commands' && $('search-input').value.trim().startsWith('>')) {
      $('search-input').value = $('search-input').value.trim().slice(1).trim();
    }
    setPaletteScope(nextScope);
    $('search-input').focus();
    return;
  }
  if (e.key === 'Enter' && results.length) {
    e.preventDefault();
    const target = results[paletteSelectedIdx] ?? results[0];
    target?.click();
    return;
  }
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && results.length) {
    e.preventDefault();
    paletteSelectedIdx = (paletteSelectedIdx + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
    updatePaletteHighlight(true);
    return;
  }
  if (e.key === 'Home' && e.target !== $('search-input') && results.length) { e.preventDefault(); paletteSelectedIdx = 0; updatePaletteHighlight(true); }
  if (e.key === 'End' && e.target !== $('search-input') && results.length) { e.preventDefault(); paletteSelectedIdx = results.length - 1; updatePaletteHighlight(true); }
};
$('context').onclick = () => openProject(false);
$('settings-project').onclick = () => openProject(true);
$('global-memory-menu').onclick = () => openUserMemoryDialog();
$('default-model-menu').onclick = () => openDefaultModelDialog();
$('default-model-btn').onclick = () => openDefaultModelDialog();
$('cancel-default-model').onclick = () => $('default-model-dialog').close();
$('default-model-form').onsubmit = saveDefaultModelDialog;
for (const input of document.querySelectorAll('input[name="default-model-mode"]') as any) {
  input.onchange = () => renderDefaultModelDialogMode();
}
$('pref-default-engine').onchange = () => { $('default-model-error').textContent = ''; syncDefaultModelDialogFields(); };
$('pref-default-model').onchange = () => { $('default-model-error').textContent = ''; syncDefaultModelDialogFields(); };
$('pref-default-effort').onchange = () => { $('default-model-error').textContent = ''; };
$('close-user-memory').onclick = () => $('user-memory-dialog').close();
$('project-memory-save').onclick = () => void perform(() => saveMemoryFromPanel('workspace'), { refreshState: false });
$('project-memory-cancel').onclick = () => resetMemoryEditor('project');
$('project-memory-clear').onclick = () => void perform(() => clearMemoryPanel('workspace'), { refreshState: false });
$('user-memory-save').onclick = () => void perform(() => saveMemoryFromPanel('user'), { refreshState: false });
$('user-memory-cancel').onclick = () => resetMemoryEditor('user');
$('user-memory-clear').onclick = () => void perform(() => clearMemoryPanel('user'), { refreshState: false });
$('project').onchange = () => showProject($('project').value);
$('choose-workspace').onclick = () => perform(chooseProject);
$('remove-workspace').onclick = () => perform(removeCurrentWorkspace);
$('open-review').onclick = () => perform(() => openReviewDialog($('project').value), { refreshState: false });
$('review-banner-btn').onclick = () => { const p = project(); if (p) void perform(() => openReviewDialog(p.id), { refreshState: false }); };
$('review-revoke-btn').onclick = () => perform(async () => {
  if (!reviewWorkspaceId) return;
  await action('permission', { workspaceId: reviewWorkspaceId, mode: 'revoked' });
  await refreshReviewList();
});
$('close-review').onclick = () => $('review-dialog').close();
$('mode').onchange = updateMode;
$('apply').onclick = () => perform(saveProject);
$('load-older').onclick = () => void loadOlderHistory();
$('retry-history').onclick = () => void syncHistory({ forceCheck: true, manualRetry: true });
$('history-sync-retry').onclick = () => void syncHistory({ forceCheck: true, manualRetry: true });

$('session-title').addEventListener('dblclick', e => {
  const s = thread();
  if (!s || tab !== 'chat' || !online || busy) return;
  e.preventDefault();
  if (narrow.matches) openRenameDialog(s);
  else startInlineRename(s.id, 'topbar');
});
$('rename-session').addEventListener('mousedown', () => {
  suppressNextRenameButtonClick = inlineRename?.source === 'topbar';
});
$('rename-session').onclick = () => {
  if (suppressNextRenameButtonClick) {
    suppressNextRenameButtonClick = false;
    return;
  }
  const s = thread();
  if (!s || !online || busy) return;
  if (narrow.matches) openRenameDialog(s);
  else startInlineRename(s.id, 'topbar');
};
$('cancel-rename').onclick = () => $('rename-dialog').close();
$('rename-form').onsubmit = e => {
  e.preventDefault();
  const title = $('rename-input').value.trim().slice(0, RENAME_MAX_LENGTH);
  if (!title || !selected) return;
  const current = thread();
  if (current && title === current.title) {
    $('rename-dialog').close();
    return;
  }
  void perform(async () => {
    await action('renameSession', { sessionId: selected, title });
    $('rename-dialog').close();
  });
};
$('delete-session').onclick = () => {
  const s = thread();
  if (!s || busy) return;
  if (!confirm(`确定删除会话「${s.title}」？此操作不可撤销。`)) return;
  void perform(async () => {
    const id = s.id;
    await action('deleteSession', { sessionId: id });
    if (state?.user?.id != null) void sessionCache.delete(state.user.id, id);
    sidebarStatus.removeSession(state?.user?.id, id);
    select(null);
  });
};

$('engine-select').onchange = () => {
  fitSelectWidth($('engine-select'));
  const val = $('engine-select').value || null;
  if (selected) {
    void perform(async () => {
      await action('setSessionOptions', { sessionId: selected, agent: val, model: null, effort: null });
      if (val) saveLastChatSelection({ agent: val, model: null, effort: null });
    });
  } else {
    if (val) saveLastChatSelection({ agent: val, model: null, effort: null });
    else if (loadChatDefaultsPref().mode === 'last') saveLastChatSelection({ agent: null, model: null, effort: null });
    pendingAgent = val;
    pendingModel = null;
    pendingEffort = null;
    notify();
    render();
  }
};
$('model-select').onchange = () => {
  fitSelectWidth($('model-select'));
  const val = $('model-select').value || null;
  if (selected) {
    const s = thread();
    const chosen = val ? modelsForEngine(activeEngine()).find(m => m.id === val) : null;
    const efforts = Array.isArray(chosen?.efforts) ? chosen.efforts : [];
    const curEffort = s?.options?.effort ?? null;
    const keepEffort = Boolean(curEffort && efforts.includes(curEffort));
    const eng = activeEngine();
    void perform(async () => {
      await action('setSessionOptions', { sessionId: selected, model: val, ...(keepEffort ? {} : { effort: null }) });
      if (eng && eng !== 'mock' && val) saveLastChatSelection({ agent: eng, model: val, effort: keepEffort ? curEffort : null });
    });
  } else {
    pendingModel = val;
    pendingEffort = null;
    const eng = activeEngine();
    if (eng && eng !== 'mock') {
      if (val) saveLastChatSelection({ agent: eng, model: val, effort: null });
      else if (loadChatDefaultsPref().mode === 'last') saveLastChatSelection({ agent: eng, model: null, effort: null });
    }
    notify(); renderModelControls(); renderDefaultModelSummary(); controls();
  }
};
$('effort-select').onchange = () => {
  fitSelectWidth($('effort-select'));
  const val = $('effort-select').value || null;
  if (selected) {
    const eng = activeEngine();
    const s = thread();
    const models = modelsForEngine(eng);
    const curModel = s?.options?.model || models.find(m => m.isDefault)?.id || models[0]?.id || null;
    void perform(async () => {
      await action('setSessionOptions', { sessionId: selected, effort: val });
      if (eng && eng !== 'mock' && val) saveLastChatSelection({ agent: eng, model: curModel, effort: val });
    });
  } else {
    pendingEffort = val;
    const eng = activeEngine();
    if (eng && eng !== 'mock' && pendingModel) {
      if (val) saveLastChatSelection({ agent: eng, model: pendingModel, effort: val });
      else if (loadChatDefaultsPref().mode === 'last') saveLastChatSelection({ agent: eng, model: pendingModel, effort: null });
    }
    notify(); renderModelControls(); renderDefaultModelSummary(); controls();
  }
};
if ($('autonomous-toggle')) {
  $('autonomous-toggle').onclick = () => {
    if (selected) {
      const s = thread();
      const nextVal = !Boolean(s?.options?.autonomous);
      void perform(async () => {
        await action('setSessionOptions', { sessionId: selected, autonomous: nextVal });
      });
    } else {
      pendingAutonomous = !pendingAutonomous;
      notify(); renderModelControls(); controls();
    }
  };
}
$('ctx-meter-btn').onclick = e => {
  e.stopPropagation();
  if (ctxPopoverOpen && ctxPopoverPinned) closeCtxPopover(true);
  else openCtxPopover({ pin: true });
};
$('ctx-meter-btn').addEventListener('pointerenter', e => {
  if (e.pointerType !== 'mouse') return;
  openCtxPopover({ pin: false });
});
$('ctx-meter-btn').addEventListener('pointerleave', e => {
  if (e.pointerType !== 'mouse') return;
  scheduleCloseCtxPopover();
});
$('ctx-popover').addEventListener('pointerenter', () => clearTimeout(ctxHoverTimer));
$('ctx-popover').addEventListener('pointerleave', e => {
  if (e.pointerType !== 'mouse') return;
  scheduleCloseCtxPopover();
});
$('ctx-compact-btn').onclick = () => void triggerCompactContext();
window.addEventListener('resize', () => { if (ctxPopoverOpen) positionCtxPopover(); });

$('attach-file').onclick = () => {
  if (busy) return;
  $('file-input').value = '';
  $('file-input').click();
};
$('file-input').onchange = () => {
  const files = $('file-input').files;
  if (files?.length) attachLocalFiles(files, { pasted: false });
};
$('draft').addEventListener('paste', e => {
  const files: any[] = [];
  for (const item of e.clipboardData?.items ?? []) {
    if (item.kind === 'file') {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (!files.length && e.clipboardData?.files?.length) {
    files.push(...e.clipboardData.files);
  }
  const plainText = e.clipboardData?.getData('text/plain') || '';
  if (files.length) {
    e.preventDefault();
    if (!native) {
      attachLocalFiles(files, { pasted: true });
      return;
    }
    const allHavePath = files.every(f => Boolean(getFileLocalPath(f)));
    if (allHavePath) {
      attachLocalFiles(files, { pasted: true });
      return;
    }
    void native.request('readClipboardFiles', {}).then(res => {
      const clipFiles = Array.isArray(res?.files) ? res.files : [];
      if (!clipFiles.length) {
        attachLocalFiles(files, { pasted: true });
        return;
      }
      const byName = new Map();
      for (const cf of clipFiles) {
        if (cf?.name && !byName.has(cf.name)) byName.set(cf.name, cf);
      }
      const uploadImageFiles: any[] = [];
      const refEntries: any[] = [];
      for (const cf of clipFiles) {
        const isImg = /^image\//.test(cf.mime || '');
        const matchingBlob = files.find(f => f.name === cf.name && /^image\//.test(f.type || ''));
        if (isImg && !cf.isDirectory && (cf.size ?? 0) <= 10 * 1024 * 1024 && matchingBlob) {
          uploadImageFiles.push(matchingBlob);
        } else {
          refEntries.push(cf);
        }
      }
      if (refEntries.length) attachLocalFileRefs(refEntries);
      if (uploadImageFiles.length) attachLocalFiles(uploadImageFiles, { pasted: true, localPathsByName: byName });
    }).catch(() => {
      attachLocalFiles(files, { pasted: true });
    });
    return;
  }
  if (native && !plainText) {
    void native.request('readClipboardFiles', {}).then(res => {
      const clipFiles = Array.isArray(res?.files) ? res.files : [];
      if (clipFiles.length) attachLocalFileRefs(clipFiles);
    }).catch(() => {});
  }
});
let composeDragDepth = 0;
const composeEl = $('compose');
if (composeEl) {
  composeEl.addEventListener('dragenter', e => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    composeDragDepth++;
    composeEl.classList.add('drag-over');
  });
  composeEl.addEventListener('dragover', e => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  composeEl.addEventListener('dragleave', () => {
    if (composeDragDepth > 0) composeDragDepth--;
    if (composeDragDepth === 0) composeEl.classList.remove('drag-over');
  });
  composeEl.addEventListener('drop', e => {
    composeDragDepth = 0;
    composeEl.classList.remove('drag-over');
    const files = e.dataTransfer?.files;
    if (!files?.length) return;
    e.preventDefault();
    attachLocalFiles(files, { pasted: false });
  });
}
function flashCopied(el) {
  el.classList.add('copied');
  clearTimeout(el._copyTimer);
  el._copyTimer = setTimeout(() => el.classList.remove('copied'), 1500);
}
async function writeClipboard(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = element('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
let hoverTarget: any = null, hoverShowTimer: any = null, hoverHideTimer: any = null;
function positionFloatingBox(box, x, y, preferAboveRect: any = null) {
  box.style.left = '8px';
  box.style.top = '8px';
  const bw = box.offsetWidth || 220;
  const bh = box.offsetHeight || 40;
  const vw = window.innerWidth, vh = window.innerHeight;
  let left = Math.max(8, Math.min(vw - bw - 8, x));
  let top = y;
  if (preferAboveRect) {
    left = Math.max(8, Math.min(vw - bw - 8, preferAboveRect.left));
    top = preferAboveRect.top - bh - 6;
    if (top < 8) top = Math.min(vh - bh - 8, preferAboveRect.bottom + 6);
  } else if (top + bh > vh - 8) {
    top = Math.max(8, vh - bh - 8);
  }
  box.style.left = Math.round(left) + 'px';
  box.style.top = Math.round(top) + 'px';
}
function hideLinkHover() {
  clearTimeout(hoverShowTimer);
  clearTimeout(hoverHideTimer);
  hoverTarget = null;
  $('link-hover-card').hidden = true;
}
function hideLinkMenu() {
  $('link-context-menu').hidden = true;
}
function showLinkHoverFor(target) {
  if (!target || !$('link-context-menu').hidden) return;
  const isFile = target.classList.contains('md-file');
  const text = isFile ? target.dataset.copyText : target.href;
  if (!text) return;
  hoverTarget = target;
  const lineInfo = isFile && target.dataset.lineRange ? `:${target.dataset.lineRange}` : '';
  $('link-hover-path').textContent = text + lineInfo;
  $('link-hover-open').hidden = isFile;
  $('link-hover-copy').classList.remove('copied');
  $('link-hover-copy-label').textContent = isFile ? '复制路径' : '复制链接';
  const card = $('link-hover-card');
  card.hidden = false;
  positionFloatingBox(card, 0, 0, target.getBoundingClientRect());
}
function scheduleHoverOut() {
  clearTimeout(hoverShowTimer);
  clearTimeout(hoverHideTimer);
  hoverHideTimer = setTimeout(() => {
    hoverTarget = null;
    $('link-hover-card').hidden = true;
  }, 180);
}
$('link-hover-card').addEventListener('pointerenter', () => clearTimeout(hoverHideTimer));
$('link-hover-card').addEventListener('pointerleave', scheduleHoverOut);
$('link-hover-open').onclick = () => {
  if (!hoverTarget || hoverTarget.classList.contains('md-file') || !hoverTarget.href) return;
  const href = hoverTarget.href;
  hideLinkHover();
  void openExternalUrl(href);
};
$('link-hover-copy').onclick = async () => {
  if (!hoverTarget) return;
  const isFile = hoverTarget.classList.contains('md-file');
  const text = isFile ? hoverTarget.dataset.copyText : hoverTarget.href;
  if (await writeClipboard(text)) {
    flashCopied(hoverTarget);
    $('link-hover-copy').classList.add('copied');
    $('link-hover-copy-label').textContent = '已复制';
  }
};
function handleRichPointerOver(e) {
  if (e.pointerType && e.pointerType !== 'mouse') return;
  const target = e.target.closest('.md-file, a.md-link');
  if (!target) return;
  clearTimeout(hoverHideTimer);
  if (hoverTarget === target && !$('link-hover-card').hidden) return;
  clearTimeout(hoverShowTimer);
  hoverShowTimer = setTimeout(() => showLinkHoverFor(target), 120);
}
function handleRichPointerOut(e) {
  const target = e.target.closest('.md-file, a.md-link');
  if (!target) return;
  if (target.contains(e.relatedTarget) || $('link-hover-card').contains(e.relatedTarget)) return;
  scheduleHoverOut();
}
function handleRichContextMenu(e) {
  if (window.getSelection?.()?.toString().trim()) return;
  const target = e.target.closest('.md-file, a.md-link');
  if (!target) return;
  e.preventDefault();
  e.stopPropagation();
  hideLinkHover();
  const menu = $('link-context-menu');
  const items: any[] = [];
  const addItem = (label, iconName, onPick) => {
    const btn = element('button', undefined, 'link-menu-item');
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    btn.append(icon(iconName), element('span', label));
    btn.onclick = async () => {
      hideLinkMenu();
      await onPick();
    };
    items.push(btn);
  };
  if (target.classList.contains('md-file')) {
    const copyPath = target.dataset.copyText;
    const rawUrl = target.dataset.rawUrl;
    if (copyPath) {
      addItem('复制文件路径', 'copy', async () => {
        if (await writeClipboard(copyPath)) flashCopied(target);
      });
    }
    if (rawUrl && rawUrl !== copyPath && /^file:\/\//i.test(rawUrl)) {
      addItem('复制原始链接 (file://)', 'copy', async () => {
        if (await writeClipboard(rawUrl)) flashCopied(target);
      });
    }
  } else {
    const href = target.href;
    if (href) {
      addItem(native ? '在默认浏览器中打开' : '在新标签页打开', 'ext', () => {
        void openExternalUrl(href);
      });
      addItem('复制链接地址', 'copy', async () => {
        if (await writeClipboard(href)) flashCopied(target);
      });
    }
  }
  if (!items.length) return;
  menu.replaceChildren(...items);
  menu.hidden = false;
  positionFloatingBox(menu, e.clientX, e.clientY);
}
async function sendQuickContinue(promptText) {
  const s = thread(), p = project();
  const text = String(promptText || '').trim();
  if (!s || !p || !text || busy || s.activeTurn) return;
  if (isLocal(p) && (p.localMode ?? p.mode) === 'revoked') {
    if (!$('draft').value.trim()) $('draft').value = text;
    requestSend();
    return;
  }
  const sent = await action('send', { sessionId: s.id, requestId: crypto.randomUUID(), text });
  if (sent?.activeTurn && state?.sessions) {
    const target = state.sessions.find(item => item.id === s.id);
    if (target) {
      target.activeTurn = sent.activeTurn;
      if (Array.isArray(sent.pendingMessages)) target.pendingMessages = sent.pendingMessages;
      sidebarStatus.markRunning(state?.user?.id, s.id);
      syncQueueDeadlines(state.sessions);
    }
  }
  if (sent?.userEvent) applyDirectUserEvent(s.id, sent.userEvent);
  scrollTimelineToBottom($('timeline'), { pin: true });
}
function getQuestionDraft(questionId) {
  let draft = questionDrafts.get(questionId);
  if (!draft) {
    draft = { picked: {}, other: {}, submitting: false };
    questionDrafts.set(questionId, draft);
  }
  return draft;
}
function buildQuestionAnswers(meta, draft) {
  const out = {};
  for (const q of meta?.questions ?? []) {
    const parts: any[] = [];
    const seen = new Set();
    for (const v of draft.picked[q.id] ?? []) {
      const s = String(v ?? '').trim();
      if (s && !seen.has(s)) { seen.add(s); parts.push(s); }
    }
    const otherText = String(draft.other[q.id] ?? '').trim();
    if (otherText && !seen.has(otherText)) parts.push(otherText);
    out[q.id] = parts;
  }
  return out;
}
function formatLegacyQuestionReply(questions, answers, skipped) {
  if (skipped) return '跳过上述提问，请按推荐方案或自行判断继续。';
  if (questions.length === 1) {
    const q = questions[0];
    return `关于「${q.question}」：\n选择：${(answers[q.id] ?? []).join('；')}`;
  }
  return questions.map((q, idx) => `${idx + 1}. ${q.question}\n选择：${(answers[q.id] ?? []).join('；')}`).join('\n\n');
}
function syncQuestionCardControls(card, questionId) {
  const meta = questionMeta.get(questionId);
  if (!card || !meta) return;
  const draft = getQuestionDraft(questionId);
  const complete = meta.questions.every(q => {
    const p = draft.picked[q.id];
    const o = typeof draft.other[q.id] === 'string' ? draft.other[q.id].trim() : '';
    return (Array.isArray(p) && p.length > 0) || Boolean(o);
  });
  const submitBtn = card.querySelector('.q-submit-btn');
  const skipBtn = card.querySelector('.q-skip-btn');
  const hint = card.querySelector('.q-foot-hint');
  if (submitBtn) {
    submitBtn.disabled = !complete || draft.submitting;
    submitBtn.textContent = draft.submitting ? '正在提交…' : '提交回答';
  }
  if (skipBtn) skipBtn.disabled = draft.submitting;
  if (hint) {
    hint.textContent = draft.submitting
      ? '正在发送你的选择…'
      : complete
        ? '已选择完成，点击提交继续'
        : '请选择选项或填写自定义回答';
  }
}
function syncQuestionOptionButton(btn, selected) {
  btn.classList.toggle('selected', selected);
  btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
  const indicator = btn.querySelector('.q-opt-indicator');
  if (indicator) {
    if (selected) indicator.replaceChildren(icon('check'));
    else indicator.textContent = btn.dataset.index || '';
  }
}
async function submitQuestionCard(card, { skipped = false } = {}) {
  const s = thread();
  const questionId = card?.dataset?.questionId;
  const meta = questionId ? questionMeta.get(questionId) : null;
  if (!s || !questionId || !meta) return;
  const draft = getQuestionDraft(questionId);
  if (draft.submitting) return;
  const answers = skipped ? {} : buildQuestionAnswers(meta, draft);
  if (!skipped && !meta.questions.every(q => (answers[q.id]?.length ?? 0) > 0)) return;
  draft.submitting = true;
  for (const el of card.querySelectorAll('.q-option, .q-other-input')) el.disabled = true;
  syncQuestionCardControls(card, questionId);
  try {
    if (meta.mode === 'legacy_text') {
      const replyText = formatLegacyQuestionReply(meta.questions, answers, skipped);
      await sendQuickContinue(replyText);
      questionDrafts.delete(questionId);
      return;
    }
    const p = project();
    if (meta.mode !== 'live' && isLocal(p) && (p.localMode ?? p.mode) === 'revoked') {
      const replyText = formatLegacyQuestionReply(meta.questions, answers, skipped);
      if (!$('draft').value.trim()) $('draft').value = replyText;
      draft.submitting = false;
      for (const el of card.querySelectorAll('.q-option, .q-other-input')) el.disabled = false;
      syncQuestionCardControls(card, questionId);
      requestSend();
      return;
    }
    const res = await action('answerQuestion', {
      sessionId: s.id,
      requestId: crypto.randomUUID(),
      questionId,
      answers,
      skipped,
    });
    questionDrafts.delete(questionId);
    if (res?.activeTurn && state?.sessions) {
      const target = state.sessions.find(item => item.id === s.id);
      if (target) {
        target.activeTurn = res.activeTurn;
        sidebarStatus.markRunning(state?.user?.id, s.id);
        syncQueueDeadlines(state.sessions);
      }
      render();
    }
    scrollTimelineToBottom($('timeline'), { pin: true });
    void syncHistory({ forceCheck: true });
    void refresh();
  } catch (err: any) {
    draft.submitting = false;
    for (const el of card.querySelectorAll('.q-option, .q-other-input')) el.disabled = false;
    syncQuestionCardControls(card, questionId);
    notify(message(err));
  }
}
function handleRichContentClick(e) {
  hideLinkMenu();
  const qOptBtn = e.target.closest('.q-option');
  if (qOptBtn && !qOptBtn.disabled) {
    const card = qOptBtn.closest('.ai-question-card.active');
    const item = qOptBtn.closest('.q-item');
    const questionId = card?.dataset.questionId;
    const qid = qOptBtn.dataset.qid;
    const val = qOptBtn.dataset.value ?? '';
    if (card && item && questionId && qid) {
      const draft = getQuestionDraft(questionId);
      const multi = item.dataset.multi === '1';
      if (multi) {
        const cur = Array.isArray(draft.picked[qid]) ? [...draft.picked[qid]] : [];
        const idx = cur.indexOf(val);
        if (idx >= 0) cur.splice(idx, 1);
        else cur.push(val);
        draft.picked[qid] = cur;
        syncQuestionOptionButton(qOptBtn, idx < 0);
      } else {
        draft.picked[qid] = [val];
        draft.other[qid] = '';
        for (const btn of item.querySelectorAll('.q-option')) {
          syncQuestionOptionButton(btn, btn === qOptBtn);
        }
        const otherInput = item.querySelector('.q-other-input');
        if (otherInput && otherInput.value) {
          otherInput.value = '';
          otherInput.closest('.q-other-wrap')?.classList.remove('filled');
        }
      }
      syncQuestionCardControls(card, questionId);
    }
    return;
  }
  const qSubmitBtn = e.target.closest('.q-submit-btn');
  if (qSubmitBtn && !qSubmitBtn.disabled) {
    const card = qSubmitBtn.closest('.ai-question-card.active');
    if (card) void submitQuestionCard(card, { skipped: false });
    return;
  }
  const qSkipBtn = e.target.closest('.q-skip-btn');
  if (qSkipBtn && !qSkipBtn.disabled) {
    const card = qSkipBtn.closest('.ai-question-card.active');
    if (card) void submitQuestionCard(card, { skipped: true });
    return;
  }
  const msgCopyBtn = e.target.closest('.msg-copy-btn');
  if (msgCopyBtn) {
    const copyText = msgCopyBtn.dataset.copyText ?? '';
    if (copyText) {
      void writeClipboard(copyText).then(ok => {
        if (!ok) return;
        msgCopyBtn.classList.add('copied');
        msgCopyBtn.dataset.tooltip = '已复制';
        msgCopyBtn.setAttribute('aria-label', '已复制');
        const useEl = msgCopyBtn.querySelector('use');
        if (useEl) useEl.setAttribute('href', '#i-check');
        clearTimeout(msgCopyBtn._copyTimer);
        msgCopyBtn._copyTimer = setTimeout(() => {
          msgCopyBtn.classList.remove('copied');
          msgCopyBtn.dataset.tooltip = '复制回答';
          msgCopyBtn.setAttribute('aria-label', '复制回答');
          if (useEl) useEl.setAttribute('href', '#i-copy');
        }, 1600);
      });
    }
    return;
  }
  const optRetryBtn = e.target.closest('[data-opt-retry]');
  if (optRetryBtn && selected) {
    retryOptimisticItem(selected, optRetryBtn.dataset.optRetry, false);
    return;
  }
  const optRevertBtn = e.target.closest('[data-opt-revert]');
  if (optRevertBtn && selected) {
    revertOptimisticItem(selected, optRevertBtn.dataset.optRevert, false);
    return;
  }
  const optDismissBtn = e.target.closest('[data-opt-dismiss]');
  if (optDismissBtn && selected) {
    dismissOptimisticItem(selected, optDismissBtn.dataset.optDismiss, false);
    return;
  }
  const continueBtn = e.target.closest('.turn-continue-btn');
  if (continueBtn) {
    if (!continueBtn.disabled) {
      void perform(() => sendQuickContinue(continueBtn.dataset.continuePrompt || '请从上次暂停的位置继续完成剩余任务。'));
    }
    return;
  }
  const copyPlainBtn = e.target.closest('.msg-copy-plain-btn');
  if (copyPlainBtn) {
    const answerEl = copyPlainBtn.closest('.assistant-message')?.querySelector('.answer');
    const plainText = answerEl ? (answerEl.innerText || answerEl.textContent || '').trim() : '';
    if (plainText) {
      void writeClipboard(plainText).then(ok => {
        if (!ok) return;
        copyPlainBtn.classList.add('copied');
        copyPlainBtn.dataset.tooltip = '已复制纯文本';
        const useEl = copyPlainBtn.querySelector('use');
        if (useEl) useEl.setAttribute('href', '#i-check');
        clearTimeout(copyPlainBtn._copyTimer);
        copyPlainBtn._copyTimer = setTimeout(() => {
          copyPlainBtn.classList.remove('copied');
          copyPlainBtn.dataset.tooltip = '复制纯文本';
          if (useEl) useEl.setAttribute('href', '#i-file');
        }, 1600);
      });
    }
    return;
  }
  const miniCopyBtn = e.target.closest('.md-table-copy, .tool-mini-copy, .user-copy-btn');
  if (miniCopyBtn && miniCopyBtn.dataset.copyText) {
    void writeClipboard(miniCopyBtn.dataset.copyText).then(ok => {
      if (!ok) return;
      flashCopied(miniCopyBtn);
      const label = miniCopyBtn.querySelector('span');
      if (label) {
        const prev = miniCopyBtn._prevLabel ?? label.textContent;
        miniCopyBtn._prevLabel = prev;
        label.textContent = '已复制';
        clearTimeout(miniCopyBtn._labelTimer);
        miniCopyBtn._labelTimer = setTimeout(() => { label.textContent = prev; }, 1500);
      }
    });
    return;
  }
  const diagToggleBtn = e.target.closest('.md-diagram-toggle');
  if (diagToggleBtn) {
    const block = diagToggleBtn.closest('.md-code-block');
    const stage = block?.querySelector('.md-diagram-stage');
    const pre = block?.querySelector('pre');
    if (block && stage && pre) {
      const showCode = diagToggleBtn.dataset.mode === 'visual';
      diagToggleBtn.dataset.mode = showCode ? 'code' : 'visual';
      stage.hidden = showCode;
      pre.hidden = !showCode;
      const span = diagToggleBtn.querySelector('span');
      const useEl = diagToggleBtn.querySelector('use');
      if (span) span.textContent = showCode ? '预览' : '源码';
      if (useEl) useEl.setAttribute('href', showCode ? '#i-eye' : '#i-code');
    }
    return;
  }
  const wrapBtn = e.target.closest('.md-code-wrap-btn');
  if (wrapBtn) {
    const block = wrapBtn.closest('.md-code-block');
    if (block) {
      const wrapped = block.classList.toggle('is-wrapped');
      wrapBtn.classList.toggle('active', wrapped);
    }
    return;
  }
  const foldBtn = e.target.closest('.md-code-fold-btn');
  if (foldBtn) {
    const block = foldBtn.closest('.md-code-block');
    if (block) {
      const collapsed = block.dataset.collapsed !== '0';
      block.dataset.collapsed = collapsed ? '0' : '1';
      const span = foldBtn.querySelector('span');
      const linesEl = block.querySelector('.md-code-lines');
      if (span) span.textContent = collapsed ? '收起' : `展开 (${linesEl?.textContent || ''})`;
    }
    return;
  }
  const codeCopyBtn = e.target.closest('.md-code-copy');
  if (codeCopyBtn) {
    const codeText = codeCopyBtn.closest('.md-code-block')?.querySelector('pre code')?.textContent ?? '';
    if (codeText) {
      void writeClipboard(codeText).then(ok => {
        if (!ok) return;
        flashCopied(codeCopyBtn);
        const label = codeCopyBtn.querySelector('span');
        if (label) {
          label.textContent = '已复制';
          clearTimeout(codeCopyBtn._labelTimer);
          codeCopyBtn._labelTimer = setTimeout(() => { label.textContent = '复制'; }, 1500);
        }
      });
    }
    return;
  }
  const imgBtn = e.target.closest('.msg-att-img-btn, .media-gallery-btn, .md-img-btn');
  if (imgBtn) {
    const scope = imgBtn.closest('.media-gallery, .msg-atts, .assistant-message') || imgBtn.parentElement;
    const openWithUrl = (resolvedUrl, resolvedMime = '') => {
      const groupBtns = scope ? [...scope.querySelectorAll('.msg-att-img-btn, .media-gallery-btn, .md-img-btn')].filter(b => b.dataset.previewUrl && !b.closest('.img-failed')) : [];
      const items = groupBtns.map(b => ({
        url: b === imgBtn ? resolvedUrl : b.dataset.previewUrl,
        name: b.dataset.previewName || '图片',
        size: Number(b.dataset.previewSize || 0),
        mime: (b === imgBtn && resolvedMime) ? resolvedMime : (b.dataset.previewMime || ''),
      }));
      const idx = Math.max(0, groupBtns.indexOf(imgBtn));
      if (items.length) openImagePreview({ items, index: idx });
      else openImagePreview({ url: resolvedUrl, name: imgBtn.dataset.previewName, size: Number(imgBtn.dataset.previewSize || 0), mime: resolvedMime || imgBtn.dataset.previewMime || '' });
    };
    if (imgBtn.dataset.previewUrl) {
      openWithUrl(imgBtn.dataset.previewUrl);
    } else if (native && imgBtn.dataset.sessionId && (imgBtn.dataset.attId || imgBtn.dataset.wsImgPath)) {
      const kind = imgBtn.dataset.attId ? 'attachment' : 'workspace';
      void resolveDeferredMedia({ kind, sessionId: imgBtn.dataset.sessionId, attId: imgBtn.dataset.attId || '', wsImgPath: imgBtn.dataset.wsImgPath || '' }).then(entry => {
        imgBtn.dataset.previewUrl = entry.url;
        if (entry.mime) imgBtn.dataset.previewMime = entry.mime;
        const innerImg = imgBtn.querySelector('img');
        if (innerImg && !innerImg.getAttribute('src')) innerImg.src = entry.url;
        openWithUrl(entry.url, entry.mime);
      }).catch(() => showRemoteToast('无法加载该图片'));
    }
    return;
  }
  const fileChip = e.target.closest('.md-file');
  if (fileChip && fileChip.dataset.copyText) {
    void writeClipboard(fileChip.dataset.copyText).then(ok => { if (ok) flashCopied(fileChip); });
    return;
  }
  const mdLink = e.target.closest('a.md-link');
  if (mdLink && mdLink.href) {
    if (native) {
      e.preventDefault();
      void openExternalUrl(mdLink.href);
    }
  }
}
for (const area of [$('events'), $('live')]) {
  area.addEventListener('click', handleRichContentClick);
  area.addEventListener('pointerover', handleRichPointerOver);
  area.addEventListener('pointerout', handleRichPointerOut);
  area.addEventListener('contextmenu', handleRichContextMenu);
  area.addEventListener('load', e => {
    if (e.target?.tagName === 'IMG' && timelineScroller.isFollowing()) scrollTimelineToBottom();
  }, true);
  area.addEventListener('error', e => {
    if (e.target?.matches?.('img.md-inline-img, img.media-gallery-img, img.msg-att-img')) {
      e.target.closest('.md-img-card, .media-gallery-btn, .msg-att-img-btn')?.classList?.add('img-failed');
    }
  }, true);
}
$('events').addEventListener('input', e => {
  const input = e.target.closest('.q-other-input');
  if (!input) return;
  const card = input.closest('.ai-question-card.active');
  const item = input.closest('.q-item');
  const questionId = card?.dataset.questionId;
  const qid = input.dataset.qid;
  if (!card || !item || !questionId || !qid) return;
  const draft = getQuestionDraft(questionId);
  draft.other[qid] = input.value;
  input.closest('.q-other-wrap')?.classList.toggle('filled', Boolean(input.value.trim()));
  if (item.dataset.multi !== '1' && input.value.trim()) {
    draft.picked[qid] = [];
    for (const btn of item.querySelectorAll('.q-option.selected')) {
      syncQuestionOptionButton(btn, false);
    }
  }
  syncQuestionCardControls(card, questionId);
});
$('events').addEventListener('keydown', e => {
  const input = e.target.closest('.q-other-input');
  if (!input || e.key !== 'Enter' || e.isComposing) return;
  e.preventDefault();
  const card = input.closest('.ai-question-card.active');
  const submitBtn = card?.querySelector('.q-submit-btn');
  if (card && submitBtn && !submitBtn.disabled) void submitQuestionCard(card, { skipped: false });
});
$('scroll-bottom-btn').onclick = () => {
  scrollTimelineToBottom($('timeline'), { pin: true, smooth: true });
  $('scroll-bottom-btn').classList.remove('has-new');
  updateScrollBottomBtn();
};
document.addEventListener('pointerdown', (e: any) => {
  const t = e.target;
  if (!$('link-context-menu').hidden && !t?.closest?.('#link-context-menu')) hideLinkMenu();
  if (!$('link-hover-card').hidden && !t?.closest?.('#link-hover-card, .md-file, a.md-link')) hideLinkHover();
  if (ctxPopoverOpen && !t?.closest?.('#ctx-popover, #ctx-meter-btn')) closeCtxPopover(true);
});
document.addEventListener('keydown', e => {
  if ($('image-preview-dialog').open) {
    if (e.key === 'ArrowLeft' && previewState.index > 0) { e.preventDefault(); previewState.index--; renderCurrentPreviewItem(); return; }
    if (e.key === 'ArrowRight' && previewState.index < previewState.items.length - 1) { e.preventDefault(); previewState.index++; renderCurrentPreviewItem(); return; }
    if (e.key === '+' || e.key === '=') { e.preventDefault(); previewState.zoom = Math.min(4, (previewState.zoom || 1) + 0.25); applyPreviewZoom(); return; }
    if (e.key === '-') { e.preventDefault(); previewState.zoom = Math.max(0.25, (previewState.zoom || 1) - 0.25); applyPreviewZoom(); return; }
    if (e.key === '0') { e.preventDefault(); previewState.zoom = 0; applyPreviewZoom(); return; }
  }
  if (e.key === 'Escape') { hideLinkMenu(); hideLinkHover(); if (ctxPopoverOpen) closeCtxPopover(true); if (attentionPopoverOpen) closeAttentionPopover(); }
});
$('img-zoom-in').onclick = () => { previewState.zoom = Math.min(4, (previewState.zoom || 1) + 0.25); applyPreviewZoom(); };
$('img-zoom-out').onclick = () => { previewState.zoom = Math.max(0.25, (previewState.zoom || 1) - 0.25); applyPreviewZoom(); };
$('img-zoom-reset').onclick = () => { previewState.zoom = previewState.zoom === 0 ? 1 : 0; applyPreviewZoom(); };
$('img-prev-btn').onclick = () => { if (previewState.index > 0) { previewState.index--; renderCurrentPreviewItem(); } };
$('img-next-btn').onclick = () => { if (previewState.index < previewState.items.length - 1) { previewState.index++; renderCurrentPreviewItem(); } };
$('img-copy-btn').onclick = () => void copyCurrentPreviewImage();
$('img-save-btn').onclick = () => void saveCurrentPreviewImage();
$('image-preview-img').ondblclick = () => { previewState.zoom = previewState.zoom === 0 ? 1.5 : 0; applyPreviewZoom(); };
$('image-preview-stage').addEventListener('wheel', e => {
  if (!$('image-preview-dialog').open) return;
  e.preventDefault();
  const step = e.deltaY < 0 ? 0.2 : -0.2;
  previewState.zoom = Math.max(0.25, Math.min(4, (previewState.zoom || 1) + step));
  applyPreviewZoom();
}, { passive: false });
$('image-preview-dialog').addEventListener('close', () => {
  $('image-preview-img').removeAttribute('src');
  previewState.items = [];
  previewState.index = 0;
  previewState.zoom = 0;
});
$('pwa-install-btn').onclick = () => void triggerPwaInstall();
$('signin-install-pwa').onclick = () => void triggerPwaInstall();
$('install-pwa-menu').onclick = () => { $('account-dialog').close(); void triggerPwaInstall(); };
$('close-install-pwa').onclick = () => $('install-pwa-dialog').close();
$('pwa-dismiss-btn').onclick = () => {
  pwaBannerDismissed = true;
  try { localStorage.setItem('anywhere-pwa-dismissed', '1'); } catch {}
  updatePwaInstallUI();
};
$('check-updates-menu').onclick = () => openUpdateDialog(true);
$('update-rail-btn').onclick = () => {
  if (updateState?.status === 'ready') triggerUpdateRestart(true);
  else openUpdateDialog(false);
};
$('topbar-update-btn').onclick = () => {
  if (updateState?.status === 'ready') triggerUpdateRestart(true);
  else openUpdateDialog(false);
};
$('signin-update-btn').onclick = () => openUpdateDialog(false);
$('update-check-btn').onclick = () => void runUpdateAction(() => action('updateCheck', { manual: true }));
$('update-download-btn').onclick = () => void runUpdateAction(() => action('updateDownload'));
$('update-cancel-btn').onclick = () => void runUpdateAction(() => action('updateCancel'));
$('update-install-btn').onclick = () => triggerUpdateRestart(false);
$('update-later-btn').onclick = () => {
  void runUpdateAction(async () => {
    const snap = await action('updateSettings', { installOnQuit: true });
    $('update-dialog').close();
    return snap;
  });
};
$('update-dismiss-btn').onclick = () => {
  const ver = updateState?.update?.version;
  if (!ver) return;
  void runUpdateAction(async () => {
    const snap = await action('updateDismiss', { version: ver });
    $('update-dialog').close();
    return snap;
  });
};
$('pref-auto-update').onchange = e => {
  const on = Boolean(e.target.checked);
  void runUpdateAction(() => action('updateSettings', { autoCheck: on, autoDownload: on }));
};
$('pref-install-on-quit').onchange = e => {
  const on = Boolean(e.target.checked);
  void runUpdateAction(() => action('updateSettings', { installOnQuit: on }));
};
if (native) {
  void action('updateStatus').then(applyUpdateState).catch(() => {});
}

function renderBrowserSummary() {
  const menuBtn = $('browser-control-menu');
  const badge = $('account-browser-badge');
  if (!menuBtn || !badge) return;
  menuBtn.hidden = !native;
  if (!native) return;
  const pub = browserStatus?.settings
    ? { builtin: { enabled: Boolean(browserStatus.settings.builtin?.enabled) } }
    : state?.localBrowser;
  const on = Boolean(pub?.builtin?.enabled);
  badge.textContent = on ? '已开启' : '未开启';
  badge.className = 'menu-badge' + (on ? ' accent' : '');
}

function setBrowserFeedback(text, isError = false) {
  browserFeedbackText = text || '';
  browserFeedbackIsError = Boolean(isError);
  const el = $('browser-feedback');
  if (!el) return;
  el.textContent = browserFeedbackText;
  el.className = 'browser-feedback' + (browserFeedbackIsError ? ' error' : '');
  el.hidden = !browserFeedbackText;
}

function renderBrowserDialog() {
  const s = browserStatus?.settings ?? {
    builtin: { enabled: false, autoShow: false },
  };
  const bOn = Boolean(s.builtin?.enabled);
  const builtinAvail = browserStatus?.builtin?.available !== false;
  const isElectronBuiltin = browserStatus?.builtin?.kind === 'electron';

  $('browser-builtin-toggle').checked = bOn;
  $('browser-builtin-toggle').disabled = browserBusy || !builtinAvail;
  $('browser-builtin-autoshow').checked = s.builtin?.autoShow === true;
  $('browser-builtin-autoshow').disabled = browserBusy || !bOn || !isElectronBuiltin;
  $('browser-builtin-show').disabled = browserBusy || !bOn || !isElectronBuiltin;
  $('browser-builtin-hide').disabled = browserBusy || !bOn || !isElectronBuiltin;
  $('browser-builtin-reset').disabled = browserBusy || !builtinAvail;
  const bBadge = $('browser-builtin-badge');
  const dockOpened = Boolean(browserDockOpen || browserStatus?.builtin?.open);
  const hasPage = Boolean(browserDockState?.hasActivePage || browserStatus?.builtin?.hasActivePage);
  bBadge.textContent = !builtinAvail ? '不可用' : bOn ? (dockOpened ? '已开启 · 侧边已展开' : hasPage ? '已开启 · 浏览器已打开' : '已开启') : '未开启';
  bBadge.className = 'browser-pill' + (bOn ? ' on' : '');
  renderBrowserSummary();
}

async function refreshBrowserStatus() {
  if (!native) return;
  try {
    browserStatus = await action('browserStatus');
    if (browserStatus?.settings && state) {
      state.localBrowser = {
        builtin: { enabled: Boolean(browserStatus.settings.builtin?.enabled), available: Boolean(browserStatus.builtin?.available) },
      };
    }
    renderBrowserDialog();
  } catch (err: any) {
    setBrowserFeedback(message(err), true);
  }
}

async function openBrowserDialog() {
  if (!native || busy) return;
  $('account-dialog').close();
  setBrowserFeedback('');
  renderBrowserDialog();
  showDialog('browser-dialog');
  await refreshBrowserStatus();
}

async function runBrowserAction(fn, okText = '') {
  if (!native || browserBusy) return;
  browserBusy = true;
  setBrowserFeedback('');
  renderBrowserDialog();
  try {
    const res = await fn();
    if (res && res.settings) browserStatus = res;
    if (okText) setBrowserFeedback(okText, false);
    return res;
  } catch (err: any) {
    setBrowserFeedback(message(err), true);
  } finally {
    browserBusy = false;
    renderBrowserDialog();
  }
}

$('browser-control-menu').onclick = () => void openBrowserDialog();
$('browser-close').onclick = () => $('browser-dialog').close();
$('browser-open-plugins').onclick = () => {
  $('browser-dialog').close();
  void openPluginsDialog('presets');
};
$('browser-builtin-toggle').onchange = e => {
  const on = Boolean(e.target.checked);
  if (!on && browserDockOpen) setBrowserDockOpen(false);
  void runBrowserAction(() => action('browserUpdateSettings', { builtin: { enabled: on } }), on ? '已开启内置开发浏览器，默认折叠运行，可从右上角随时展开查看。' : '已关闭内置开发浏览器。');
};
$('browser-builtin-autoshow').onchange = e => {
  const on = Boolean(e.target.checked);
  void runBrowserAction(() => action('browserUpdateSettings', { builtin: { autoShow: on } }));
};
$('browser-builtin-show').onclick = () => {
  $('browser-dialog').close();
  setBrowserDockOpen(true);
};
$('browser-builtin-hide').onclick = () => {
  setBrowserDockOpen(false);
  void runBrowserAction(() => action('browserStatus'), '已收起侧边浏览器。');
};
$('browser-builtin-reset').onclick = () => {
  if (!confirm('确定清空内置开发浏览器的所有标签页、Cookie 和缓存？')) return;
  void runBrowserAction(async () => {
    await action('browserResetBuiltin');
    return action('browserStatus');
  }, '已清空内置开发浏览器会话数据。');
};

// --- Local MCP Plugins Management ---

function renderPluginsSummary() {
  const menuBtn = $('plugins-menu');
  const badge = $('account-plugins-badge');
  if (!menuBtn || !badge) return;
  menuBtn.hidden = !native;
  if (!native) return;
  const sum = pluginsStatus?.summary ?? state?.localPlugins;
  const enabled = Number(sum?.enabledCount ?? 0);
  const installed = Number(sum?.installedCount ?? 0);
  badge.textContent = enabled > 0 ? `${enabled} 个已启用` : (installed > 0 ? `${installed} 个已安装` : '未开启');
  badge.className = 'menu-badge' + (enabled > 0 ? ' accent' : '');
}

function setPluginsFeedback(text, isError = false) {
  pluginsFeedbackText = text || '';
  pluginsFeedbackIsError = Boolean(isError);
  const el = $('plugins-feedback');
  if (!el) return;
  el.textContent = pluginsFeedbackText;
  el.className = 'browser-feedback' + (pluginsFeedbackIsError ? ' error' : '');
  el.hidden = !pluginsFeedbackText;
}

function switchPluginsTab(nextTab) {
  pluginsTab = nextTab;
  for (const name of ['installed', 'presets', 'add']) {
    const active = name === pluginsTab;
    const btn = $(`plugins-tab-${name}`);
    const panel = $(`plugins-panel-${name}`);
    if (btn) {
      btn.className = 'plugins-tab' + (active ? ' active' : '');
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    if (panel) panel.hidden = !active;
  }
}

function syncPluginFormTransportUI() {
  const isHttp = $('plugin-f-transport').value === 'http';
  for (const el of document.querySelectorAll('#plugins-edit-form .plugin-stdio-only') as any) el.hidden = isHttp;
  for (const el of document.querySelectorAll('#plugins-edit-form .plugin-http-only') as any) el.hidden = !isHttp;
}

function resetPluginForm() {
  pluginsEditingId = null;
  $('plugins-form-title').textContent = '手动添加插件';
  $('plugins-form-reset').hidden = true;
  $('plugin-f-id').value = '';
  $('plugin-f-id').disabled = false;
  $('plugin-f-name').value = '';
  $('plugin-f-transport').value = 'stdio';
  $('plugin-f-access').value = 'full';
  $('plugin-f-category').value = 'general';
  $('plugin-f-timeout').value = '60';
  $('plugin-f-command').value = '';
  $('plugin-f-args').value = '';
  $('plugin-f-env').value = '';
  $('plugin-f-url').value = '';
  $('plugin-f-headers').value = '';
  if ($('plugin-f-oauth-client-id')) $('plugin-f-oauth-client-id').value = '';
  $('plugin-f-desc').value = '';
  syncPluginFormTransportUI();
}

function loadPluginIntoForm(plugin) {
  pluginsEditingId = plugin.id || null;
  $('plugins-form-title').textContent = pluginsEditingId ? `编辑插件：${plugin.name || plugin.id}` : '手动添加插件';
  $('plugins-form-reset').hidden = !pluginsEditingId;
  $('plugin-f-id').value = plugin.id || '';
  $('plugin-f-id').disabled = Boolean(pluginsEditingId);
  $('plugin-f-name').value = plugin.name || plugin.id || '';
  $('plugin-f-transport').value = plugin.transport === 'http' ? 'http' : 'stdio';
  $('plugin-f-access').value = plugin.access === 'read' ? 'read' : 'full';
  $('plugin-f-category').value = ['browser', 'computer-use', 'general'].includes(plugin.category) ? plugin.category : 'general';
  $('plugin-f-timeout').value = String(Math.round((plugin.timeoutMs || 60000) / 1000));
  $('plugin-f-command').value = plugin.command || '';
  $('plugin-f-args').value = Array.isArray(plugin.args) ? plugin.args.join('\n') : '';
  $('plugin-f-env').value = Object.entries(plugin.env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
  $('plugin-f-url').value = plugin.url || '';
  $('plugin-f-headers').value = Object.entries(plugin.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
  if ($('plugin-f-oauth-client-id')) $('plugin-f-oauth-client-id').value = plugin.oauthClientId || '';
  $('plugin-f-desc').value = plugin.description || '';
  syncPluginFormTransportUI();
  switchPluginsTab('add');
}

function parsePluginArgsInput(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  if (text.includes('\n')) {
    return text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  }
  const out: any[] = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(text))) {
    out.push(m[1] !== undefined ? m[1].replace(/\\"/g, '"') : (m[2] ?? m[3]));
  }
  return out;
}

function parseKvLines(raw, sep) {
  const out = {};
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(sep);
    if (idx <= 0) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function categoryMeta(cat) {
  if (cat === 'browser') return { label: '浏览器', cls: 'cat-browser' };
  if (cat === 'computer-use') return { label: 'Computer Use', cls: 'cat-computer' };
  return { label: '通用 MCP', cls: '' };
}

function renderPluginsRuntimes() {
  const box = $('plugins-runtimes');
  if (!box) return;
  const rt = pluginsStatus?.runtimes;
  if (!rt) { box.replaceChildren(); return; }
  const items = [
    ['Node', rt.node],
    ['npx', rt.npx],
    ['uvx', rt.uvx],
    ['Python', rt.python],
    ['Docker', rt.docker],
  ];
  box.replaceChildren(...items.map(([label, ok]) =>
    element('span', `${label} ${ok ? '✓' : '未检测到'}`, 'runtime-chip' + (ok ? ' ok' : ''))
  ));
}

function schedulePluginsOAuthPoll() {
  if (pluginsOAuthPollTimer) { clearTimeout(pluginsOAuthPollTimer); pluginsOAuthPollTimer = null; }
  const anyInFlight = Array.isArray(pluginsStatus?.plugins) && pluginsStatus.plugins.some(p => p.oauthInFlight);
  if (!anyInFlight || !native) return;
  pluginsOAuthPollTimer = setTimeout(() => {
    pluginsOAuthPollTimer = null;
    if (!native || pluginsBusy) return;
    void refreshPluginsStatus().then(() => {
      if (Array.isArray(pluginsStatus?.plugins) && pluginsStatus.plugins.some(p => p.oauthInFlight)) {
        schedulePluginsOAuthPoll();
      }
    });
  }, 2600);
}

function pluginOAuthBadgeMeta(plugin): { label: string; cls: string } | null {
  if (plugin.transport !== 'http') return null;
  if (plugin.oauthInFlight) return { label: 'OAuth 授权中…', cls: 'plugin-tag oauth-warn' };
  const st = plugin.oauth?.state;
  if (st === 'signed-in' || st === 'connected') return { label: 'OAuth 已登录', cls: 'plugin-tag oauth-ok' };
  if (st === 'expired') return { label: 'OAuth 已过期', cls: 'plugin-tag oauth-warn' };
  if (st === 'needed' || st === 'required' || plugin.runtime?.authRequired) return { label: '需要 OAuth 登录', cls: 'plugin-tag oauth-warn' };
  return null;
}

function pluginScopeLabel(plugin): string {
  const scope = plugin.workspaceScope || 'all';
  const count = Array.isArray(plugin.workspaceIds) ? plugin.workspaceIds.length : 0;
  if (scope === 'only') return `仅 ${count} 个项目`;
  if (scope === 'except') return `排除 ${count} 个项目`;
  return '';
}

function renderInstalledPlugins() {
  const box = $('plugins-installed-list');
  if (!box) return;
  const list = Array.isArray(pluginsStatus?.plugins) ? pluginsStatus.plugins : [];
  if (!list.length) {
    const empty = element('div', undefined, 'plugin-card');
    const p = element('p', '还没有安装任何本地插件。你可以切换到「推荐与开源市场」一键安装 Chrome 接管、Playwright 扩展、Computer Use，或在「智能粘贴 / 添加」直接粘贴远程 MCP URL、npx/uvx 命令或 JSON 配置。', 'plugin-hint');
    const acts = element('div', undefined, 'plugin-actions');
    const goPreset = element('button', '浏览推荐插件', 'primary');
    goPreset.type = 'button';
    goPreset.onclick = () => switchPluginsTab('presets');
    const goAdd = element('button', '智能粘贴添加', 'secondary');
    goAdd.type = 'button';
    goAdd.onclick = () => switchPluginsTab('add');
    acts.append(goPreset, goAdd);
    empty.append(p, acts);
    box.replaceChildren(empty);
    return;
  }

  const localProjects = (state?.projects || []).filter(p => !state?.deviceId || p.deviceId === state.deviceId);

  const cards = list.map(plugin => {
    const card = element('article', undefined, 'plugin-card');
    const head = element('div', undefined, 'plugin-card-head');
    const info = element('div', undefined, 'plugin-card-info');
    const titleRow = element('div', undefined, 'plugin-card-title');
    titleRow.append(element('strong', plugin.name));

    const cat = categoryMeta(plugin.category);
    titleRow.append(element('span', cat.label, 'plugin-tag ' + cat.cls));
    if (plugin.risk === 'high') titleRow.append(element('span', '高权限 · 桌面操控', 'plugin-tag risk-high'));
    if (plugin.access === 'read') titleRow.append(element('span', '只读', 'plugin-tag'));
    const scopeTag = pluginScopeLabel(plugin);
    if (scopeTag) titleRow.append(element('span', scopeTag, 'plugin-tag scope'));
    const oauthBadge = pluginOAuthBadgeMeta(plugin);
    if (oauthBadge) titleRow.append(element('span', oauthBadge.label, oauthBadge.cls));

    const st = plugin.runtime?.status || 'idle';
    const activeToolCount = (plugin.tools || []).filter(t => t.enabled).length;
    const resCount = Array.isArray(plugin.resources) ? plugin.resources.length : Number(plugin.runtime?.resourceCount || 0);
    const promptCount = Array.isArray(plugin.prompts) ? plugin.prompts.length : Number(plugin.runtime?.promptCount || 0);
    const extraMeta = [
      resCount > 0 ? `${resCount} 资源` : '',
      promptCount > 0 ? `${promptCount} 提示` : '',
    ].filter(Boolean).join(' · ');
    const pill = element('span', '', 'browser-pill');
    if (!plugin.enabled) {
      pill.textContent = '未开启';
    } else if (st === 'ready') {
      pill.textContent = `已连接 · ${activeToolCount} 工具${extraMeta ? ' · ' + extraMeta : ''}`;
      pill.classList.add('on');
    } else if (st === 'starting') {
      pill.textContent = '启动中…';
      pill.classList.add('warn');
    } else if (st === 'error') {
      pill.textContent = plugin.runtime?.authRequired ? '待授权' : '连接异常';
      pill.className = plugin.runtime?.authRequired ? 'plugin-tag oauth-warn' : 'plugin-tag err';
    } else {
      pill.textContent = '已开启 · 待连接';
      pill.classList.add('warn');
    }
    titleRow.append(pill);
    info.append(titleRow);

    if (plugin.description) info.append(element('p', plugin.description, 'browser-card-desc'));

    const toggleLabel = element('label', undefined, 'toggle-switch');
    toggleLabel.title = plugin.enabled ? '关闭插件' : '启用插件';
    const toggleInput = document.createElement('input');
    toggleInput.type = 'checkbox';
    toggleInput.checked = Boolean(plugin.enabled);
    toggleInput.disabled = pluginsBusy;
    toggleInput.setAttribute('aria-label', `开关插件 ${plugin.name}`);
    toggleInput.onchange = (e: any) => {
      const nextOn = Boolean(e.target.checked);
      if (nextOn && plugin.risk === 'high') {
        const ok = confirm(`「${plugin.name}」属于高权限插件（可直接操作你的屏幕、鼠标与键盘）。\n请确保你在电脑旁看管，随时可点击关闭或「全部停用」终止进程。\n\n确定启用吗？`);
        if (!ok) {
          e.target.checked = false;
          return;
        }
      }
      void runPluginAction(async () => {
        const res = await action('pluginsSetEnabled', { pluginId: plugin.id, enabled: nextOn });
        if (res?.status) pluginsStatus = res.status;
        if (!nextOn) setPluginsFeedback(`已关闭插件「${plugin.name}」。`, false);
        else if (res?.ok) setPluginsFeedback(`插件「${plugin.name}」已启用并连接成功。`, false);
        else setPluginsFeedback(`插件「${plugin.name}」启动失败：${message({ message: res?.error }) || res?.error || '请查看日志'}`, true);
        return res?.status ?? null;
      });
    };
    toggleLabel.append(toggleInput, element('span', undefined, 'toggle-track'));
    head.append(info, toggleLabel);
    card.append(head);

    const cmdText = plugin.transport === 'http'
      ? `HTTP ${plugin.url}`
      : `${plugin.command} ${(plugin.args || []).join(' ')}`.trim();
    card.append(element('div', cmdText, 'plugin-cmd'));

    if (plugin.setupHint) card.append(element('p', plugin.setupHint, 'plugin-hint'));
    if (plugin.runtime?.lastError) card.append(element('p', `错误：${plugin.runtime.lastError}`, 'plugin-err'));

    const acts = element('div', undefined, 'plugin-actions');
    if (plugin.transport === 'http') {
      const needAuth = plugin.oauth?.state === 'needed' || plugin.oauth?.state === 'required' || plugin.oauth?.state === 'expired' || plugin.runtime?.authRequired;
      const connectedOAuth = plugin.oauth?.state === 'signed-in' || plugin.oauth?.state === 'connected';
      const oauthBtn = element(
        'button',
        plugin.oauthInFlight ? '重新打开登录页' : (connectedOAuth ? '重新登录 OAuth' : '浏览器登录 OAuth'),
        needAuth ? 'primary' : 'secondary',
      );
      oauthBtn.type = 'button';
      oauthBtn.disabled = pluginsBusy;
      oauthBtn.onclick = () => {
        void runPluginAction(async () => {
          const res = await action('pluginsOAuthStart', { pluginId: plugin.id });
          if (res?.status) pluginsStatus = res.status;
          setPluginsFeedback(`已在浏览器打开「${plugin.name}」OAuth 授权页，完成登录后状态将自动刷新。`, false);
          schedulePluginsOAuthPoll();
          return res?.status ?? null;
        });
      };
      acts.append(oauthBtn);

      if (connectedOAuth || plugin.oauth?.state === 'expired') {
        const signOutBtn = element('button', '退出 OAuth', 'secondary');
        signOutBtn.type = 'button';
        signOutBtn.disabled = pluginsBusy;
        signOutBtn.onclick = () => {
          void runPluginAction(async () => {
            const res = await action('pluginsOAuthSignOut', { pluginId: plugin.id });
            if (res?.status) pluginsStatus = res.status;
            setPluginsFeedback(`已清除「${plugin.name}」的 OAuth 授权令牌。`, false);
            return res?.status ?? null;
          });
        };
        acts.append(signOutBtn);
      }
    }

    const testBtn = element('button', '测试 / 刷新', 'secondary');
    testBtn.type = 'button';
    testBtn.disabled = pluginsBusy;
    testBtn.onclick = () => {
      void runPluginAction(async () => {
        const res = await action('pluginsTest', { pluginId: plugin.id });
        if (res?.status) pluginsStatus = res.status;
        if (res?.ok) {
          pluginsExpandedTools.add(plugin.id);
          const extra = [
            res.resourceCount ? `${res.resourceCount} 个资源` : '',
            res.promptCount ? `${res.promptCount} 个提示词` : '',
          ].filter(Boolean).join('、');
          setPluginsFeedback(`连接成功：发现 ${res.toolCount ?? 0} 个工具${extra ? '、' + extra : ''}。`, false);
        } else {
          pluginsExpandedLogs.add(plugin.id);
          setPluginsFeedback(`测试失败：${message({ message: res?.error }) || res?.error || '请查看日志'}`, true);
        }
        return res?.status ?? null;
      });
    };

    const toolsOpen = pluginsExpandedTools.has(plugin.id);
    const capCountLabel = resCount + promptCount > 0 ? `${(plugin.tools || []).length}+${resCount + promptCount}` : String((plugin.tools || []).length);
    const toolsBtn = element('button', `${toolsOpen ? '收起能力' : '能力'} (${capCountLabel})`, 'secondary');
    toolsBtn.type = 'button';
    toolsBtn.disabled = pluginsBusy;
    toolsBtn.onclick = () => {
      if (pluginsExpandedTools.has(plugin.id)) pluginsExpandedTools.delete(plugin.id);
      else pluginsExpandedTools.add(plugin.id);
      renderPluginsDialog();
    };

    const scopeOpen = pluginsExpandedScope.has(plugin.id);
    const scopeBtn = element('button', scopeOpen ? '收起范围' : (scopeTag || '生效项目'), 'secondary');
    scopeBtn.type = 'button';
    scopeBtn.disabled = pluginsBusy;
    scopeBtn.onclick = () => {
      if (pluginsExpandedScope.has(plugin.id)) {
        pluginsExpandedScope.delete(plugin.id);
        pluginsScopeDrafts.delete(plugin.id);
      } else {
        pluginsExpandedScope.add(plugin.id);
        pluginsScopeDrafts.set(plugin.id, {
          scope: plugin.workspaceScope || 'all',
          workspaceIds: [...(plugin.workspaceIds || [])],
        });
      }
      renderPluginsDialog();
    };

    const logsOpen = pluginsExpandedLogs.has(plugin.id);
    const logsBtn = element('button', logsOpen ? '收起日志' : '日志', 'secondary');
    logsBtn.type = 'button';
    logsBtn.disabled = pluginsBusy;
    logsBtn.onclick = () => {
      if (pluginsExpandedLogs.has(plugin.id)) pluginsExpandedLogs.delete(plugin.id);
      else pluginsExpandedLogs.add(plugin.id);
      renderPluginsDialog();
    };

    const editBtn = element('button', '编辑', 'secondary');
    editBtn.type = 'button';
    editBtn.disabled = pluginsBusy;
    editBtn.onclick = () => loadPluginIntoForm(plugin);

    const delBtn = element('button', '删除', 'secondary danger-btn');
    delBtn.type = 'button';
    delBtn.disabled = pluginsBusy;
    delBtn.onclick = () => {
      if (!confirm(`确定删除插件「${plugin.name}」吗？`)) return;
      void runPluginAction(async () => {
        const res = await action('pluginsDelete', { pluginId: plugin.id });
        pluginsExpandedTools.delete(plugin.id);
        pluginsExpandedLogs.delete(plugin.id);
        pluginsExpandedScope.delete(plugin.id);
        pluginsScopeDrafts.delete(plugin.id);
        setPluginsFeedback(`已删除插件「${plugin.name}」。`, false);
        return res?.status ?? null;
      });
    };

    acts.append(testBtn, toolsBtn, scopeBtn, logsBtn, editBtn, delBtn);
    card.append(acts);

    if (scopeOpen) {
      const draft = pluginsScopeDrafts.get(plugin.id) || {
        scope: (plugin.workspaceScope || 'all') as 'all' | 'only' | 'except',
        workspaceIds: [...(plugin.workspaceIds || [])],
      };
      pluginsScopeDrafts.set(plugin.id, draft);
      const sBox = element('div', undefined, 'plugin-scope-box');
      const radios = element('div', undefined, 'plugin-scope-radios');
      const scopeOptions: Array<['all' | 'only' | 'except', string]> = [
        ['all', '全部项目'],
        ['only', '仅选定项目'],
        ['except', '排除选定项目'],
      ];
      for (const [val, label] of scopeOptions) {
        const rLab = element('label', undefined, 'plugin-scope-radio');
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = `plugin-scope-${plugin.id}`;
        radio.value = val;
        radio.checked = draft.scope === val;
        radio.disabled = pluginsBusy;
        radio.onchange = () => {
          draft.scope = val;
          renderPluginsDialog();
        };
        rLab.append(radio, element('span', label));
        radios.append(rLab);
      }
      sBox.append(radios);

      if (draft.scope !== 'all') {
        const pList = element('div', undefined, 'plugin-scope-list');
        if (!localProjects.length) {
          pList.append(element('span', '当前设备尚未添加本地项目。', 'plugin-hint'));
        } else {
          const picked = new Set(draft.workspaceIds);
          for (const lp of localProjects) {
            const row = element('label', undefined, 'plugin-scope-item');
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = picked.has(lp.id);
            cb.disabled = pluginsBusy;
            cb.onchange = (e: any) => {
              if (e.target.checked) picked.add(lp.id);
              else picked.delete(lp.id);
              draft.workspaceIds = [...picked];
            };
            row.append(cb, element('span', lp.label || lp.id));
            if (lp.localPath) row.append(element('small', lp.localPath));
            pList.append(row);
          }
        }
        sBox.append(pList);
      }

      const foot = element('div', undefined, 'plugin-scope-foot');
      foot.append(element('span', draft.scope === 'all' ? '对所有本地项目生效' : (draft.scope === 'only' ? '仅在勾选的项目中暴露此插件' : '除勾选项目外均暴露此插件'), 'plugin-hint'));
      const saveScopeBtn = element('button', '保存范围', 'primary');
      saveScopeBtn.type = 'button';
      saveScopeBtn.disabled = pluginsBusy;
      saveScopeBtn.onclick = () => {
        void runPluginAction(async () => {
          const res = await action('pluginsSetWorkspaceScope', {
            pluginId: plugin.id,
            workspaceScope: draft.scope,
            workspaceIds: draft.scope === 'all' ? [] : draft.workspaceIds,
          });
          pluginsExpandedScope.delete(plugin.id);
          pluginsScopeDrafts.delete(plugin.id);
          setPluginsFeedback(`已更新「${plugin.name}」的生效项目范围。`, false);
          return res?.status ?? null;
        });
      };
      foot.append(saveScopeBtn);
      sBox.append(foot);
      card.append(sBox);
    }

    if (toolsOpen) {
      const tBox = element('div', undefined, 'plugin-tools-box');
      if (!plugin.tools?.length && !plugin.resources?.length && !plugin.prompts?.length) {
        tBox.append(element('span', '尚未拉取到工具、资源或提示词列表，请先点击「测试 / 刷新」或开启插件。', 'plugin-hint'));
      } else {
        for (const t of (plugin.tools || [])) {
          const row = element('label', undefined, 'plugin-tool-row');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = Boolean(t.enabled);
          cb.disabled = pluginsBusy || Boolean(t.blockedByReadOnly);
          cb.onchange = (e: any) => {
            const on = Boolean(e.target.checked);
            void runPluginAction(async () => {
              const res = await action('pluginsSetToolEnabled', { pluginId: plugin.id, toolName: t.name, enabled: on });
              return res?.status ?? null;
            });
          };
          const meta = element('div', undefined, 'plugin-tool-meta');
          meta.append(element('span', t.name + (t.readOnly ? ' [只读]' : '') + (t.blockedByReadOnly ? '（当前只读模式已屏蔽）' : ''), 'plugin-tool-name'));
          if (t.description) meta.append(element('span', t.description, 'plugin-tool-desc'));
          row.append(cb, meta);
          tBox.append(row);
        }
        if (plugin.resources?.length) {
          tBox.append(element('div', `MCP 资源 Resources (${plugin.resources.length})`, 'plugin-sub-heading'));
          for (const r of plugin.resources) {
            const m = element('div', undefined, 'plugin-meta-row');
            m.append(element('code', r.uri || r.name));
            if (r.description || (r.name && r.name !== r.uri)) {
              m.append(element('span', [r.name !== r.uri ? r.name : '', r.description].filter(Boolean).join(' — '), 'plugin-tool-desc'));
            }
            tBox.append(m);
          }
        }
        if (plugin.prompts?.length) {
          tBox.append(element('div', `MCP 提示词 Prompts (${plugin.prompts.length})`, 'plugin-sub-heading'));
          for (const pr of plugin.prompts) {
            const m = element('div', undefined, 'plugin-meta-row');
            m.append(element('code', pr.name));
            if (pr.description) m.append(element('span', pr.description, 'plugin-tool-desc'));
            tBox.append(m);
          }
        }
      }
      card.append(tBox);
    }

    if (logsOpen) {
      const logLines = (plugin.logs || []).map(l => l.text).join('\n');
      card.append(element('pre', logLines || '暂无运行日志。', 'plugin-log-box'));
    }

    return card;
  });

  box.replaceChildren(...cards);
  schedulePluginsOAuthPoll();
}

function renderPresetsAndRegistry() {
  const presetsBox = $('plugins-presets-list');
  if (presetsBox) {
    const presets = Array.isArray(pluginsStatus?.presets) ? pluginsStatus.presets : [];
    const installedByPreset = new Map((pluginsStatus?.plugins || []).filter(p => p.presetId).map(p => [p.presetId, p]));
    const installedIds = new Set((pluginsStatus?.plugins || []).map(p => p.id));

    presetsBox.replaceChildren(...presets.map(preset => {
      const card = element('article', undefined, 'plugin-card');
      const head = element('div', undefined, 'plugin-card-head');
      const info = element('div', undefined, 'plugin-card-info');
      const titleRow = element('div', undefined, 'plugin-card-title');
      titleRow.append(element('strong', preset.name));
      const cat = categoryMeta(preset.category);
      titleRow.append(element('span', cat.label, 'plugin-tag ' + cat.cls));
      if (preset.risk === 'high') titleRow.append(element('span', '高权限', 'plugin-tag risk-high'));
      if (preset.runtimeHint) titleRow.append(element('span', `需 ${preset.runtimeHint}`, 'plugin-tag'));
      info.append(titleRow, element('p', preset.description, 'browser-card-desc'));

      const already = installedByPreset.get(preset.presetId) || (installedIds.has(preset.id) ? { id: preset.id } : null);
      const btn = element('button', already ? '已添加 · 去管理' : '一键添加', already ? 'secondary' : 'primary');
      btn.type = 'button';
      btn.disabled = pluginsBusy;
      btn.onclick = () => {
        if (already) {
          switchPluginsTab('installed');
          return;
        }
        void runPluginAction(async () => {
          const res = await action('pluginsInstallPreset', { presetId: preset.presetId });
          switchPluginsTab('installed');
          setPluginsFeedback(`已添加「${preset.name}」，请按提示完成前置准备后打开开关启用。`, false);
          return res?.status ?? null;
        });
      };

      head.append(info, btn);
      card.append(head);
      if (preset.setupHint) card.append(element('p', preset.setupHint, 'plugin-hint'));
      return card;
    }));
  }

  const regBox = $('plugins-registry-results');
  if (regBox) {
    if (pluginsRegistrySearching) {
      regBox.replaceChildren(element('p', '正在查询官方 MCP Registry…', 'plugin-hint'));
    } else if (pluginsRegistryError) {
      regBox.replaceChildren(element('p', message({ message: pluginsRegistryError }), 'plugin-err'));
    } else if (!pluginsRegistryResults.length) {
      regBox.replaceChildren(element('p', '输入关键词搜索开源 MCP Server（来自 registry.modelcontextprotocol.io），支持一键带入安装。', 'plugin-hint'));
    } else {
      regBox.replaceChildren(...pluginsRegistryResults.map(item => {
        const card = element('article', undefined, 'plugin-card');
        const head = element('div', undefined, 'plugin-card-head');
        const info = element('div', undefined, 'plugin-card-info');
        const titleRow = element('div', undefined, 'plugin-card-title');
        titleRow.append(element('strong', item.name));
        titleRow.append(element('span', item.transport === 'http' ? 'HTTP' : item.runtimeHint || 'stdio', 'plugin-tag'));
        info.append(titleRow);
        if (item.description) info.append(element('p', item.description, 'browser-card-desc'));
        const cmdPreview = item.transport === 'http' ? item.url : `${item.command} ${(item.args || []).join(' ')}`;
        info.append(element('div', cmdPreview, 'plugin-cmd'));

        const addBtn = element('button', '填入安装', 'secondary');
        addBtn.type = 'button';
        addBtn.disabled = pluginsBusy;
        addBtn.onclick = () => {
          const rawSlug = String(item.registryName || item.name || 'mcp').split('/').pop()!.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 20) || 'mcp-plugin';
          loadPluginIntoForm({
            id: rawSlug,
            name: item.name,
            description: item.description,
            transport: item.transport,
            command: item.command || '',
            args: item.args || [],
            url: item.url || '',
            env: Object.fromEntries((item.envKeys || []).map(k => [k, ''])),
            category: 'general',
            access: 'full',
          });
          setPluginsFeedback(`已从 Registry 带入「${item.name}」配置，如有需要请补充环境变量后保存。`, false);
        };
        head.append(info, addBtn);
        card.append(head);
        return card;
      }));
    }
  }
}

function renderPluginsDialog() {
  const warning = $('plugin-protection');
  warning.textContent = pluginsStatus?.protectionWarning || '';
  warning.hidden = !warning.textContent;
  renderPluginsRuntimes();
  renderInstalledPlugins();
  renderPresetsAndRegistry();
  const hasAnyEnabled = (pluginsStatus?.summary?.enabledCount ?? 0) > 0;
  const disableBtn = $('plugins-disable-all');
  if (disableBtn) disableBtn.disabled = pluginsBusy || !hasAnyEnabled;
  const importBtn = $('plugins-import-btn');
  if (importBtn) importBtn.disabled = pluginsBusy;
  const saveBtn = $('plugins-form-save');
  if (saveBtn) saveBtn.disabled = pluginsBusy;
  const regBtn = $('plugins-registry-btn');
  if (regBtn) regBtn.disabled = pluginsBusy || pluginsRegistrySearching;
  renderPluginsSummary();
  renderDockPluginsPanel();
}

async function refreshPluginsStatus() {
  if (!native || !state?.user) return;
  const ownerEpoch = accountEpoch;
  try {
    const res = await action('pluginsStatus');
    if (ownerEpoch !== accountEpoch) return;
    pluginsStatus = res;
    if (pluginsStatus?.summary && state) state.localPlugins = pluginsStatus.summary;
    renderPluginsDialog();
  } catch (err: any) {
    setPluginsFeedback(message(err), true);
  }
}

async function openPluginsDialog(initialTab = 'installed') {
  if (!native || busy) return;
  $('account-dialog').close();
  setPluginsFeedback('');
  switchPluginsTab(initialTab);
  renderPluginsDialog();
  showDialog('plugins-dialog');
  await refreshPluginsStatus();
}

async function runPluginAction(fn) {
  if (!native || pluginsBusy) return;
  pluginsBusy = true;
  renderPluginsDialog();
  try {
    const ownerEpoch = accountEpoch;
    const nextStatus = await fn();
    if (ownerEpoch !== accountEpoch) return;
    if (nextStatus && nextStatus.plugins) {
      pluginsStatus = nextStatus;
      if (state) state.localPlugins = nextStatus.summary;
    }
  } catch (err: any) {
    setPluginsFeedback(message(err), true);
  } finally {
    pluginsBusy = false;
    renderPluginsDialog();
    renderDockPluginsPanel();
  }
}

$('plugins-menu').onclick = () => void openPluginsDialog('installed');
$('plugins-close').onclick = () => $('plugins-dialog').close();
$('plugins-tab-installed').onclick = () => switchPluginsTab('installed');
$('plugins-tab-presets').onclick = () => switchPluginsTab('presets');
$('plugins-tab-add').onclick = () => switchPluginsTab('add');
$('plugin-f-transport').onchange = () => syncPluginFormTransportUI();
$('plugins-form-reset').onclick = () => resetPluginForm();

$('plugins-disable-all').onclick = () => {
  void runPluginAction(async () => {
    const res = await action('pluginsDisableAll');
    setPluginsFeedback('已立即停用全部本地插件并终止所有插件进程。', false);
    return res?.status ?? null;
  });
};

$('plugins-import-btn').onclick = () => {
  const raw = $('plugins-import-json').value.trim();
  if (!raw) {
    setPluginsFeedback('请先粘贴远程 MCP URL、启动命令或 JSON 配置。', true);
    return;
  }
  void runPluginAction(async () => {
    const res = await action('pluginsImportJson', { json: raw });
    $('plugins-import-json').value = '';
    switchPluginsTab('installed');
    setPluginsFeedback(`已智能识别并导入 ${(res?.added || []).length} 个插件（默认未开启，请确认后开启或完成 OAuth 登录）。`, false);
    return res?.status ?? null;
  });
};

$('plugins-edit-form').onsubmit = e => {
  e.preventDefault();
  const transport = $('plugin-f-transport').value;
  const id = $('plugin-f-id').value.trim().toLowerCase();
  const name = $('plugin-f-name').value.trim() || id;
  const category = $('plugin-f-category').value;
  const access = $('plugin-f-access').value;
  const timeoutSec = Math.min(120, Math.max(5, Number($('plugin-f-timeout').value) || 60));
  const description = $('plugin-f-desc').value.trim();
  const existing = pluginsEditingId ? (pluginsStatus?.plugins || []).find(p => p.id === pluginsEditingId) : null;

  const payload = {
    id,
    name,
    description,
    category,
    risk: category === 'computer-use' ? 'high' : category === 'browser' ? 'medium' : 'low',
    access,
    enabled: existing ? Boolean(existing.enabled) : false,
    ...(existing ? { workspaceScope: existing.workspaceScope || 'all', workspaceIds: existing.workspaceIds || [] } : {}),
    transport,
    timeoutMs: timeoutSec * 1000,
    ...(transport === 'stdio'
      ? {
          command: $('plugin-f-command').value.trim(),
          args: parsePluginArgsInput($('plugin-f-args').value),
          env: parseKvLines($('plugin-f-env').value, '='),
        }
      : {
          url: $('plugin-f-url').value.trim(),
          headers: parseKvLines($('plugin-f-headers').value, ':'),
          oauthClientId: ($('plugin-f-oauth-client-id')?.value || '').trim(),
        }),
  };

  void runPluginAction(async () => {
    const res = await action('pluginsSave', { plugin: payload });
    resetPluginForm();
    switchPluginsTab('installed');
    setPluginsFeedback(`已保存插件「${name}」。`, false);
    return res?.status ?? null;
  });
};

$('plugins-registry-form').onsubmit = async e => {
  e.preventDefault();
  if (!native || pluginsRegistrySearching) return;
  pluginsRegistrySearching = true;
  pluginsRegistryError = '';
  renderPluginsDialog();
  try {
    const res = await action('pluginsSearchRegistry', { query: $('plugins-registry-input').value.trim() });
    if (res?.ok) {
      pluginsRegistryResults = Array.isArray(res.items) ? res.items : [];
      if (!pluginsRegistryResults.length) pluginsRegistryError = '未找到匹配的开源 MCP 插件，试试其他英文关键词。';
    } else {
      pluginsRegistryResults = [];
      pluginsRegistryError = res?.error || 'REGISTRY_UNAVAILABLE';
    }
  } catch (err: any) {
    pluginsRegistryResults = [];
    pluginsRegistryError = err?.message || 'REGISTRY_UNAVAILABLE';
  } finally {
    pluginsRegistrySearching = false;
    renderPluginsDialog();
  }
};
syncPluginFormTransportUI();

function isRealDockUrl(url) {
  return Boolean(url && url !== 'about:blank' && (url.startsWith('http://') || url.startsWith('https://')));
}

function normalizeDockUrlInput(raw) {
  const v = String(raw || '').trim();
  if (!v) return '';
  if (v === 'about:blank') return 'about:blank';
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(v)
    ? v
    : (/^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|(?:\d{1,3}\.){3}\d{1,3})(?::\d+)?(?:\/|$)/i.test(v) ? 'http://' + v : 'https://' + v);
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.href;
  } catch {
    return '';
  }
}

function isBuiltinBrowserEnabled() {
  if (browserStatus?.settings?.builtin) return Boolean(browserStatus.settings.builtin.enabled);
  return Boolean(state?.localBrowser?.builtin?.enabled);
}

function isBrowserDockCovered() {
  if (!native || !state?.user || $('app').hidden || tab !== 'chat') return true;
  if (activeDialog()) return true;
  if (ctxPopoverOpen) return true;
  if ($('app').classList.contains('drawer')) return true;
  if (browserDockDragging) return true;
  if (railResizing) return true;
  return false;
}

function applySavedBrowserDockWidth() {
  const dock = $('browser-dock');
  if (!dock) return;
  try {
    const saved = Number(localStorage.getItem(BROWSER_DOCK_WIDTH_KEY));
    if (Number.isFinite(saved) && saved >= 320 && saved <= 1200) {
      dock.style.setProperty('--browser-dock-width', `${Math.round(saved)}px`);
    }
  } catch {}
}

function syncBrowserDockNow(force = false) {
  if (!native) return;
  const canShow = Boolean(state?.user && !$('app').hidden && tab === 'chat' && (isBuiltinBrowserEnabled() || browserDockState?.hasActivePage));
  const open = Boolean(canShow && browserDockOpen && toolDockTab === 'browser');
  const covered = !open || isBrowserDockCovered();
  let bounds;
  if (open) {
    const vp = $('browser-viewport');
    if (vp) {
      const r = vp.getBoundingClientRect();
      if (r.width >= 1 && r.height >= 1) {
        bounds = {
          x: Math.max(0, Math.round(r.left)),
          y: Math.max(0, Math.round(r.top)),
          width: Math.max(0, Math.round(r.width)),
          height: Math.max(0, Math.round(r.height)),
        };
      }
    }
  }
  const payload = bounds ? { open, covered, bounds } : { open, covered };
  const key = JSON.stringify(payload);
  if (!force && key === browserDockLastSyncKey) return;
  browserDockLastSyncKey = key;
  void action('browserDockSync', payload).then(snap => {
    if (snap && typeof snap === 'object' && snap.connected) {
      browserDockState = snap;
      renderBrowserDockChromeOnly();
    }
  }).catch(() => {});
}

function scheduleBrowserDockSync(force = false) {
  if (!native) return;
  if (force) browserDockLastSyncKey = '';
  if (browserDockSyncRaf !== null) return;
  browserDockSyncRaf = requestAnimationFrame(() => {
    browserDockSyncRaf = null;
    syncBrowserDockNow(force);
  });
}

function canUseDockBrowserTab() {
  return Boolean(native && (isBuiltinBrowserEnabled() || browserDockState?.hasActivePage));
}

function resolveAvailableDockTab(preferred?: 'files' | 'browser' | 'plugins' | 'memory'): 'files' | 'browser' | 'plugins' | 'memory' {
  if (preferred === 'files') return 'files';
  if (preferred === 'browser' && canUseDockBrowserTab()) return 'browser';
  if (preferred === 'plugins') return 'plugins';
  if (preferred === 'memory') return 'memory';
  if (toolDockTab === 'files') return 'files';
  if (toolDockTab === 'browser' && canUseDockBrowserTab()) return 'browser';
  if (toolDockTab === 'plugins') return 'plugins';
  if (canUseDockBrowserTab()) return 'browser';
  if (native) return 'plugins';
  return 'files';
}

function setToolDockTab(nextTab: 'files' | 'browser' | 'plugins' | 'memory') {
  toolDockTab = resolveAvailableDockTab(nextTab);
  if (toolDockTab === 'memory') dockMemoryLoadedKey = '';
  renderBrowserDockUI();
  scheduleBrowserDockSync(true);
  if (browserDockOpen && toolDockTab === 'plugins' && native && (!project() || isLocal(project())) && !pluginsStatus && !pluginsBusy) {
    void refreshPluginsStatus();
  }
}

function setBrowserDockOpen(open: boolean, preferredTab?: 'files' | 'browser' | 'plugins' | 'memory') {
  const next = Boolean(open);
  if (next) {
    toolDockTab = resolveAvailableDockTab(preferredTab ?? toolDockTab);
    if (toolDockTab === 'memory') dockMemoryLoadedKey = '';
    if (!narrow.matches && window.innerWidth < 1180) {
      $('app').classList.add('folded');
    }
  }
  browserDockOpen = next;
  renderBrowserDockUI();
  scheduleBrowserDockSync(true);
  if (next && toolDockTab === 'plugins' && native && (!project() || isLocal(project())) && !pluginsStatus && !pluginsBusy) {
    void refreshPluginsStatus();
  }
}

function renderDockContextCard() {
  const card = document.querySelector('#dock-panel-memory .dock-ctx-card');
  const pctEl = $('dock-ctx-pct');
  const fillEl = $('dock-ctx-fill');
  const usageEl = $('dock-ctx-usage');
  const btn = $('dock-ctx-compact-btn');
  const label = $('dock-ctx-compact-label');
  const stEl = $('dock-ctx-status');
  if (!card || !pctEl || !fillEl || !usageEl || !btn) return;
  const s = thread();
  const eng = activeEngine();
  const hasAI = Boolean(eng && eng !== 'mock');
  if (!state?.user || !s || !hasAI) {
    card.className = 'dock-card dock-ctx-card';
    pctEl.textContent = '—';
    fillEl.style.width = '0%';
    usageEl.textContent = '选择或发起对话后查看当前会话上下文用量';
    btn.disabled = true;
    if (label) label.textContent = '压缩上下文';
    if (stEl) stEl.textContent = '';
    return;
  }
  const ctx = resolveSessionContext(s);
  const hasUsed = Boolean(ctx && typeof ctx.used === 'number');
  const win = ctx?.window ?? null;
  const pct = hasUsed && win > 0 ? Math.min(100, Math.max(0, Math.round((ctx.used / win) * 100))) : null;
  const level = pct == null ? '' : pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : '';
  const isCompacting = Boolean(compactingSessionId === s.id || s.compacting);
  card.className = 'dock-card dock-ctx-card' + (level ? ' ' + level : '');
  pctEl.textContent = pct != null ? pct + '%' : '—';
  fillEl.style.width = (pct ?? 0) + '%';
  usageEl.textContent = hasUsed
    ? (win ? `已使用 ${formatTokenCount(ctx.used)} / ${formatTokenCount(win)} tokens` : `已使用 ${formatTokenCount(ctx.used)} tokens`)
    : '发送一条消息后自动统计上下文用量';
  const hasThread = Boolean(s.codexThreadId || s.agySessionId || s.claudeSessionId);
  btn.disabled = !online || busy || isCompacting || Boolean(s.activeTurn) || !hasThread;
  if (label) label.textContent = isCompacting ? '正在压缩…' : '压缩上下文';
  if (stEl) {
    const showStatus = compactStatusSessionId === s.id && Boolean(compactStatusText);
    stEl.textContent = showStatus ? compactStatusText : (ctx?.compactedAt ? '已压缩历史上下文' : '');
  }
}

function renderDockProjectMcpSection() {
  const sec = $('dock-project-mcp-section');
  const listEl = $('dock-project-mcp-list');
  const importAllBtn = $('dock-project-mcp-import-all');
  if (!sec || !listEl) return;
  const p = project();
  const isLocalProject = isLocal(p);
  const cfgs = isLocalProject && Array.isArray(p?.projectMcpConfigs) ? p.projectMcpConfigs : [];
  sec.hidden = cfgs.length === 0;
  if (!cfgs.length) {
    listEl.replaceChildren();
    return;
  }
  if (importAllBtn) {
    importAllBtn.disabled = pluginsBusy;
    importAllBtn.onclick = () => {
      void runPluginAction(async () => {
        const res = await action('pluginsImportProjectMcp', { workspaceId: p.id });
        const n = (res?.added || []).length;
        showRemoteToast(`已从项目配置导入 ${n} 个 MCP 插件（默认关闭，仅当前项目）`);
        return res?.status ?? null;
      });
    };
  }
  listEl.replaceChildren(...cfgs.map(cfg => {
    const row = element('article', undefined, 'dock-project-mcp-row');
    const head = element('div', undefined, 'dock-plugin-head');
    const titleWrap = element('div', undefined, 'dock-plugin-title');
    titleWrap.append(element('strong', cfg.name || 'mcp'));
    titleWrap.append(element('span', cfg.sourceFile || '.mcp.json', 'plugin-tag'));
    const importBtn = element('button', '导入', 'dock-link-btn');
    importBtn.type = 'button';
    importBtn.disabled = pluginsBusy;
    importBtn.onclick = () => {
      void runPluginAction(async () => {
        const res = await action('pluginsImportProjectMcp', {
          workspaceId: p.id,
          serverName: cfg.name,
          sourceFile: cfg.sourceFile,
        });
        showRemoteToast(`已导入项目插件「${cfg.name}」（默认关闭，仅当前项目）`);
        return res?.status ?? null;
      });
    };
    head.append(titleWrap, importBtn);
    row.append(head);
    const preview = cfg.transport === 'http' ? (cfg.url || 'HTTP') : (cfg.commandPreview || 'stdio');
    row.append(element('div', preview, 'plugin-cmd'));
    const secretsMeta = [
      Array.isArray(cfg.envKeys) && cfg.envKeys.length ? `环境变量: ${cfg.envKeys.join(', ')}` : '',
      Array.isArray(cfg.headerKeys) && cfg.headerKeys.length ? `请求头: ${cfg.headerKeys.join(', ')}` : '',
    ].filter(Boolean).join(' · ');
    if (secretsMeta) row.append(element('p', secretsMeta, 'dock-plugin-desc'));
    return row;
  }));
}

function renderDockPluginsPanel() {
  const listEl = $('dock-plugins-list');
  const summaryEl = $('dock-plugins-summary');
  const badgeEl = $('dock-plugins-badge');
  if (!listEl) return;
  const p = project();
  const local = native && (!p || isLocal(p));
  $('dock-plugins-manage').hidden = !local;
  $('dock-plugins-title').textContent = local ? '本地 MCP 插件与工具' : '项目 MCP 插件与工具';
  if (!local) {
    const remote = isRemoteAuthorized(p) && online ? p.plugins : null;
    const active = Array.isArray(remote?.active) ? remote.active : [];
    badgeEl.hidden = !active.length;
    badgeEl.textContent = String(active.length);
    summaryEl.textContent = remote
      ? '已启用 ' + active.length + ' 个插件 · ' + Number(remote.toolCount || 0) + ' 个工具 · 仅查看'
      : '暂无项目插件状态';
    listEl.replaceChildren(...active.map(plugin => {
      const card = element('article', undefined, 'dock-plugin-row');
      const label = ({ ready: '已连接', starting: '连接中', error: '异常', idle: '待连接' })[plugin.status] || '未连接';
      card.append(element('strong', plugin.name || plugin.id),
        element('p', [label, Number(plugin.toolCount || 0) + ' 工具', Number(plugin.resourceCount || 0) + ' 资源',
          Number(plugin.promptCount || 0) + ' 提示'].join(' · '), 'dock-plugin-desc'));
      return card;
    }));
    if (!active.length) listEl.append(element('p', remote ? '当前项目没有启用的插件。' : '请选择在线且已授权的项目。插件由执行设备管理。', 'list-empty'));
    renderDockProjectMcpSection();
    return;
  }
  const sum = pluginsStatus?.summary ?? state?.localPlugins ?? null;
  const enabledCount = Number(sum?.enabledCount ?? 0);
  if (badgeEl) {
    badgeEl.hidden = enabledCount <= 0;
    badgeEl.textContent = String(enabledCount);
  }
  if (summaryEl) {
    summaryEl.textContent = sum
      ? `已启用 ${enabledCount} / ${Number(sum.totalCount ?? pluginsStatus?.plugins?.length ?? 0)} 个插件 · ${Number(sum.toolCount ?? 0)} 个工具`
      : '本机 MCP 插件与工具';
  }
  const items = Array.isArray(pluginsStatus?.plugins) ? pluginsStatus.plugins : [];
  if (!items.length) {
    const empty = element('div', undefined, 'dock-card');
    empty.append(
      element('p', pluginsStatus ? '尚未安装本地 MCP 插件。可点击右上角「管理」从预设、智能粘贴或官方 Registry 一键安装。' : '正在读取本机插件列表…', 'dock-plugin-desc'),
    );
    listEl.replaceChildren(empty);
    renderDockProjectMcpSection();
    return;
  }
  listEl.replaceChildren(...items.map(plugin => {
    const card = element('article', undefined, 'dock-plugin-row');
    const head = element('div', undefined, 'dock-plugin-head');
    const titleWrap = element('div', undefined, 'dock-plugin-title');
    titleWrap.append(element('strong', plugin.name || plugin.id));
    const st = plugin.runtime?.status || 'idle';
    const oauthBadge = pluginOAuthBadgeMeta(plugin);
    if (oauthBadge) {
      titleWrap.append(element('span', oauthBadge.label, oauthBadge.cls));
    } else if (plugin.enabled && st === 'ready') {
      titleWrap.append(element('span', '已连接', 'browser-pill on'));
    } else if (plugin.enabled && st === 'starting') {
      titleWrap.append(element('span', '启动中', 'browser-pill warn'));
    } else if (plugin.enabled && st === 'error') {
      titleWrap.append(element('span', '异常', 'browser-pill warn'));
    }
    const toggleLabel = element('label', undefined, 'toggle-switch');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(plugin.enabled);
    cb.disabled = pluginsBusy;
    cb.setAttribute('aria-label', `切换插件 ${plugin.name || plugin.id}`);
    cb.onchange = (e: any) => {
      const nextOn = Boolean(e.target.checked);
      if (nextOn && plugin.risk === 'high') {
        const ok = confirm(`「${plugin.name}」属于高权限插件。确定启用吗？`);
        if (!ok) { e.target.checked = false; return; }
      }
      void runPluginAction(async () => {
        const res = await action('pluginsSetEnabled', { pluginId: plugin.id, enabled: nextOn });
        if (res?.status) pluginsStatus = res.status;
        return res?.status ?? null;
      });
    };
    toggleLabel.append(cb, element('span', undefined, 'toggle-track'));
    head.append(titleWrap, toggleLabel);
    card.append(head);
    if (plugin.description) card.append(element('p', plugin.description, 'dock-plugin-desc'));
    const foot = element('div', undefined, 'dock-plugin-foot');
    const enabledTools = (plugin.tools || []).filter(t => t.enabled && !t.blockedByReadOnly).length;
    const resCount = Array.isArray(plugin.resources) ? plugin.resources.length : Number(plugin.runtime?.resourceCount || 0);
    const promptCount = Array.isArray(plugin.prompts) ? plugin.prompts.length : Number(plugin.runtime?.promptCount || 0);
    const scopeTag = pluginScopeLabel(plugin);
    const footParts = [
      plugin.transport === 'http' ? 'HTTP' : 'stdio',
      `${enabledTools} 工具`,
      resCount > 0 ? `${resCount} 资源` : '',
      promptCount > 0 ? `${promptCount} 提示` : '',
      scopeTag,
    ].filter(Boolean);
    foot.append(element('span', footParts.join(' · ')));

    const footActs = element('div', undefined, 'dock-plugin-foot-actions');
    if (plugin.transport === 'http' && (plugin.oauth?.state === 'needed' || plugin.oauth?.state === 'required' || plugin.oauth?.state === 'expired' || plugin.runtime?.authRequired)) {
      const authBtn = element('button', '登录 OAuth', 'dock-link-btn');
      authBtn.type = 'button';
      authBtn.disabled = pluginsBusy;
      authBtn.onclick = () => void runPluginAction(async () => {
        const res = await action('pluginsOAuthStart', { pluginId: plugin.id });
        if (res?.status) pluginsStatus = res.status;
        showRemoteToast(`已在浏览器打开「${plugin.name}」授权页`);
        schedulePluginsOAuthPoll();
        return res?.status ?? null;
      });
      footActs.append(authBtn);
    }
    const testBtn = element('button', '测试', 'dock-link-btn');
    testBtn.type = 'button';
    testBtn.disabled = pluginsBusy;
    testBtn.onclick = () => void runPluginAction(async () => {
      const res = await action('pluginsTest', { pluginId: plugin.id });
      if (res?.status) pluginsStatus = res.status;
      return res?.status ?? null;
    });
    footActs.append(testBtn);
    foot.append(footActs);
    card.append(foot);
    return card;
  }));
  renderDockProjectMcpSection();
}

function applyProjectSkillToDraft(skill: { id: string; name: string; path: string }) {
  const d = $('draft');
  if (!d) return;
  const prefix = `请先读取并严格遵循项目技能「${skill.name || skill.id}」（${skill.path}）的说明来完成以下任务：\n`;
  const cur = (d.value || '').trim();
  d.value = cur && !cur.startsWith('/') ? `${prefix}${cur}` : prefix;
  d.focus();
  const end = d.value.length;
  d.setSelectionRange?.(end, end);
  rememberInput();
}

function renderDockSkillsPanel() {
  const listEl = $('dock-skills-list');
  const countEl = $('dock-skills-count');
  if (!listEl) return;
  const p = project();
  const filter = $('dock-skills-filter');
  if (filter.dataset.project !== (p?.id ?? '')) {
    filter.dataset.project = p?.id ?? '';
    filter.value = '';
  }
  const all = Array.isArray(p?.projectSkills) ? p.projectSkills : [];
  filter.hidden = !all.length;
  const query = filter.value.trim().toLocaleLowerCase();
  const skills = all.filter(s => [s.id, s.name, s.description, s.path].join(' ').toLocaleLowerCase().includes(query));
  if (countEl) countEl.textContent = query ? skills.length + ' / ' + all.length : String(all.length);
  if (all.length && !skills.length) {
    listEl.replaceChildren(element('p', '未找到匹配的技能。', 'list-empty'));
    return;
  }
  if (!p) {
    listEl.replaceChildren(element('p', '选择项目后自动发现本地技能（.agents/skills、.claude/skills、skills 等）。', 'list-empty memory-empty'));
    return;
  }
  if (!skills.length) {
    listEl.replaceChildren(element('p', '当前项目未检测到 SKILL.md。在 .agents/skills/<name>/SKILL.md 或 .claude/skills/<name>/SKILL.md 添加后将自动同步给 AI。', 'list-empty memory-empty'));
    return;
  }
  const canPreview = Boolean(currentInspectableProject());
  listEl.replaceChildren(...skills.map(skill => {
    const row = element('article', undefined, 'dock-skill-row');
    const head = element('div', undefined, 'dock-skill-head');
    const titleWrap = element('div', undefined, 'dock-skill-title');
    titleWrap.append(element('strong', skill.name || skill.id));
    titleWrap.append(element('span', '/' + skill.id, 'dock-skill-slash'));
    if (skill.hasResources) titleWrap.append(element('span', '含资源', 'plugin-tag'));
    head.append(titleWrap);
    row.append(head);
    if (skill.description) row.append(element('p', skill.description, 'dock-skill-desc'));
    const foot = element('div', undefined, 'dock-skill-foot');
    foot.append(element('span', skill.source || skill.path));
    const acts = element('div', undefined, 'dock-skill-actions');
    if (canPreview && skill.path) {
      const previewBtn = element('button', '预览', 'dock-link-btn');
      previewBtn.type = 'button';
      previewBtn.onclick = () => {
        setBrowserDockOpen(true, 'files');
        void openDockFilePreview(skill.path, 'read');
      };
      acts.append(previewBtn);
    }
    const useBtn = element('button', '使用', 'dock-link-btn');
    useBtn.type = 'button';
    useBtn.onclick = () => {
      if (narrow.matches) setBrowserDockOpen(false);
      applyProjectSkillToDraft(skill);
      showRemoteToast(`已载入技能 /${skill.id}`);
    };
    acts.append(useBtn);
    foot.append(acts);
    row.append(foot);
    return row;
  }));
}

function renderDockMemoryItems(scope: 'workspace' | 'user', workspaceId: string | null, data: any) {
  const listEl = $('dock-mem-list');
  const quotaEl = $('dock-mem-quota');
  if (!listEl || !quotaEl) return;
  const limits = data?.limits ?? (scope === 'user' ? { maxItems: 10, maxTotalBytes: 2048 } : { maxItems: 30, maxTotalBytes: 8192 });
  quotaEl.textContent = `${data?.count ?? 0}/${limits.maxItems} 条 · ${fmtSize(data?.usedBytes ?? 0)} / ${fmtSize(limits.maxTotalBytes)}`;
  const items = Array.isArray(data?.items) ? data.items : [];
  if (!items.length) {
    listEl.replaceChildren(element('p', scope === 'user' ? '暂无全局偏好。' : '当前项目暂无记忆，可在下方快速添加。', 'list-empty memory-empty'));
    return;
  }
  listEl.replaceChildren(...items.map(item => {
    const card = element('div', undefined, 'memory-item');
    const head = element('div', undefined, 'memory-item-head');
    head.append(element('strong', item.key));
    const delBtn = element('button', '删除', 'memory-item-btn danger-text');
    delBtn.type = 'button';
    delBtn.onclick = () => {
      void (async () => {
        try {
          await action('memoriesDelete', { scope, ...(workspaceId ? { workspaceId } : {}), key: item.key });
          await loadDockMemoryPanel(true);
        } catch (err: any) {
          if ($('dock-mem-feedback')) $('dock-mem-feedback').textContent = message(err);
        }
      })();
    };
    head.append(delBtn);
    card.append(head, element('p', item.content, 'memory-item-body'));
    return card;
  }));
}

async function loadDockMemoryPanel(force = false) {
  if (!state?.user || !browserDockOpen || toolDockTab !== 'memory') return;
  const p = project();
  const scope: 'workspace' | 'user' = dockMemoryScope === 'workspace' && p ? 'workspace' : 'user';
  const wsId = scope === 'workspace' ? p.id : null;
  const key = `${state.user.id}:${scope}:${wsId || ''}`;
  const wsBtn = $('dock-mem-scope-workspace');
  const userBtn = $('dock-mem-scope-user');
  if (wsBtn) {
    wsBtn.disabled = !p;
    wsBtn.classList.toggle('active', scope === 'workspace');
    wsBtn.setAttribute('aria-selected', String(scope === 'workspace'));
  }
  if (userBtn) {
    userBtn.classList.toggle('active', scope === 'user');
    userBtn.setAttribute('aria-selected', String(scope === 'user'));
  }
  const contentInput = $('dock-mem-content');
  if (contentInput) contentInput.maxLength = scope === 'user' ? 300 : 500;
  if (!force && key === dockMemoryLoadedKey) return;
  dockMemoryLoadedKey = key;
  const token = ++dockMemoryToken;
  const listEl = $('dock-mem-list');
  if (listEl) listEl.replaceChildren(element('p', '正在加载记忆…', 'list-empty memory-empty'));
  try {
    const data = await action('memoriesList', { scope, ...(wsId ? { workspaceId: wsId } : {}) });
    if (token !== dockMemoryToken) return;
    renderDockMemoryItems(scope, wsId, data);
  } catch (err: any) {
    if (token !== dockMemoryToken) return;
    if (listEl) listEl.replaceChildren(element('p', message(err) || '加载失败', 'inline-error'));
  }
}

function renderBrowserDockChromeOnly() {
  const btn = $('browser-dock-toggle');
  const dot = $('browser-dock-dot');
  const label = $('browser-dock-label');
  const enabled = isBuiltinBrowserEnabled();
  const hasPage = Boolean(browserDockState?.hasActivePage);
  const showChip = Boolean(native && state?.user && tab === 'chat' && (enabled || hasPage));
  if (btn && dot && label) {
    btn.hidden = !showChip;
    if (showChip) {
      dot.hidden = !hasPage;
      dot.className = 'dot' + (hasPage ? ' online' : '');
      label.textContent = hasPage ? '浏览器已打开' : '浏览器';
      const browserActive = Boolean(browserDockOpen && toolDockTab === 'browser');
      btn.className = 'browser-topbar-chip' + (hasPage ? ' has-page' : '') + (browserActive ? ' open' : '') + (browserDockState?.loading ? ' loading' : '');
      btn.setAttribute('aria-pressed', String(browserActive));
      const activeTitle = browserDockState?.activeTitle || '';
      const activeUrl = isRealDockUrl(browserDockState?.activeUrl) ? browserDockState.activeUrl : '';
      const pageInfo = activeTitle && activeUrl && activeTitle !== activeUrl ? `${activeTitle} (${activeUrl})` : (activeTitle || activeUrl);
      btn.title = pageInfo
        ? `${browserActive ? '收起侧边浏览器' : '点击展开侧边浏览器'} · ${pageInfo}`
        : (browserActive ? '收起侧边浏览器' : '打开侧边内置浏览器');
    }
  }

  const backBtn = $('browser-nav-back');
  const fwdBtn = $('browser-nav-forward');
  const reloadBtn = $('browser-nav-reload');
  const urlInput = $('browser-url-input');
  const tabSel = $('browser-tab-select');
  const empty = $('browser-empty-state');
  const activeUrl = isRealDockUrl(browserDockState?.activeUrl) ? browserDockState.activeUrl : '';
  if (backBtn) backBtn.disabled = !browserDockState?.canGoBack;
  if (fwdBtn) fwdBtn.disabled = !browserDockState?.canGoForward;
  if (reloadBtn) {
    const loading = Boolean(browserDockState?.loading);
    reloadBtn.classList.toggle('loading', loading);
    reloadBtn.title = loading ? '停止加载' : '刷新';
    reloadBtn.setAttribute('aria-label', loading ? '停止加载' : '刷新');
    reloadBtn.disabled = !activeUrl && !loading;
  }
  if (urlInput && document.activeElement !== urlInput) {
    urlInput.value = activeUrl;
  }
  if (tabSel) {
    const tabs = Array.isArray(browserDockState?.tabs) ? browserDockState.tabs : [];
    tabSel.hidden = tabs.length <= 1;
    if (tabs.length > 1) {
      const sig = tabs.map(t => `${t.id}:${t.title}:${t.url}:${t.active}`).join('|');
      if (tabSel.dataset.sig !== sig) {
        tabSel.dataset.sig = sig;
        tabSel.replaceChildren(...tabs.map((t, idx) => {
          const opt = document.createElement('option');
          opt.value = t.id;
          let host = '';
          try { if (isRealDockUrl(t.url)) host = new URL(t.url).host; } catch {}
          opt.textContent = t.title || host || `标签页 ${idx + 1}`;
          opt.selected = Boolean(t.active);
          return opt;
        }));
      }
      if (browserDockState?.activeTabId) tabSel.value = browserDockState.activeTabId;
    }
  }
  if (empty) empty.hidden = Boolean(activeUrl);
}

function renderBrowserDockUI() {
  syncFileProject();
  const dock = $('browser-dock');
  const resizer = $('browser-resizer');
  const toggleBtn = $('tool-dock-toggle');
  const canShowDock = Boolean(state?.user && !$('app').hidden && tab === 'chat');
  const showPanel = Boolean(canShowDock && browserDockOpen);
  if (toggleBtn) {
    toggleBtn.hidden = !canShowDock;
    toggleBtn.classList.toggle('open', showPanel);
    toggleBtn.setAttribute('aria-pressed', String(showPanel));
    toggleBtn.title = showPanel ? '收起右侧工具面板' : '打开右侧工具面板（文件与变更 / 浏览器 / 插件 / 记忆）';
  }
  if (showPanel) {
    toolDockTab = resolveAvailableDockTab(toolDockTab);
  }
  if (dock) dock.hidden = !showPanel;
  if (resizer) resizer.hidden = !showPanel;

  const showBrowserTab = canUseDockBrowserTab();
  const showPluginsTab = true;
  const tabDefs: Array<['files' | 'browser' | 'plugins' | 'memory', boolean]> = [
    ['files', true],
    ['browser', showBrowserTab],
    ['plugins', showPluginsTab],
    ['memory', true],
  ];
  for (const [name, visible] of tabDefs) {
    const tBtn = $(`dock-tab-${name}`);
    const panel = $(`dock-panel-${name}`);
    const active = showPanel && toolDockTab === name;
    if (tBtn) {
      tBtn.hidden = !visible;
      tBtn.classList.toggle('active', active);
      tBtn.setAttribute('aria-selected', String(active));
    }
    if (panel) panel.hidden = !active;
  }

  renderBrowserDockChromeOnly();
  renderDockPluginsPanel();
  renderDockContextCard();
  renderDockSkillsPanel();
  if (showPanel && toolDockTab === 'files') {
    void loadDockFilesPanel(false);
  }
  if (showPanel && toolDockTab === 'memory') {
    void loadDockMemoryPanel(false);
  }
  scheduleBrowserDockSync();
}

function applyBuiltinBrowserState(snap) {
  if (!snap || typeof snap !== 'object') return;
  const prevOpen = browserDockOpen;
  browserDockState = snap;
  if (typeof snap.open === 'boolean' && snap.open !== prevOpen) {
    if (snap.open) {
      toolDockTab = 'browser';
      if (!narrow.matches && window.innerWidth < 1180) {
        $('app').classList.add('folded');
      }
    }
    browserDockOpen = snap.open;
  }
  renderBrowserDockUI();
  if ($('browser-dialog')?.open) renderBrowserDialog();
}

function applyWindowState(snap: any) {
  if (snap && typeof snap === 'object') {
    windowState = {
      maximized: Boolean(snap.maximized),
      fullscreen: Boolean(snap.fullscreen),
      focused: typeof snap.focused === 'boolean' ? snap.focused : windowState.focused,
      platform: typeof snap.platform === 'string' ? snap.platform : windowState.platform,
      frameless: typeof snap.frameless === 'boolean' ? snap.frameless : windowState.frameless,
      appVersion: typeof snap.appVersion === 'string' ? snap.appVersion : windowState.appVersion,
    };
  }
  const previewFrameless = (() => {
    try { return new URLSearchParams(location.search).get('frameless') === '1'; } catch { return false; }
  })();
  const showBar = Boolean((windowState.frameless || previewFrameless) && !windowState.fullscreen);
  const bar = $('window-titlebar');
  if (bar) {
    bar.classList.toggle('native-window-buttons', windowState.platform === 'darwin');
    bar.hidden = !showBar;
  }
  document.body.classList.toggle('has-titlebar', showBar);
  document.body.classList.toggle('window-maximized', Boolean(windowState.maximized));
  document.body.classList.toggle('window-fullscreen', Boolean(windowState.fullscreen));
  document.body.classList.toggle('window-unfocused', windowState.focused === false);
  const maxIcon = $('win-maximize-icon');
  const maxBtn = $('win-maximize');
  if (maxIcon) maxIcon.setAttribute('href', windowState.maximized ? '#i-win-restore' : '#i-win-max');
  if (maxBtn) {
    const label = windowState.maximized ? '还原窗口' : '最大化';
    maxBtn.title = label;
    maxBtn.setAttribute('aria-label', label);
  }
  scheduleBrowserDockSync(true);
}

function currentResolvedTheme(): 'light' | 'dark' {
  const attr = document.documentElement.dataset.theme;
  if (attr === 'dark' || attr === 'light') return attr;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function syncThemeIcons() {
  const dark = currentResolvedTheme() === 'dark';
  const href = dark ? '#i-sun' : '#i-moon';
  const label = dark ? '切换到浅色模式' : '切换到深色模式';
  for (const [iconId, btnId] of [['titlebar-theme-icon', 'titlebar-theme-btn'], ['rail-theme-icon', 'rail-theme-btn']]) {
    const useEl = $(iconId);
    const btnEl = $(btnId);
    if (useEl) useEl.setAttribute('href', href);
    if (btnEl) {
      btnEl.title = label;
      btnEl.setAttribute('aria-label', label);
    }
  }
}

function applyThemePreference(mode: 'light' | 'dark' | 'system', persist = true) {
  if (mode === 'light' || mode === 'dark') {
    document.documentElement.dataset.theme = mode;
    if (persist) {
      try { localStorage.setItem(THEME_STORAGE_KEY, mode); } catch {}
    }
  } else {
    delete document.documentElement.dataset.theme;
    if (persist) {
      try { localStorage.removeItem(THEME_STORAGE_KEY); } catch {}
    }
  }
  syncThemeIcons();
}

function initThemeControls() {
  let initial: 'light' | 'dark' | 'system' = 'system';
  try {
    const urlTheme = new URLSearchParams(location.search).get('theme');
    if (urlTheme === 'dark' || urlTheme === 'light') {
      initial = urlTheme;
    } else {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === 'dark' || saved === 'light') initial = saved;
    }
  } catch {}
  applyThemePreference(initial, false);
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', syncThemeIcons);
  const toggleTheme = () => applyThemePreference(currentResolvedTheme() === 'dark' ? 'light' : 'dark', true);
  if ($('titlebar-theme-btn')) $('titlebar-theme-btn').onclick = toggleTheme;
  if ($('rail-theme-btn')) $('rail-theme-btn').onclick = toggleTheme;
}

function initFramelessTitlebar() {
  applyWindowState(windowState);
  const runWinAction = (act: string) => {
    if (!native) {
      if (act === 'toggleMaximize') applyWindowState({ ...windowState, maximized: !windowState.maximized });
      return;
    }
    void action('windowControl', { action: act }).then(applyWindowState).catch(() => {});
  };
  if ($('win-minimize')) $('win-minimize').onclick = () => runWinAction('minimize');
  if ($('win-maximize')) $('win-maximize').onclick = () => runWinAction('toggleMaximize');
  if ($('win-close')) $('win-close').onclick = () => runWinAction('close');
  if (native?.platform !== 'darwin' && $('titlebar-drag')) {
    $('titlebar-drag').ondblclick = () => runWinAction('toggleMaximize');
  }
  if (native) {
    void action('windowControl', { action: 'getState' }).then(applyWindowState).catch(() => {});
  }
}

initThemeControls();
initFramelessTitlebar();

// Unified Right Tool Dock bindings (all platforms: desktop + web)
applySavedBrowserDockWidth();
if ($('tool-dock-toggle')) {
  $('tool-dock-toggle').onclick = () => setBrowserDockOpen(!browserDockOpen);
}
if ($('browser-dock-close')) {
  $('browser-dock-close').onclick = () => setBrowserDockOpen(false);
}
if ($('dock-tab-browser')) $('dock-tab-browser').onclick = () => setToolDockTab('browser');
if ($('dock-tab-plugins')) $('dock-tab-plugins').onclick = () => setToolDockTab('plugins');
if ($('dock-tab-memory')) $('dock-tab-memory').onclick = () => setToolDockTab('memory');
$('dock-plugins-refresh').onclick = () => {
  if (native && (!project() || isLocal(project()))) void refreshPluginsStatus();
  else void refresh(true);
};
$('dock-skills-filter').oninput = renderDockSkillsPanel;
if ($('dock-plugins-manage')) $('dock-plugins-manage').onclick = () => void openPluginsDialog('installed');
if ($('dock-ctx-compact-btn')) $('dock-ctx-compact-btn').onclick = () => void triggerCompactContext();
if ($('dock-mem-scope-workspace')) {
  $('dock-mem-scope-workspace').onclick = () => { dockMemoryScope = 'workspace'; void loadDockMemoryPanel(true); };
}
if ($('dock-mem-scope-user')) {
  $('dock-mem-scope-user').onclick = () => { dockMemoryScope = 'user'; void loadDockMemoryPanel(true); };
}
if ($('dock-mem-refresh')) $('dock-mem-refresh').onclick = () => void loadDockMemoryPanel(true);
if ($('dock-mem-open-dialog')) {
  $('dock-mem-open-dialog').onclick = () => {
    if (dockMemoryScope === 'user' || !project()) openUserMemoryDialog();
    else openProject(false);
  };
}
if ($('dock-mem-form')) {
  $('dock-mem-form').onsubmit = (e: any) => {
    e.preventDefault();
    const keyInput = $('dock-mem-key');
    const contentInput = $('dock-mem-content');
    const fb = $('dock-mem-feedback');
    const k = String(keyInput?.value || '').trim();
    const c = String(contentInput?.value || '').trim();
    if (!k || !c) {
      if (fb) fb.textContent = '请填写记忆键与内容';
      return;
    }
    const p = project();
    const scope: 'workspace' | 'user' = dockMemoryScope === 'workspace' && p ? 'workspace' : 'user';
    if (fb) fb.textContent = '正在保存…';
    const token = dockMemoryToken;
    void (async () => {
      try {
        await action('memoriesSave', { scope, ...(scope === 'workspace' && p ? { workspaceId: p.id } : {}), key: k, content: c });
        if (token !== dockMemoryToken) return;
        if (keyInput) keyInput.value = '';
        if (contentInput) contentInput.value = '';
        if (fb) fb.textContent = '已保存';
        await loadDockMemoryPanel(true);
      } catch (err: any) {
        if (token === dockMemoryToken && fb) fb.textContent = message(err);
      }
    })();
  };
}
{
  const resizer = $('browser-resizer');
  if (resizer) {
    resizer.addEventListener('pointerdown', (e: any) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const stage = document.querySelector('.workspace-stage');
      const dock = $('browser-dock');
      if (!stage || !dock) return;
      browserDockDragging = true;
      resizer.classList.add('dragging');
      resizer.setPointerCapture(e.pointerId);
      scheduleBrowserDockSync(true);
      const onMove = (ev: any) => {
        const stageRect = stage.getBoundingClientRect();
        const minW = 300;
        const maxW = Math.max(360, Math.round(stageRect.width * 0.68));
        const nextW = Math.min(maxW, Math.max(minW, Math.round(stageRect.right - ev.clientX)));
        dock.style.setProperty('--browser-dock-width', `${nextW}px`);
      };
      const onEnd = () => {
        resizer.removeEventListener('pointermove', onMove);
        resizer.removeEventListener('pointerup', onEnd);
        resizer.removeEventListener('pointercancel', onEnd);
        resizer.classList.remove('dragging');
        browserDockDragging = false;
        const finalW = Math.round(dock.getBoundingClientRect().width);
        if (finalW >= 300) {
          try { localStorage.setItem(BROWSER_DOCK_WIDTH_KEY, String(finalW)); } catch {}
        }
        scheduleBrowserDockSync(true);
      };
      resizer.addEventListener('pointermove', onMove);
      resizer.addEventListener('pointerup', onEnd);
      resizer.addEventListener('pointercancel', onEnd);
    });
  }
}

if (native) {
  $('browser-dock-toggle').onclick = () => {
    if (browserDockOpen && toolDockTab === 'browser') setBrowserDockOpen(false);
    else setBrowserDockOpen(true, 'browser');
  };
  $('browser-nav-back').onclick = () => void action('browserDockNavigate', { action: 'back' }).then(applyBuiltinBrowserState).catch(() => {});
  $('browser-nav-forward').onclick = () => void action('browserDockNavigate', { action: 'forward' }).then(applyBuiltinBrowserState).catch(() => {});
  $('browser-nav-reload').onclick = () => void action('browserDockNavigate', { action: 'reload' }).then(applyBuiltinBrowserState).catch(() => {});
  $('browser-tab-select').onchange = (e: any) => {
    const tabId = e.target.value;
    if (tabId) void action('browserDockNavigate', { action: 'selectTab', tabId }).then(applyBuiltinBrowserState).catch(() => {});
  };
  $('browser-url-form').onsubmit = (e: any) => {
    e.preventDefault();
    const input = $('browser-url-input');
    const normalized = normalizeDockUrlInput(input.value);
    if (!normalized) return;
    input.value = normalized;
    input.blur();
    void action('browserDockNavigate', { action: 'goto', url: normalized }).then(applyBuiltinBrowserState).catch(() => {});
  };
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => scheduleBrowserDockSync());
    ro.observe($('browser-viewport'));
  }
  void action('browserDockSync', { open: false, covered: true }).then(applyBuiltinBrowserState).catch(() => {});
}
if (!native) {
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferredInstallPrompt = e;
    updatePwaInstallUI();
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    pwaBannerDismissed = true;
    updatePwaInstallUI();
  });
  window.matchMedia?.('(display-mode: standalone)').addEventListener?.('change', updatePwaInstallUI);
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', () => { navigator.serviceWorker.register('./sw.js').catch(() => {}); });
  }
}

function submitComposer(mode?: 'queue') {
  const rawVal = ($('draft')?.value || '').trim();
  if (!mode && rawVal.startsWith('/') && tryExecuteSlashInput(rawVal)) return;
  if (mode) requestSend(mode);
  else requestSend();
}
$('compose').onsubmit = e => { e.preventDefault(); submitComposer(); };
if ($('queue-send')) $('queue-send').onclick = () => submitComposer('queue');
$('draft').oninput = () => { rememberInput(); updateComposerPopup(); };
$('draft').onkeydown = e => {
  if (handleComposerPopupKey(e)) return;
  if (e.key === 'ArrowUp' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing) {
    const d = $('draft');
    const previous = sentInputHistory.get(keyFor() ?? '');
    if (!d.value && previous) {
      e.preventDefault();
      d.value = previous;
      rememberInput();
      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    submitComposer(e.altKey ? 'queue' : undefined);
  }
};
$('consent-mode').onchange = updateConsent;
$('allow-send').onclick = () => perform(allowAndSend);
$('cancel-consent').onclick = () => $('consent-dialog').close();
$('consent-dialog').addEventListener('close', () => {
  if (!$('consent-dialog').open) consent = null;
});
$('stop').onclick = () => {
  const turn = thread()?.activeTurn;
  if (turn) void perform(() => action('stop', { sessionId: selected, turnId: turn.id, requestId: crypto.randomUUID() }));
};
for (const dialog of document.querySelectorAll('dialog')) {
  (dialog.querySelector('.dialog-close') as any).onclick = () => { if (!busy) dialog.close(); };
  dialog.addEventListener('close', () => scheduleBrowserDockSync(true));
  dialog.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
  dialog.addEventListener('click', e => {
    if (e.target !== dialog || busy) return;
    const r = dialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
  });
}
document.addEventListener('keydown', e => {
  if (!state || busy || e.isComposing) return;
  if (inlineRename && e.target === inlineRename.input) return;
  if (e.key === 'Escape' && $('app').classList.contains('drawer')) { drawer(false); $('show-rail').focus(); return; }
  const dlg = activeDialog();
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !dlg) {
    const active = document.activeElement as HTMLElement | null;
    const multilineDraft = active instanceof HTMLTextAreaElement && active.value.includes('\n');
    if (!multilineDraft) {
      if (e.key === 'ArrowUp') { e.preventDefault(); cycleSessionsByOffset(-1); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); cycleSessionsByOffset(1); return; }
    }
  }
  if (!isModKey(e) || e.altKey) return;
  const key = e.key.toLowerCase();
  if (!e.shiftKey) {
    if (key === 'k') {
      e.preventDefault();
      if (dlg === $('search-dialog')) $('search-dialog').close();
      else if (!dlg) openSearch('');
      return;
    }
    if (key === 'n' && (native || selectableProjects().length) && !dlg) {
      e.preventDefault();
      openThread(null);
      return;
    }
    if (key === 'b' && !dlg) {
      e.preventDefault();
      toggleRailFolded();
      return;
    }
    if (key === 'j' && !dlg && tab === 'chat') {
      e.preventDefault();
      setBrowserDockOpen(!browserDockOpen);
      return;
    }
    if (key === '/' && (!dlg || dlg === $('shortcuts-dialog'))) {
      e.preventDefault();
      if (dlg === $('shortcuts-dialog')) $('shortcuts-dialog').close();
      else openShortcutsDialog();
      return;
    }
    if ((key === '=' || key === '+') && !dlg) {
      e.preventDefault();
      adjustChatFontSize(1);
      return;
    }
    if (key === '-' && !dlg) {
      e.preventDefault();
      adjustChatFontSize(-1);
      return;
    }
    if (key === '0' && !dlg) {
      e.preventDefault();
      resetChatFontSize();
      return;
    }
  } else {
    if (key === 'p' && !dlg) {
      e.preventDefault();
      openSearch('>');
      return;
    }
    if (key === 'd' && !dlg) {
      e.preventDefault();
      applyThemePreference(currentResolvedTheme() === 'dark' ? 'light' : 'dark', true);
      return;
    }
    if (key === 'a' && !dlg && tab === 'chat') {
      e.preventDefault();
      $('autonomous-toggle')?.click();
      return;
    }
    if (key === 'f' && !dlg && tab === 'chat' && thread()) {
      e.preventDefault();
      openThreadSearch();
      return;
    }
  }
});

/* ===== Milestone 4: Pinning, Rail Filter, Sound/Notifications, Attention Inbox & Status Bar ===== */
function persistGroupsState() {
  try {
    const obj: Record<string, boolean> = {};
    for (const [k, v] of groups.entries()) obj[String(k)] = Boolean(v);
    localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify(obj));
  } catch {}
}
function togglePinSession(sessionId: string) {
  if (pinnedSessions.has(sessionId)) pinnedSessions.delete(sessionId);
  else pinnedSessions.add(sessionId);
  try { localStorage.setItem(PINNED_SESSIONS_KEY, JSON.stringify([...pinnedSessions])); } catch {}
  sidebarKey = '';
  if (state) sidebar();
}
function isSessionAttention(s: any): boolean {
  if (!s) return false;
  if (s.pendingQuestion) return true;
  return sessionSidebarIndicator(s) === 'done';
}
function setRailFilter(next: RailFilterMode) {
  railFilter = next;
  for (const btn of document.querySelectorAll<HTMLButtonElement>('#rail-filter-bar [data-rail-filter]')) {
    const active = btn.dataset.railFilter === next;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  sidebarKey = '';
  if (state) sidebar();
}
function playToneCue(kind: 'done' | 'question') {
  if (soundMuted) return;
  try {
    const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') void audioCtx.resume().catch(() => {});
    const now = audioCtx.currentTime;
    const notes = kind === 'question' ? [587.33, 739.99, 880] : [523.25, 659.25];
    notes.forEach((freq, i) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.085);
      gain.gain.setValueAtTime(0.0001, now + i * 0.085);
      gain.gain.exponentialRampToValueAtTime(0.055, now + i * 0.085 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.085 + 0.19);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now + i * 0.085);
      osc.stop(now + i * 0.085 + 0.21);
    });
  } catch {}
}
let webNotificationPrompted = false;
function maybeRequestWebNotificationPermission() {
  if (native || webNotificationPrompted) return;
  if (typeof Notification === 'undefined' || Notification.permission !== 'default') return;
  webNotificationPrompted = true;
  try { void Notification.requestPermission?.().catch?.(() => {}); } catch {}
}
function dispatchDesktopNotice(title: string, body: string, sessionId?: string) {
  const backgrounded = document.hidden || windowState.focused === false || (sessionId && selected !== sessionId);
  if (!backgrounded) return;
  const safeTitle = title.trim().slice(0, 78) || 'Telra 通知';
  const safeBody = body.slice(0, 300);
  if (native) {
    void action('notifyDesktop', { title: safeTitle, body: safeBody, ...(sessionId ? { sessionId } : {}), silent: soundMuted }).catch(() => {});
  } else if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) {
    try {
      const n = new Notification(safeTitle, { body: safeBody, silent: soundMuted });
      n.onclick = () => { window.focus(); if (sessionId) openThread(sessionId); };
    } catch {}
  }
}
function observeSessionTransitions() {
  if (!state?.sessions) return;
  const seen = new Set<string>();
  const finishedWorkspaces = new Set<string>();
  for (const s of state.sessions) {
    seen.add(s.id);
    const running = Boolean(s.activeTurn);
    const qid = s.pendingQuestion?.id || null;
    const prev = prevSessionSnap.get(s.id);
    if (sessionTransitionPrimed && prev) {
      const proj = projectById(s.workspaceId)?.label || '工作区';
      if (qid && qid !== prev.questionId) {
        playToneCue('question');
        dispatchDesktopNotice('需要你的确认 · ' + (s.title || '会话'), `${proj} 中的 AI 正在等待你回答问题`, s.id);
      } else if (prev.running && !running) {
        if (s.workspaceId) finishedWorkspaces.add(s.workspaceId);
        if (s.id !== selected || document.hidden || windowState.focused === false) {
          playToneCue('done');
          dispatchDesktopNotice('任务已完成 · ' + (s.title || '会话'), `${proj} 中的对话回合已结束`, s.id);
        }
      }
    }
    prevSessionSnap.set(s.id, { running, questionId: qid, lastSeq: Number(s.lastSeq || 0) });
  }
  for (const id of [...prevSessionSnap.keys()]) {
    if (!seen.has(id)) prevSessionSnap.delete(id);
  }
  sessionTransitionPrimed = true;
  if (finishedWorkspaces.size) {
    for (const wsId of finishedWorkspaces) {
      workspaceGitCache.delete(wsId);
      workspaceTreeCache.delete(wsId);
    }
    const curWs = project()?.id;
    if (curWs && finishedWorkspaces.has(curWs)) {
      dockSubtree = null;
      syncStatusBarGitInfo();
      if (browserDockOpen && toolDockTab === 'files') void loadDockFilesPanel(true);
    }
  }
}
function syncSoundIcons() {
  const href = soundMuted ? '#i-volume-off' : '#i-volume';
  const label = soundMuted ? '提示音已静音（点击开启）' : '任务完成与提问提示音已开启（点击静音）';
  for (const [iconId, btnId] of [['sb-sound-icon', 'sb-sound-btn'], ['attention-sound-icon', 'attention-sound-toggle']]) {
    if ($(iconId)) $(iconId).setAttribute('href', href);
    if ($(btnId)) { $(btnId).title = label; $(btnId).setAttribute('aria-label', label); }
  }
}
function toggleSoundMuted() {
  soundMuted = !soundMuted;
  try { localStorage.setItem(SOUND_MUTED_KEY, soundMuted ? '1' : '0'); } catch {}
  syncSoundIcons();
  if (!soundMuted) {
    playToneCue('done');
    maybeRequestWebNotificationPermission();
  }
  showRemoteToast(soundMuted ? '已静音任务提示音' : '已开启任务提示音');
}
function closeAttentionPopover() {
  attentionPopoverOpen = false;
  if ($('attention-popover')) $('attention-popover').hidden = true;
  for (const id of ['titlebar-attention-btn', 'topbar-attention-btn']) {
    if ($(id)) $(id).setAttribute('aria-expanded', 'false');
  }
}
function toggleAttentionPopover(forceOpen?: boolean) {
  const next = typeof forceOpen === 'boolean' ? forceOpen : !attentionPopoverOpen;
  if (!next) { closeAttentionPopover(); return; }
  maybeRequestWebNotificationPermission();
  if (ctxPopoverOpen) closeCtxPopover(false);
  attentionPopoverOpen = true;
  renderAttentionUI();
  if ($('attention-popover')) $('attention-popover').hidden = false;
  for (const id of ['titlebar-attention-btn', 'topbar-attention-btn']) {
    if ($(id)) $(id).setAttribute('aria-expanded', 'true');
  }
}
function markAllAttentionRead() {
  if (!state?.user || !state?.sessions) return;
  for (const s of state.sessions) {
    if (sessionSidebarIndicator(s) === 'done') {
      sidebarStatus.markRead(state.user.id, s.id, s.lastSeq ?? 0);
    }
  }
  sidebarKey = '';
  sidebar();
  renderAttentionUI();
}
function renderAttentionUI() {
  if (!state?.sessions) return;
  const waiting = state.sessions.filter(s => Boolean(s.pendingQuestion));
  const doneUnread = state.sessions.filter(s => !s.pendingQuestion && sessionSidebarIndicator(s) === 'done');
  const running = state.sessions.filter(s => !s.pendingQuestion && (Boolean(s.activeTurn) || compactingSessionId === s.id));
  const hasAlert = waiting.length > 0 || doneUnread.length > 0;
  const hasRunning = running.length > 0;
  for (const dotId of ['titlebar-attention-dot', 'topbar-attention-dot']) {
    const dot = $(dotId);
    if (!dot) continue;
    dot.hidden = !hasAlert && !hasRunning;
    dot.classList.toggle('running', !hasAlert && hasRunning);
  }
  if (!attentionPopoverOpen) return;
  const frag = document.createDocumentFragment();
  const pushGroup = (label: string, items: any[], pillText: string, pillCls: string) => {
    if (!items.length) return;
    frag.append(element('div', label, 'attention-section-label'));
    for (const s of items) {
      const row = element('button', undefined, 'attention-row');
      row.type = 'button';
      const copy = element('div', undefined, 'attention-row-copy');
      copy.append(element('strong', s.title || '未命名会话'), element('small', [projectById(s.workspaceId)?.label, deviceById(s.deviceId)?.name].filter(Boolean).join(' · ')));
      row.append(icon('chat'), copy, element('span', pillText, 'attention-pill ' + pillCls));
      row.onclick = () => { closeAttentionPopover(); openThread(s.id); };
      frag.append(row);
    }
  };
  pushGroup('等待人工确认', waiting, '待回答', 'question');
  pushGroup('已完成 · 未读', doneUnread, '已完成', 'done');
  pushGroup('正在运行', running, '运行中', 'running');
  if (!frag.childNodes.length) {
    frag.append(element('p', '所有会话均已处理，暂无待关注活动。', 'list-empty'));
  }
  $('attention-list').replaceChildren(frag);
  if ($('attention-read-all')) $('attention-read-all').hidden = doneUnread.length === 0;
}
function renderStatusBar() {
  const bar = $('status-bar');
  if (!bar) return;
  const show = Boolean(state?.user && !$('app').hidden);
  bar.hidden = !show;
  if (!show) return;
  const p = project(), d = p ? deviceById(p.deviceId) : deviceById(state.deviceId);
  const isUp = Boolean(online && d?.online);
  if ($('sb-dot')) $('sb-dot').className = 'dot ' + (isUp ? 'online' : 'offline');
  if ($('sb-device-name')) $('sb-device-name').textContent = d ? (d.id === state.deviceId ? '本机' : d.name) : '设备';
  const runningCnt = state.sessions.filter(s => Boolean(s.activeTurn) || compactingSessionId === s.id).length;
  const waitCnt = state.sessions.filter(s => Boolean(s.pendingQuestion)).length;
  const actBtn = $('sb-activity-btn');
  if (actBtn) {
    actBtn.hidden = runningCnt === 0 && waitCnt === 0;
    if ($('sb-activity-text')) {
      $('sb-activity-text').textContent = waitCnt > 0 ? `${waitCnt} 个待确认` : `${runningCnt} 个任务运行中`;
    }
  }
  const s = thread();
  const ctx = s ? (liveContextBySession.get(s.id) || s.contextUsage) : null;
  const ctxBtn = $('sb-ctx-btn');
  if (ctxBtn) {
    const pct = ctx && typeof ctx.used === 'number' && typeof ctx.window === 'number' && ctx.window > 0
      ? Math.min(100, Math.round((ctx.used / ctx.window) * 100))
      : null;
    ctxBtn.hidden = pct === null;
    if (pct !== null && $('sb-ctx-text')) $('sb-ctx-text').textContent = `上下文 ${pct}%`;
  }
  const ver = versionMeta();
  if ($('sb-version')) {
    $('sb-version').textContent = ver.badge || (windowState.appVersion ? 'v' + windowState.appVersion : '');
    $('sb-version').hidden = !$('sb-version').textContent;
  }
  syncStatusBarGitInfo();
  syncSoundIcons();
}
function initMilestone4Controls() {
  syncSoundIcons();
  for (const btn of document.querySelectorAll<HTMLButtonElement>('#rail-filter-bar [data-rail-filter]')) {
    btn.onclick = () => setRailFilter((btn.dataset.railFilter || 'all') as RailFilterMode);
  }
  if ($('titlebar-palette-btn')) $('titlebar-palette-btn').onclick = () => openSearch('');
  if ($('titlebar-attention-btn')) $('titlebar-attention-btn').onclick = e => { e.stopPropagation(); toggleAttentionPopover(); };
  if ($('topbar-attention-btn')) $('topbar-attention-btn').onclick = e => { e.stopPropagation(); toggleAttentionPopover(); };
  if ($('attention-sound-toggle')) $('attention-sound-toggle').onclick = () => toggleSoundMuted();
  if ($('attention-read-all')) $('attention-read-all').onclick = () => markAllAttentionRead();
  if ($('sb-presence')) $('sb-presence').onclick = () => $('my-devices')?.click();
  if ($('sb-activity-btn')) $('sb-activity-btn').onclick = e => { e.stopPropagation(); toggleAttentionPopover(true); };
  if ($('sb-ctx-btn')) $('sb-ctx-btn').onclick = () => setBrowserDockOpen(true, 'memory');
  if ($('sb-sound-btn')) $('sb-sound-btn').onclick = () => toggleSoundMuted();
  if ($('sb-shortcuts-btn')) $('sb-shortcuts-btn').onclick = () => openShortcutsDialog();
  if ($('sb-palette-btn')) $('sb-palette-btn').onclick = () => openSearch('');
  document.addEventListener('click', e => {
    if (!attentionPopoverOpen) return;
    const target = e.target as Node | null;
    if (target && ($('attention-popover')?.contains(target) || $('titlebar-attention-btn')?.contains(target) || $('topbar-attention-btn')?.contains(target) || $('sb-activity-btn')?.contains(target))) return;
    closeAttentionPopover();
  });
}
initMilestone4Controls();

/* ===== Milestone 5: Files/Git Dock, Thread Search, Appearance, Markdown Export, Slash/@ Autocomplete ===== */
const APPEARANCE_KEY = 'telra-chat-appearance';
interface ChatAppearance { fontSize: number; codeSize: number; lineHeight: string; threadWidth: string; }
const DEFAULT_APPEARANCE: ChatAppearance = { fontSize: 14, codeSize: 12.5, lineHeight: '1.62', threadWidth: '744px' };
let chatAppearance: ChatAppearance = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(APPEARANCE_KEY) || '{}');
    return {
      fontSize: Math.min(18, Math.max(12, Number(saved?.fontSize) || DEFAULT_APPEARANCE.fontSize)),
      codeSize: Math.min(16, Math.max(11, Number(saved?.codeSize) || DEFAULT_APPEARANCE.codeSize)),
      lineHeight: ['1.48', '1.62', '1.8'].includes(String(saved?.lineHeight)) ? String(saved.lineHeight) : DEFAULT_APPEARANCE.lineHeight,
      threadWidth: ['744px', '960px', '100%'].includes(String(saved?.threadWidth)) ? String(saved.threadWidth) : DEFAULT_APPEARANCE.threadWidth,
    };
  } catch { return { ...DEFAULT_APPEARANCE }; }
})();
function applyChatAppearance(persist = true) {
  const root = document.documentElement;
  root.style.setProperty('--chat-font-size', `${chatAppearance.fontSize}px`);
  root.style.setProperty('--chat-code-font-size', `${chatAppearance.codeSize}px`);
  root.style.setProperty('--chat-line-height', chatAppearance.lineHeight);
  root.style.setProperty('--thread-width', chatAppearance.threadWidth);
  if (persist) {
    try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(chatAppearance)); } catch {}
  }
  if ($('ap-font-size-val')) $('ap-font-size-val').textContent = `${chatAppearance.fontSize}px（仅缩放对话内容）`;
  if ($('ap-code-size-val')) $('ap-code-size-val').textContent = `${chatAppearance.codeSize}px`;
  const savedTheme = (() => { try { const v = localStorage.getItem(THEME_STORAGE_KEY); return v === 'light' || v === 'dark' ? v : 'system'; } catch { return 'system'; } })();
  for (const b of document.querySelectorAll<HTMLButtonElement>('#ap-theme-group [data-ap-theme]')) {
    b.classList.toggle('active', b.dataset.apTheme === savedTheme);
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>('#ap-code-group [data-ap-code]')) {
    b.classList.toggle('active', Number(b.dataset.apCode) === chatAppearance.codeSize);
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>('#ap-lh-group [data-ap-lh]')) {
    b.classList.toggle('active', b.dataset.apLh === chatAppearance.lineHeight);
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>('#ap-width-group [data-ap-width]')) {
    b.classList.toggle('active', b.dataset.apWidth === chatAppearance.threadWidth);
  }
}
function adjustChatFontSize(delta: number) {
  const next = Math.min(18, Math.max(12, chatAppearance.fontSize + delta));
  if (next === chatAppearance.fontSize) return;
  chatAppearance.fontSize = next;
  applyChatAppearance(true);
  showRemoteToast(`对话字号已调整为 ${next}px`);
}
function resetChatFontSize() {
  chatAppearance.fontSize = DEFAULT_APPEARANCE.fontSize;
  applyChatAppearance(true);
  showRemoteToast(`对话字号已重置为 ${DEFAULT_APPEARANCE.fontSize}px`);
}
function openAppearanceDialog() {
  applyChatAppearance(false);
  showDialog('appearance-dialog');
}

// Export current session as Markdown
function readConversation(s: any, isCurrent = () => true) {
  const stamp = generation;
  const local = epoch === s.historyEpoch ? rows.slice() : [];
  return completeTranscript(s, local, async afterSeq => {
    if (!isCurrent() || stamp !== generation || selected !== s.id) throw Error('REQUEST_ABORTED');
    return action('history', { sessionId: s.id, afterSeq });
  });
}

async function exportCurrentSessionMarkdown() {
  const s = thread();
  if (!s) { showRemoteToast('请先选择一个会话'); return; }
  const p = projectById(s.workspaceId);
  const lines: string[] = [
    `# ${s.title || 'Telra 会话'}`,
    '',
    `- 项目：${p?.label || '未绑定'}`,
    `- 导出时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    '',
    '---',
    '',
  ];
  const stamp = generation;
  try {
    const all = await readConversation(s);
    if (generation !== stamp || selected !== s.id) return;
    if (thread()?.historyEpoch !== s.historyEpoch) throw Error('会话历史已变化，请刷新重试。');
    lines.push(transcriptMarkdown(all));
  } catch (err: any) {
    if (generation === stamp) showRemoteToast('导出失败：' + message(err));
    return;
  }
  const safeName = String(s.title || 'telra-session').replace(/[\\/:*?"<>|\0-\x1f]+/g, '_').slice(0, 64) || 'telra-session';
  const markdown = lines.join('\n');
  if (native) {
    try {
      const res = await action('saveTextFile', { name: `${safeName}.md`, data: markdown, ext: 'md' });
      if (res?.saved) showRemoteToast(`已保存 ${safeName}.md`);
    } catch (err: any) {
      showRemoteToast('导出失败：' + message(err));
    }
    return;
  }
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeName}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showRemoteToast(`已导出 ${safeName}.md`);
}

// In-thread search
const threadSearch = new ThreadSearch($('events'), $('thread-search-count'), () => timelineScroller.unpin());
let threadSearchRequest = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
function runThreadSearch() {
  const request = ++threadSearchRequest;
  clearTimeout(searchTimer);
  threadSearch.match($('thread-search-input').value);
  const s = thread(), stamp = generation;
  if (!s || !$('thread-search-input').value.trim() || (!hasOlder && seq >= s.lastSeq)) return;
  const current = () => generation === stamp && selected === s.id && request === threadSearchRequest && !$('thread-search-bar').hidden;
  $('thread-search-count').textContent = '搜索中…';
  searchTimer = setTimeout(async () => {
    try {
      const all = await readConversation(s, current);
      if (!current() || !all.length) return;
      if (thread()?.historyEpoch !== s.historyEpoch) throw Error('INVALID_HISTORY_PAGE');
      // Keep deltas received during pagination. Never overwrite newer messages.
      rows = [...all, ...rows.filter(r => r.seq > all.length)];
      firstSeq = 1;
      hasOlder = false;
      epoch = s.historyEpoch;
      seq = rows.at(-1).seq;
      updateOlderUI();
      drawHistory(effectiveRows(), false, { force: true });
    } catch {
      if (current()) $('thread-search-count').textContent = '仅已加载 ' + threadSearch.count;
    }
  }, 250);
}
function openThreadSearch() {
  const bar = $('thread-search-bar');
  if (!bar) return;
  bar.hidden = false;
  $('thread-search-input')?.focus();
  $('thread-search-input')?.select?.();
  runThreadSearch();
}
function closeThreadSearch() {
  threadSearchRequest++;
  clearTimeout(searchTimer);
  $('thread-search-input').value = '';
  if ($('thread-search-bar')) $('thread-search-bar').hidden = true;
  threadSearch.clear();
}

// Right Dock: Files & Git Changes
type DockFilesMode = 'changes' | 'tree';
let dockFilesMode: DockFilesMode = 'changes';
const workspaceGitCache = new Map<string, { ts: number; data: any }>();
const workspaceTreeCache = new Map<string, { ts: number; entries: any[]; truncated: boolean }>();
let dockSearchOverride: { workspaceId: string; query: string; entries: any[] } | null = null;
let dockFilesBusy = false;
let dockPreviewPath = '';
let dockGitPollWs = '';
let dockProjectKey = '';
let dockPreviewRequest = 0;
let dockListRequest = 0;
let dockSearchRequest = 0;
let dockTreeDir = '.';
let dockTreePage = 1;
let dockSubtree: { entries: any[]; truncated: boolean } | null = null;
let dockFilesError = '';

function syncFileProject() {
  const p = currentInspectableProject();
  const key = JSON.stringify([accountEpoch, p?.id, p?.deviceId, p?.localMode ?? p?.mode, p?.grantVersion]);
  if (key === dockProjectKey) return;
  dockProjectKey = key;
  workspaceTreeCache.clear();
  workspaceGitCache.clear();
  dockGitPollWs = '';
  navigateDirectory('.', false);
}
function navigateDirectory(path: string, load = true) {
  dockTreeDir = path;
  dockSubtree = null;
  dockTreePage = 1;
  dockListRequest++;
  dockSearchRequest++;
  dockFilesBusy = false;
  dockFilesError = '';
  dockSearchOverride = null;
  $('dock-files-filter').value = '';
  closeDockFilePreview();
  if (load) void loadDockFilesPanel(false);
}

function currentInspectableProject() {
  const p = project();
  if (!p || !online) return null;
  const d = deviceById(p.deviceId);
  if (!d?.online || d.disabled || !p.ready) return null;
  const mode = p.localMode ?? p.mode;
  if (!mode || mode === 'revoked') return null;
  return p;
}
function citePathIntoDraft(relPath: string) {
  const d = $('draft');
  if (!d || !relPath) return;
  const snippet = `@${relPath} `;
  const start = d.selectionStart ?? d.value.length;
  const end = d.selectionEnd ?? d.value.length;
  const before = d.value.slice(0, start);
  const pad = before && !/\s$/.test(before) ? ' ' : '';
  d.value = before + pad + snippet + d.value.slice(end);
  const nextPos = (before + pad + snippet).length;
  d.focus();
  d.setSelectionRange?.(nextPos, nextPos);
  rememberInput();
  showRemoteToast(`已引用 ${relPath}`);
}
function syncStatusBarGitInfo() {
  syncFileProject();
  const btn = $('sb-git-btn');
  const p = currentInspectableProject();
  if (!btn || !p) {
    if (btn) btn.hidden = true;
    if ($('dock-files-badge')) $('dock-files-badge').hidden = true;
    return;
  }
  const cached = workspaceGitCache.get(p.id);
  if (!cached && dockGitPollWs !== p.id && (p.localMode ?? p.mode) === 'execute') {
    const key = dockProjectKey;
    dockGitPollWs = p.id;
    void action('workspaceInspect', { workspaceId: p.id, action: 'gitStatus' })
      .then(data => {
        if (key !== dockProjectKey || currentInspectableProject()?.id !== p.id) return;
        workspaceGitCache.set(p.id, { ts: Date.now(), data });
        syncStatusBarGitInfo();
        if (browserDockOpen && toolDockTab === 'files') renderDockFilesPanel();
      })
      .catch(() => {})
      .finally(() => { if (key === dockProjectKey && dockGitPollWs === p.id) dockGitPollWs = ''; });
    return;
  }
  const g = cached?.data;
  if (!g || !g.available || !g.isGitRepo) {
    btn.hidden = true;
    if ($('dock-files-badge')) $('dock-files-badge').hidden = true;
    return;
  }
  btn.hidden = false;
  if ($('sb-git-branch')) $('sb-git-branch').textContent = g.branch || 'HEAD';
  const cnt = Array.isArray(g.files) ? g.files.length : 0;
  if ($('sb-git-count')) { $('sb-git-count').textContent = String(cnt); $('sb-git-count').hidden = cnt === 0; }
  if ($('dock-files-badge')) { $('dock-files-badge').textContent = String(cnt); $('dock-files-badge').hidden = cnt === 0; }
  if ($('dock-changes-count')) { $('dock-changes-count').textContent = String(cnt); $('dock-changes-count').hidden = cnt === 0; }
}
function closeDockFilePreview() {
  dockPreviewRequest++;
  dockPreviewPath = '';
  $('dock-preview-body')?.replaceChildren();
  if ($('dock-preview-path')) $('dock-preview-path').textContent = '';
  if ($('dock-file-preview')) $('dock-file-preview').hidden = true;
  if ($('dock-files-list')) $('dock-files-list').hidden = false;
}
async function openDockFilePreview(relPath: string, kind: 'read' | 'diff', staged = false, offset = 0) {
  const p = currentInspectableProject();
  if (!p) return;
  const request = ++dockPreviewRequest;
  const current = () => request === dockPreviewRequest && currentInspectableProject()?.id === p.id;
  dockPreviewPath = relPath;
  if ($('dock-files-list')) $('dock-files-list').hidden = true;
  if ($('dock-file-preview')) $('dock-file-preview').hidden = false;
  if ($('dock-preview-path')) $('dock-preview-path').textContent = relPath;
  const body = $('dock-preview-body');
  body.replaceChildren(element('p', kind === 'diff' ? '正在加载变更 Diff…' : '正在读取文件内容…', 'list-empty'));
  try {
    if (kind === 'diff') {
      const res = await action('workspaceInspect', { workspaceId: p.id, action: 'gitDiff', path: relPath, staged });
      if (!current()) return;
      if (!res?.diff) {
        body.replaceChildren(element('p', '该文件暂无可展示的文本差异。', 'list-empty'));
        return;
      }
      const pre = element('pre', undefined, 'dock-preview-pre dock-preview-code');
      for (const line of String(res.diff).replace(/\r\n/g, '\n').split('\n')) {
        const span = element('span', line + '\n', 'dock-diff-line' + (
          line.startsWith('+++') || line.startsWith('---') ? '' :
          line.startsWith('+') ? ' add' :
          line.startsWith('-') ? ' del' :
          line.startsWith('@@') ? ' hunk' : ''
        ));
        pre.append(span);
      }
      body.replaceChildren(pre);
      if (res.truncated) body.prepend(element('p', '差异较大，仅显示部分内容。', 'dock-plugin-desc'));
    } else {
      const res = await action('workspaceInspect', { workspaceId: p.id, action: 'read', path: relPath, offset, length: 300 });
      if (!current()) return;
      if (res?.image && res.dataBase64) {
        const img = document.createElement('img');
        img.src = `data:${res.mime || 'image/png'};base64,${res.dataBase64}`;
        img.alt = relPath;
        img.style.maxWidth = '100%';
        img.style.display = 'block';
        img.style.margin = '12px auto';
        body.replaceChildren(img);
        return;
      }
      const pre = element('pre', undefined, 'dock-preview-pre dock-preview-code');
      const code = document.createElement('code');
      const ext = (relPath.split('.').pop() || '').toLowerCase();
      highlightCode(code, String(res?.content || ''), ext);
      pre.append(code);
      body.replaceChildren(pre);
      body.scrollTop = 0;
      if (offset || res.truncated) {
        const pager = element('div', undefined, 'dock-preview-pager');
        const prev = element('button', '上一页', 'dock-link-btn');
        const next = element('button', '下一页', 'dock-link-btn');
        prev.type = next.type = 'button';
        prev.disabled = offset === 0;
        next.disabled = !(res.endLine > offset && (res.totalLines == null ? res.truncated : res.endLine < res.totalLines));
        prev.onclick = () => void openDockFilePreview(relPath, 'read', false, Math.max(0, offset - 300));
        next.onclick = () => void openDockFilePreview(relPath, 'read', false, res.endLine);
        pager.append(prev, element('span', res.startLine + '–' + res.endLine + ' / ' + (res.totalLines ?? '?')), next);
        body.prepend(pager);
        if (res.truncated && next.disabled) body.append(element('p', '单页过长，内容已截断。', 'dock-plugin-desc'));
      }
    }
  } catch (err: any) {
    if (!current()) return;
    body.replaceChildren(element('p', '加载失败：' + message(err), 'list-empty'));
  }
}
function renderDockFilesPanel() {
  const p = currentInspectableProject();
  const statusBox = $('dock-files-status');
  const listEl = $('dock-files-list');
  const branchChip = $('dock-git-branch-chip');
  const searchRow = $('dock-files-search-row');
  if ($('dock-files-mode-changes')) {
    $('dock-files-mode-changes').classList.toggle('active', dockFilesMode === 'changes');
    $('dock-files-mode-changes').setAttribute('aria-selected', String(dockFilesMode === 'changes'));
  }
  if ($('dock-files-mode-tree')) {
    $('dock-files-mode-tree').classList.toggle('active', dockFilesMode === 'tree');
    $('dock-files-mode-tree').setAttribute('aria-selected', String(dockFilesMode === 'tree'));
  }
  if (searchRow) searchRow.hidden = dockFilesMode !== 'tree';
  if (!p) {
    if (branchChip) branchChip.hidden = true;
    if (statusBox) {
      statusBox.hidden = false;
      statusBox.replaceChildren(element('span', '请选择已在线且已授权的项目以浏览文件与 Git 变更。'));
    }
    if (listEl) listEl.replaceChildren();
    closeDockFilePreview();
    return;
  }
  if (dockFilesError && statusBox) {
    statusBox.hidden = false;
    statusBox.replaceChildren(element('span', dockFilesError));
    listEl?.replaceChildren();
    return;
  }
  if (dockFilesMode === 'changes') {
    const g = workspaceGitCache.get(p.id)?.data;
    if (!g) {
      if (statusBox) statusBox.hidden = true;
      if (listEl && !dockPreviewPath) listEl.replaceChildren(element('p', dockFilesBusy ? '正在获取 Git 变更…' : '点击右上角刷新按钮查看 Git 变更。', 'list-empty'));
      return;
    }
    if (branchChip) {
      branchChip.textContent = g.branch ? `⎇ ${g.branch}` : '';
      branchChip.hidden = !g.branch;
    }
    if (!g.available && g.reason === 'EXECUTE_PERMISSION_REQUIRED') {
      if (statusBox) {
        statusBox.hidden = false;
        const btn = element('button', '调整项目权限', 'secondary dock-mini-btn');
        btn.type = 'button';
        btn.onclick = () => openProject(false);
        statusBox.replaceChildren(element('span', '查看 Git 分支与 Diff 需要该项目开启「完全访问」权限（仍可在「文件树」标签只读浏览代码）。'), btn);
      }
      if (listEl) listEl.replaceChildren();
      return;
    }
    if (!g.isGitRepo) {
      if (statusBox) {
        statusBox.hidden = false;
        statusBox.replaceChildren(element('span', '当前项目不是 Git 仓库，可切换到「文件树」浏览项目代码。'));
      }
      if (listEl) listEl.replaceChildren();
      return;
    }
    if (statusBox) statusBox.hidden = true;
    const files = Array.isArray(g.files) ? g.files : [];
    const badgeChar: Record<string, string> = { modified: 'M', added: 'A', deleted: 'D', renamed: 'R', untracked: 'U', conflict: '!' };
    const frag = document.createDocumentFragment();
    if (g.truncated) frag.append(element('p', '变更数量或输出超过上限，仅显示部分文件。', 'dock-plugin-desc'));
    const groups = [true, false].map(staged => ({
      staged, files: files.filter(f => staged ? f.staged : f.unstaged || !f.staged),
    }));
    for (const { staged, files: group } of groups) {
      if (!group.length) continue;
      frag.append(element('strong', (staged ? '已暂存' : '未暂存') + ' · ' + group.length, 'dock-plugin-desc'));
      for (const f of group) {
        const row = element('button', undefined, 'dock-file-row');
        row.type = 'button';
        row.title = f.path;
        const namePart = f.path.split('/').pop() || f.path;
        const dirPart = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
        const labelSpan = element('span', namePart, 'dock-file-name');
        if (dirPart) labelSpan.append(element('span', dirPart, 'dock-file-dir'));
        const cite = element('span', '引用', 'dock-file-cite');
        cite.onclick = e => { e.stopPropagation(); citePathIntoDraft(f.path); };
        row.append(element('span', badgeChar[f.status] || 'M', `git-badge ${f.status || 'modified'}`), labelSpan, cite);
        const flag = staged ? f.indexStatus : f.worktreeStatus;
        if (flag && flag !== '?' && flag !== ' ') row.firstElementChild!.textContent = flag;
        row.onclick = () => void openDockFilePreview(f.path, 'diff', staged);
        frag.append(row);
      }
    }
    if (!files.length) frag.append(element('p', '工作区干净，暂无未提交变更。', 'list-empty'));
    if (listEl) listEl.replaceChildren(frag);
  } else {
    if (statusBox) statusBox.hidden = true;
    const rawFilter = ($('dock-files-filter')?.value || '').trim();
    const filterText = rawFilter.toLocaleLowerCase();
    const override = dockSearchOverride && dockSearchOverride.workspaceId === p.id && dockSearchOverride.query === rawFilter ? dockSearchOverride : null;
    if (branchChip) branchChip.hidden = true;
    const cached = dockTreeDir === '.' ? workspaceTreeCache.get(p.id) : dockSubtree;
    if (!override && !cached) {
      if (listEl && !dockPreviewPath) listEl.replaceChildren(element('p', dockFilesBusy ? '正在加载项目文件…' : '暂无文件数据，点击刷新。', 'list-empty'));
      return;
    }
    const entries = override
      ? override.entries
      : (cached?.entries || []).filter(e => !filterText || e.path.toLocaleLowerCase().includes(filterText));
    const frag = document.createDocumentFragment();
    if (dockTreeDir !== '.' || override) {
      const parent = element('button', override ? '← 返回目录' : '↑ 上一级 · ' + dockTreeDir, 'dock-file-row');
      parent.type = 'button';
      parent.onclick = () => navigateDirectory(override ? dockTreeDir : dockTreeDir.split('/').slice(0, -1).join('/') || '.');
      frag.append(parent);
    }
    const limit = dockTreePage * 200;
    for (const entry of entries.slice(0, limit)) {
      const row = element('button', undefined, 'dock-file-row');
      row.type = 'button';
      row.style.paddingLeft = `${8 + Math.max(0, (entry.depth - 1) * 14)}px`;
      row.title = entry.path;
      const labelSpan = element('span', entry.name, 'dock-file-name');
      if (override && entry.path.includes('/')) {
        labelSpan.append(element('span', entry.path.slice(0, entry.path.lastIndexOf('/')), 'dock-file-dir'));
      }
      row.append(icon(entry.kind === 'dir' ? 'folder' : 'file'), labelSpan);
      if (entry.kind === 'file') {
        const cite = element('span', '引用', 'dock-file-cite');
        cite.onclick = e => { e.stopPropagation(); citePathIntoDraft(entry.path); };
        row.append(cite);
        row.onclick = () => void openDockFilePreview(entry.path, 'read');
      } else {
        row.onclick = () => navigateDirectory(entry.path);
      }
      frag.append(row);
    }
    if (entries.length > limit) {
      const more = element('button', '显示更多（剩余 ' + (entries.length - limit) + '）', 'dock-file-row');
      more.type = 'button';
      more.onclick = () => { dockTreePage++; renderDockFilesPanel(); };
      frag.append(more);
    } else if (!override && cached?.truncated) {
      frag.append(element('p', '目录列表已截断，可进入子目录或按 Enter 搜索整个项目。', 'dock-plugin-desc'));
    }
    if (!entries.length) {
      frag.append(element('p', override ? `全项目未找到包含「${rawFilter}」的文件。` : (filterText ? '未匹配到文件，按 Enter 执行全项目搜索。' : '目录为空。'), 'list-empty'));
    }
    if (listEl) listEl.replaceChildren(frag);
  }
}
async function loadDockFilesPanel(force = false) {
  const p = currentInspectableProject();
  if (!p || (!force && dockFilesBusy)) { renderDockFilesPanel(); return; }
  const now = Date.now();
  const needGit = dockFilesMode === 'changes' && (force || !workspaceGitCache.has(p.id) || now - (workspaceGitCache.get(p.id)?.ts || 0) > 25000);
  const needTree = dockFilesMode === 'tree' && (force || (dockTreeDir === '.'
    ? !workspaceTreeCache.has(p.id) || now - (workspaceTreeCache.get(p.id)?.ts || 0) > 60000
    : !dockSubtree));
  if (!needGit && !needTree) { renderDockFilesPanel(); return; }
  const request = ++dockListRequest;
  dockFilesBusy = true;
  dockFilesError = '';
  renderDockFilesPanel();
  try {
    if (needGit) {
      const data = await action('workspaceInspect', { workspaceId: p.id, action: 'gitStatus' });
      if (request !== dockListRequest || currentInspectableProject()?.id !== p.id) return;
      workspaceGitCache.set(p.id, { ts: Date.now(), data });
      syncStatusBarGitInfo();
    }
    if (needTree) {
      const data = await action('workspaceInspect', { workspaceId: p.id, action: 'tree', path: dockTreeDir, depth: dockTreeDir === '.' ? 3 : 1 });
      if (request !== dockListRequest || currentInspectableProject()?.id !== p.id) return;
      const result = { ts: Date.now(), entries: Array.isArray(data?.entries) ? data.entries : [], truncated: Boolean(data?.truncated) };
      if (dockTreeDir === '.') workspaceTreeCache.set(p.id, result);
      else dockSubtree = result;
    }
  } catch (err: any) {
    if (request === dockListRequest) dockFilesError = '加载失败：' + message(err);
  } finally {
    if (request === dockListRequest) {
      dockFilesBusy = false;
      renderDockFilesPanel();
    }
  }
}

// Composer slash commands, @ file completion, and prompt history
const sentInputHistory = new Map<string, string>();
function rememberSentPrompt(text: string, key: string) {
  sentInputHistory.delete(key);
  sentInputHistory.set(key, text);
  if (sentInputHistory.size > 30) sentInputHistory.delete(sentInputHistory.keys().next().value!);
}
interface ComposerSuggestion { key: string; iconName: string; title: string; subtitle: string; apply: () => void; }
let composerSuggestions: ComposerSuggestion[] = [];
let composerPopupIdx = 0;
function hideComposerPopup() {
  composerSuggestions = [];
  composerPopupIdx = 0;
  if ($('composer-popup')) $('composer-popup').hidden = true;
}
function getSlashCommands(): ComposerSuggestion[] {
  const builtins: ComposerSuggestion[] = [
    { key: '/compact', iconName: 'compress', title: '/compact', subtitle: '压缩当前会话上下文', apply: () => { $('draft').value = ''; rememberInput(); setBrowserDockOpen(true, 'memory'); $('dock-ctx-compact-btn')?.click(); } },
    { key: '/new', iconName: 'new', title: '/new', subtitle: '开启新对话', apply: () => { $('draft').value = ''; rememberInput(); openThread(null); } },
    { key: '/auto', iconName: 'spark', title: '/auto', subtitle: '切换当前会话无人值守模式', apply: () => { $('draft').value = ''; rememberInput(); $('autonomous-toggle')?.click(); } },
    { key: '/mcp', iconName: 'sliders', title: '/mcp', subtitle: '查看 MCP 插件与工具状态', apply: () => { $('draft').value = ''; rememberInput(); setBrowserDockOpen(true, 'plugins'); } },
    { key: '/skills', iconName: 'spark', title: '/skills', subtitle: '浏览并搜索项目技能', apply: () => {
      $('draft').value = ''; rememberInput(); setBrowserDockOpen(true, 'memory');
      $('dock-skills-card').scrollIntoView({ block: 'nearest' });
      $('dock-skills-filter').focus();
    } },
    { key: '/files', iconName: 'diff', title: '/files', subtitle: '打开右侧项目文件与 Git 变更面板', apply: () => { $('draft').value = ''; rememberInput(); setBrowserDockOpen(true, 'files'); } },
    { key: '/export', iconName: 'export', title: '/export', subtitle: '导出当前会话为 Markdown', apply: () => { $('draft').value = ''; rememberInput(); exportCurrentSessionMarkdown(); } },
    { key: '/search', iconName: 'search', title: '/search', subtitle: '在当前对话中搜索消息', apply: () => { $('draft').value = ''; rememberInput(); openThreadSearch(); } },
    { key: '/appearance', iconName: 'type', title: '/appearance', subtitle: '打开阅读外观与排版设置', apply: () => { $('draft').value = ''; rememberInput(); openAppearanceDialog(); } },
    { key: '/theme', iconName: 'moon', title: '/theme', subtitle: '切换浅色 / 深色主题', apply: () => { $('draft').value = ''; rememberInput(); applyThemePreference(currentResolvedTheme() === 'dark' ? 'light' : 'dark', true); } },
    { key: '/clear', iconName: 'close', title: '/clear', subtitle: '清空当前草稿', apply: () => { $('draft').value = ''; rememberInput(); } },
  ];
  const usedKeys = new Set(builtins.map(c => c.key));
  const p = project();
  const skills = Array.isArray(p?.projectSkills) ? p.projectSkills : [];
  for (const sk of skills) {
    const rawKey = '/' + String(sk.id || '').trim().toLowerCase();
    if (rawKey.length <= 1) continue;
    const key = usedKeys.has(rawKey) ? `/skill:${String(sk.id || '').trim().toLowerCase()}` : rawKey;
    if (usedKeys.has(key)) continue;
    usedKeys.add(key);
    const label = sk.name && sk.name !== sk.id ? `${sk.name} — ${sk.description || sk.path}` : (sk.description || sk.path || '本地项目技能');
    builtins.push({
      key,
      iconName: 'spark',
      title: key,
      subtitle: `[技能] ${label}`,
      apply: () => applyProjectSkillToDraft(sk),
    });
  }
  return builtins;
}
function tryExecuteSlashInput(raw: string): boolean {
  const match = getSlashCommands().find(c => c.key === raw.toLowerCase());
  if (!match) return false;
  hideComposerPopup();
  match.apply();
  return true;
}
function renderComposerPopup() {
  const pop = $('composer-popup');
  if (!pop) return;
  if (!composerSuggestions.length) { pop.hidden = true; return; }
  composerPopupIdx = Math.max(0, Math.min(composerSuggestions.length - 1, composerPopupIdx));
  const frag = document.createDocumentFragment();
  composerSuggestions.forEach((item, i) => {
    const btn = element('button', undefined, 'composer-popup-item');
    btn.type = 'button';
    btn.setAttribute('role', 'option');
    btn.dataset.selected = i === composerPopupIdx ? 'true' : 'false';
    btn.append(icon(item.iconName), element('strong', item.title), element('small', item.subtitle));
    btn.onmouseenter = () => { composerPopupIdx = i; renderComposerPopup(); };
    btn.onmousedown = e => { e.preventDefault(); hideComposerPopup(); item.apply(); };
    frag.append(btn);
  });
  pop.replaceChildren(frag);
  pop.hidden = false;
}
function updateComposerPopup() {
  const d = $('draft');
  if (!d) return;
  const val = d.value || '';
  const caret = d.selectionStart ?? val.length;
  const beforeCaret = val.slice(0, caret);
  if (/^\/[a-z0-9_:-]*$/i.test(val)) {
    const q = val.toLowerCase();
    const qBare = q.slice(1);
    const all = getSlashCommands();
    const prefixMatches = all.filter(c => c.key.startsWith(q));
    const fuzzyMatches = qBare
      ? all.filter(c => !c.key.startsWith(q) && (c.key.includes(qBare) || c.subtitle.toLowerCase().includes(qBare)))
      : [];
    composerSuggestions = [...prefixMatches, ...fuzzyMatches].slice(0, 14);
    composerPopupIdx = 0;
    renderComposerPopup();
    return;
  }
  const mentionMatch = beforeCaret.match(/(?:^|\s)@([^\s@]{0,64})$/);
  const p = currentInspectableProject();
  if (mentionMatch && p) {
    const term = mentionMatch[1]!.toLocaleLowerCase();
    const cached = workspaceTreeCache.get(p.id);
    if (!cached && !dockFilesBusy) {
      const key = dockProjectKey;
      void action('workspaceInspect', { workspaceId: p.id, action: 'tree', path: '.', depth: 3 })
        .then(data => {
          if (key !== dockProjectKey || currentInspectableProject()?.id !== p.id) return;
          workspaceTreeCache.set(p.id, { ts: Date.now(), entries: Array.isArray(data?.entries) ? data.entries : [], truncated: Boolean(data?.truncated) });
          updateComposerPopup();
        })
        .catch(() => {});
    }
    const files = (cached?.entries || []).filter(e => e.kind === 'file' && (!term || e.path.toLocaleLowerCase().includes(term))).slice(0, 10);
    composerSuggestions = files.map(f => ({
      key: f.path,
      iconName: 'file',
      title: f.name,
      subtitle: f.path,
      apply: () => {
        const replaceStart = caret - mentionMatch[1]!.length - 1;
        const next = val.slice(0, replaceStart) + `@${f.path} ` + val.slice(caret);
        d.value = next;
        const pos = replaceStart + f.path.length + 2;
        d.focus();
        d.setSelectionRange?.(pos, pos);
        rememberInput();
      },
    }));
    composerPopupIdx = 0;
    renderComposerPopup();
    return;
  }
  hideComposerPopup();
}
function handleComposerPopupKey(e: KeyboardEvent): boolean {
  if (!composerSuggestions.length || $('composer-popup')?.hidden) return false;
  if (e.key === 'Escape') { e.preventDefault(); hideComposerPopup(); return true; }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    composerPopupIdx = (composerPopupIdx + (e.key === 'ArrowDown' ? 1 : -1) + composerSuggestions.length) % composerSuggestions.length;
    renderComposerPopup();
    return true;
  }
  if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    const item = composerSuggestions[composerPopupIdx];
    hideComposerPopup();
    item?.apply();
    return true;
  }
  return false;
}

function initMilestone5Controls() {
  applyChatAppearance(false);
  if ($('dock-tab-files')) $('dock-tab-files').onclick = () => setToolDockTab('files');
  if ($('dock-files-mode-changes')) $('dock-files-mode-changes').onclick = () => { dockFilesMode = 'changes'; navigateDirectory('.'); };
  if ($('dock-files-mode-tree')) $('dock-files-mode-tree').onclick = () => { dockFilesMode = 'tree'; navigateDirectory('.'); };
  if ($('dock-files-refresh')) $('dock-files-refresh').onclick = () => { dockSearchOverride = null; closeDockFilePreview(); void loadDockFilesPanel(true); };
  if ($('dock-files-filter')) {
    $('dock-files-filter').oninput = () => {
      dockSearchRequest++;
      dockTreePage = 1;
      const cur = ($('dock-files-filter')?.value || '').trim();
      if (dockSearchOverride && dockSearchOverride.query !== cur) dockSearchOverride = null;
      renderDockFilesPanel();
    };
    $('dock-files-filter').onkeydown = (e: KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const p = currentInspectableProject();
        const q = ($('dock-files-filter').value || '').trim();
        if (!p || !q) return;
        const request = ++dockSearchRequest;
        void action('workspaceInspect', { workspaceId: p.id, action: 'searchFiles', query: q })
          .then(res => {
            if (request !== dockSearchRequest || currentInspectableProject()?.id !== p.id) return;
            const found = (res?.files || []).map((fp: string) => ({ name: fp.split('/').pop() || fp, path: fp, kind: 'file', depth: 1 }));
            dockSearchOverride = { workspaceId: p.id, query: q, entries: found };
            renderDockFilesPanel();
          })
          .catch(err => showRemoteToast('搜索失败：' + message(err)));
      }
    };
  }
  if ($('dock-preview-cite')) $('dock-preview-cite').onclick = () => citePathIntoDraft(dockPreviewPath);
  if ($('dock-preview-copy')) $('dock-preview-copy').onclick = () => { if (dockPreviewPath) void writeClipboard(dockPreviewPath).then(ok => { if (ok) showRemoteToast('已复制路径'); }); };
  if ($('dock-preview-close')) $('dock-preview-close').onclick = () => closeDockFilePreview();
  if ($('sb-git-btn')) $('sb-git-btn').onclick = () => { dockFilesMode = 'changes'; closeDockFilePreview(); setBrowserDockOpen(true, 'files'); void loadDockFilesPanel(true); };

  const more = $('session-more-dialog');
  $('session-more').onclick = () => {
    const id = selected;
    for (const button of more.querySelectorAll('button[data-action]')) {
      const target = $(button.dataset.action);
      button.disabled = target.disabled;
      button.hidden = target.hidden;
      button.onclick = () => {
        more.close();
        if (id && id === selected) target.click();
      };
    }
    more.showModal();
  };
  if ($('search-thread-btn')) $('search-thread-btn').onclick = () => openThreadSearch();
  if ($('export-session-btn')) $('export-session-btn').onclick = () => exportCurrentSessionMarkdown();
  if ($('appearance-btn')) $('appearance-btn').onclick = () => openAppearanceDialog();
  if ($('appearance-menu')) $('appearance-menu').onclick = () => { $('account-dialog').close(); openAppearanceDialog(); };

  if ($('thread-search-input')) {
    $('thread-search-input').oninput = () => runThreadSearch();
    $('thread-search-input').onkeydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); closeThreadSearch(); }
      else if (e.key === 'Enter') { e.preventDefault(); threadSearch.move(e.shiftKey ? -1 : 1); }
    };
  }
  if ($('thread-search-prev')) $('thread-search-prev').onclick = () => threadSearch.move(-1);
  if ($('thread-search-next')) $('thread-search-next').onclick = () => threadSearch.move(1);
  if ($('thread-search-close')) $('thread-search-close').onclick = () => closeThreadSearch();

  for (const b of document.querySelectorAll<HTMLButtonElement>('#ap-theme-group [data-ap-theme]')) {
    b.onclick = () => { applyThemePreference((b.dataset.apTheme || 'system') as any, true); applyChatAppearance(false); };
  }
  if ($('ap-font-dec')) $('ap-font-dec').onclick = () => adjustChatFontSize(-1);
  if ($('ap-font-reset')) $('ap-font-reset').onclick = () => resetChatFontSize();
  if ($('ap-font-inc')) $('ap-font-inc').onclick = () => adjustChatFontSize(1);
  for (const b of document.querySelectorAll<HTMLButtonElement>('#ap-code-group [data-ap-code]')) {
    b.onclick = () => { chatAppearance.codeSize = Number(b.dataset.apCode) || 12.5; applyChatAppearance(true); };
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>('#ap-lh-group [data-ap-lh]')) {
    b.onclick = () => { chatAppearance.lineHeight = b.dataset.apLh || '1.62'; applyChatAppearance(true); };
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>('#ap-width-group [data-ap-width]')) {
    b.onclick = () => { chatAppearance.threadWidth = b.dataset.apWidth || '744px'; applyChatAppearance(true); };
  }
  $('draft')?.addEventListener('blur', () => setTimeout(hideComposerPopup, 140));
}
initMilestone5Controls();
hydrateShortcutChips();
initRailResizer();
loginView(undefined, Boolean(native)); void refresh(true);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    return;
  }
  if (!busy) {
    streamReconnectAttempts = 0;
    clearStreamReconnect();
    void refresh(true).then(() => { if (tab === 'chat' && selected) ensureStream({ immediate: true }); });
  } else {
    scheduleNextPoll();
  }
});
window.addEventListener('online', () => {
  if (!busy && (restoring || state)) {
    streamReconnectAttempts = 0;
    clearStreamReconnect();
    void refresh(true).then(() => { if (tab === 'chat' && selected) ensureStream({ immediate: true }); });
  }
});
