'use strict';
const routes = {
  state: [], login: ['username','password'], changePassword: ['current','password'], logout: [], admin: [], disable: ['id','disabled'],
  quota: [],
  deleteDevice: ['id'], pruneDevices: [],
  adminUsers: [], adminUsage: [], createUser: ['username','password','isAdmin'],
  resetUserPassword: ['userId','password'], setUserAdmin: ['userId','isAdmin'], deleteUser: ['userId'],
  chooseWorkspace: [], removeWorkspace: ['workspaceId'], permission: ['workspaceId','mode'],
  create: ['workspaceId','requestId','title'],
  renameSession: ['sessionId','title'], deleteSession: ['sessionId'],
  setSessionOptions: ['sessionId'],
  compactSession: ['sessionId'],
  send: ['sessionId','requestId','text'], history: ['sessionId','afterSeq'], historyBefore: ['sessionId','beforeSeq'],
  stop: ['sessionId','requestId','turnId'],
  removeQueuedMessage: ['sessionId','queueId'],
  flushQueuedMessages: ['sessionId'],
  steerQueuedMessage: ['sessionId','queueId'],
  answerQuestion: ['sessionId','requestId','questionId'],
  subscribe: ['sessionId','afterSeq'], unsubscribe: [],
  reviewList: ['workspaceId'], reviewSubmit: ['workspaceId','requestId','operationId','expectedDigest','note'],
  chooseAttachment: ['sessionId'], uploadAttachment: ['sessionId','name','mime','dataBase64'],
  fetchAttachment: ['sessionId','attachmentId'],
  fetchWorkspaceImage: ['sessionId','path'],
  workspaceInspect: ['workspaceId','action'],
  openExternal: ['url'],
  saveImageFile: ['name','mime','dataBase64'],
  saveTextFile: ['name','data'],
  readClipboardFiles: [],
  pickLocalFiles: [],
  memoriesList: ['scope'], memoriesSave: ['scope','key','content'], memoriesDelete: ['scope','key'], memoriesClear: ['scope'],
  updateStatus: [], updateCheck: [], updateDownload: [], updateCancel: [], updateInstall: [], updateSettings: [], updateDismiss: ['version'],
  browserStatus: [], browserUpdateSettings: [], browserShowBuiltin: [], browserHideBuiltin: [], browserResetBuiltin: [],
  browserDockSync: [], browserDockNavigate: ['action'],
  windowControl: ['action'],
  notifyDesktop: ['title','body'],
  pluginsStatus: [], pluginsSave: ['plugin'], pluginsImportJson: ['json'], pluginsInstallPreset: ['presetId'],
  pluginsSetEnabled: ['pluginId', 'enabled'], pluginsTest: ['pluginId'], pluginsSetToolEnabled: ['pluginId', 'toolName', 'enabled'],
  pluginsDelete: ['pluginId'], pluginsDisableAll: [], pluginsLogs: ['pluginId'], pluginsSearchRegistry: [],
  pluginsOAuthStart: ['pluginId'], pluginsOAuthSignOut: ['pluginId'],
  pluginsSetWorkspaceScope: ['pluginId', 'workspaceScope'],
  pluginsImportProjectMcp: ['workspaceId'],
};
const optional = {
  login: ['serverUrl'],
  quota: ['refresh'],
  adminUsage: ['range','refreshQuota'],
  create: ['options'],
  send: ['attachments','localFiles','mode'],
  answerQuestion: ['answers','skipped'],
  setSessionOptions: ['agent','model','effort','autonomous'],
  memoriesList: ['workspaceId'],
  memoriesSave: ['workspaceId'],
  memoriesDelete: ['workspaceId'],
  memoriesClear: ['workspaceId'],
  updateCheck: ['manual'],
  updateInstall: ['relaunch'],
  updateSettings: ['autoCheck','autoDownload','installOnQuit'],
  browserUpdateSettings: ['builtin'],
  browserDockSync: ['open','covered','bounds'],
  browserDockNavigate: ['url','tabId'],
  workspaceInspect: ['path','query','depth','offset','length','staged'],
  notifyDesktop: ['sessionId','silent'],
  saveTextFile: ['ext'],
  pluginsSearchRegistry: ['query'],
  pluginsImportJson: ['name'],
  pluginsSetWorkspaceScope: ['workspaceIds'],
  pluginsImportProjectMcp: ['serverName', 'sourceFile'],
};
const AGENTS = new Set(['codex','antigravity','claude']);
const EFFORTS = new Set(['none','minimal','low','medium','high','xhigh','max','ultra','persistent']);
const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

function validateOptionsObj(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw Error('INVALID_FIELDS');
  for (const k of Object.keys(o)) if (k !== 'agent' && k !== 'model' && k !== 'effort' && k !== 'autonomous') throw Error('INVALID_FIELDS');
  if ('agent' in o && o.agent !== null && (typeof o.agent !== 'string' || !AGENTS.has(o.agent))) throw Error('INVALID_FIELDS');
  if ('model' in o && o.model !== null && (typeof o.model !== 'string' || !o.model.trim() || o.model.length > 100)) throw Error('INVALID_FIELDS');
  if ('effort' in o && o.effort !== null && (typeof o.effort !== 'string' || !EFFORTS.has(o.effort))) throw Error('INVALID_FIELDS');
  if ('autonomous' in o && typeof o.autonomous !== 'boolean') throw Error('INVALID_FIELDS');
}

function validate(method, p = {}) {
  if (!Object.hasOwn(routes, method) || !p || typeof p !== 'object' || Array.isArray(p)) throw Error('INVALID_FIELDS');
  const reqKeys = routes[method];
  const optKeys = optional[method] ?? [];
  const allowed = new Set([...reqKeys, ...optKeys]);
  if (Object.keys(p).some(k => !allowed.has(k)) || !reqKeys.every(k => Object.hasOwn(p, k))) throw Error('INVALID_FIELDS');
  for (const k of ['workspaceId','sessionId','turnId','requestId','operationId','id','questionId','queueId','attachmentId']) {
    if (k in p && (typeof p[k] !== 'string' || !UUID_RE.test(p[k]))) throw Error('INVALID_ID');
  }
  for (const [k, max] of [['title',80],['text',65536],['username',32],['current',200],['password',200],['note',2048],['name',200],['mime',120]]) {
    if (k in p && (typeof p[k] !== 'string' || !p[k].trim() || p[k].length > max)) throw Error('INVALID_TEXT');
  }
  if ('scope' in p) {
    if (p.scope !== 'workspace' && p.scope !== 'user') throw Error('INVALID_MEMORY_SCOPE');
    if (p.scope === 'workspace' && !('workspaceId' in p)) throw Error('INVALID_ID');
    if (p.scope === 'user' && 'workspaceId' in p) throw Error('INVALID_FIELDS');
  }
  if ('key' in p && (typeof p.key !== 'string' || !p.key.trim() || p.key.length > 80)) throw Error('INVALID_TEXT');
  if ('content' in p) {
    const maxLen = p.scope === 'user' ? 300 : 500;
    if (typeof p.content !== 'string' || !p.content.trim()) throw Error('INVALID_TEXT');
    if (p.content.trim().length > maxLen) throw Error('MEMORY_TOO_LARGE');
  }
  if ('expectedDigest' in p && (typeof p.expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(p.expectedDigest))) throw Error('INVALID_FIELDS');
  if ('dataBase64' in p && (typeof p.dataBase64 !== 'string' || !p.dataBase64.length || p.dataBase64.length > 14 * 1024 * 1024)) throw Error('BODY_LIMIT');
  if ('afterSeq' in p && (!Number.isSafeInteger(p.afterSeq) || p.afterSeq < 0)) throw Error('INVALID_CURSOR');
  if ('beforeSeq' in p && (!Number.isSafeInteger(p.beforeSeq) || p.beforeSeq < 1)) throw Error('INVALID_CURSOR');
  if ('userId' in p && (!Number.isSafeInteger(p.userId) || p.userId < 1)) throw Error('INVALID_ID');
  if ('disabled' in p && typeof p.disabled !== 'boolean') throw Error('INVALID_FIELDS');
  if ('isAdmin' in p && typeof p.isAdmin !== 'boolean') throw Error('INVALID_FIELDS');
  if ('refresh' in p && typeof p.refresh !== 'boolean') throw Error('INVALID_FIELDS');
  if ('refreshQuota' in p && typeof p.refreshQuota !== 'boolean') throw Error('INVALID_FIELDS');
  if ('skipped' in p && typeof p.skipped !== 'boolean') throw Error('INVALID_FIELDS');
  if ('answers' in p) {
    if (!p.answers || typeof p.answers !== 'object' || Array.isArray(p.answers)) throw Error('INVALID_FIELDS');
    const entries = Object.entries(p.answers);
    if (entries.length > 24) throw Error('INVALID_FIELDS');
    for (const [k, v] of entries) {
      if (!k || k.length > 1200) throw Error('INVALID_FIELDS');
      if (typeof v === 'string') {
        if (v.length > 4000) throw Error('INVALID_TEXT');
      } else if (Array.isArray(v)) {
        if (v.length > 16 || !v.every(item => typeof item === 'string' && item.length <= 4000)) throw Error('INVALID_FIELDS');
      } else {
        throw Error('INVALID_FIELDS');
      }
    }
  }
  if ('range' in p && !['24h','7d','30d','all'].includes(p.range)) throw Error('INVALID_FIELDS');
  for (const bk of ['manual','relaunch','autoCheck','autoDownload','installOnQuit']) {
    if (bk in p && typeof p[bk] !== 'boolean') throw Error('INVALID_FIELDS');
  }
  if ('version' in p && (typeof p.version !== 'string' || p.version.length > 40 || !SEMVER_RE.test(p.version.trim()))) throw Error('INVALID_FIELDS');
  if ('serverUrl' in p) {
    if (typeof p.serverUrl !== 'string' || !p.serverUrl.trim() || p.serverUrl.trim().length > 255 || /[\s\0-\x1f\x7f]/.test(p.serverUrl.trim())) {
      throw Error('INVALID_SERVER_URL');
    }
    const raw = p.serverUrl.trim();
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : 'https://' + raw;
    let parsed;
    try { parsed = new URL(withScheme); } catch { throw Error('INVALID_SERVER_URL'); }
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname !== '/' && parsed.pathname !== '')) {
      throw Error('INVALID_SERVER_URL');
    }
  }
  if (method === 'permission' && 'mode' in p && !['revoked','read','edit','execute'].includes(p.mode)) throw Error('INVALID_PERMISSION');
  if (method === 'send' && 'mode' in p && !['steer','queue'].includes(p.mode)) throw Error('INVALID_FIELDS');
  if ('builtin' in p) {
    const b = p.builtin;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw Error('INVALID_FIELDS');
    for (const k of Object.keys(b)) {
      if (k !== 'enabled' && k !== 'autoShow') throw Error('INVALID_FIELDS');
      if (typeof b[k] !== 'boolean') throw Error('INVALID_FIELDS');
    }
  }
  if ('pluginId' in p && (typeof p.pluginId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,23}$/.test(p.pluginId))) throw Error('INVALID_PLUGIN_ID');
  if ('presetId' in p && (typeof p.presetId !== 'string' || !p.presetId.trim() || p.presetId.length > 64)) throw Error('INVALID_FIELDS');
  if ('toolName' in p && (typeof p.toolName !== 'string' || !p.toolName.trim() || p.toolName.length > 128 || /[\0\r\n]/.test(p.toolName))) throw Error('INVALID_FIELDS');
  if ('enabled' in p && typeof p.enabled !== 'boolean') throw Error('INVALID_FIELDS');
  if ('json' in p && (typeof p.json !== 'string' || !p.json.trim() || p.json.length > 128 * 1024)) throw Error('INVALID_PLUGIN_JSON');
  if ('query' in p && (typeof p.query !== 'string' || p.query.length > 120)) throw Error('INVALID_TEXT');
  if ('plugin' in p) {
    const pl = p.plugin;
    if (!pl || typeof pl !== 'object' || Array.isArray(pl)) throw Error('INVALID_PLUGIN_CONFIG');
    if (Buffer.byteLength(JSON.stringify(pl), 'utf8') > 65536) throw Error('PLUGIN_CONFIG_TOO_LARGE');
  }
  if (method === 'pluginsSetWorkspaceScope') {
    if (!['all', 'only', 'except'].includes(p.workspaceScope)) throw Error('INVALID_FIELDS');
    if ('workspaceIds' in p && (!Array.isArray(p.workspaceIds) || p.workspaceIds.length > 64 || !p.workspaceIds.every(x => typeof x === 'string' && x.trim() && x.length <= 128))) {
      throw Error('INVALID_FIELDS');
    }
  }
  if (method === 'pluginsImportProjectMcp') {
    if ('serverName' in p && (typeof p.serverName !== 'string' || !p.serverName.trim() || p.serverName.length > 128)) throw Error('INVALID_FIELDS');
    if ('sourceFile' in p && !['.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json'].includes(p.sourceFile)) throw Error('INVALID_FIELDS');
  }
  if (method === 'browserDockSync') {
    if ('open' in p && typeof p.open !== 'boolean') throw Error('INVALID_FIELDS');
    if ('covered' in p && typeof p.covered !== 'boolean') throw Error('INVALID_FIELDS');
    if ('bounds' in p) {
      const b = p.bounds;
      if (!b || typeof b !== 'object' || Array.isArray(b)) throw Error('INVALID_FIELDS');
      const keys = Object.keys(b);
      if (keys.length !== 4 || !['x', 'y', 'width', 'height'].every(k => Object.hasOwn(b, k))) throw Error('INVALID_FIELDS');
      for (const k of ['x', 'y', 'width', 'height']) {
        if (typeof b[k] !== 'number' || !Number.isFinite(b[k]) || b[k] < 0 || b[k] > 20000) throw Error('INVALID_FIELDS');
      }
    }
  }
  if (method === 'browserDockNavigate') {
    if (!['goto', 'back', 'forward', 'reload', 'selectTab', 'closeTab', 'newTab'].includes(p.action)) throw Error('INVALID_FIELDS');
    if ('tabId' in p && (typeof p.tabId !== 'string' || !p.tabId.trim() || p.tabId.length > 128)) throw Error('INVALID_FIELDS');
    if (p.action === 'selectTab' && !p.tabId) throw Error('INVALID_FIELDS');
    if (p.action === 'goto' && typeof p.url !== 'string') throw Error('INVALID_URL');
    if ('url' in p) {
      if (typeof p.url !== 'string' || !p.url.trim() || p.url.length > 4096) throw Error('INVALID_URL');
      if (p.url !== 'about:blank') {
        let u;
        try { u = new URL(p.url); } catch { throw Error('INVALID_URL'); }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw Error('URL_SCHEME_DENIED');
      }
    }
  }
  if (method === 'windowControl') {
    if (!['minimize', 'maximize', 'unmaximize', 'toggleMaximize', 'close', 'getState'].includes(p.action)) {
      throw Error('INVALID_FIELDS');
    }
  }
  if (method === 'notifyDesktop') {
    if (typeof p.title !== 'string' || !p.title.trim() || p.title.length > 140) throw Error('INVALID_FIELDS');
    if (typeof p.body !== 'string' || p.body.length > 360) throw Error('INVALID_FIELDS');
    if ('silent' in p && typeof p.silent !== 'boolean') throw Error('INVALID_FIELDS');
  }
  if (method === 'openExternal') {
    if (typeof p.url !== 'string' || !p.url.trim() || p.url.length > 4096 || /[\0-\x1f\x7f]/.test(p.url)) throw Error('INVALID_URL');
    let u;
    try { u = new URL(p.url.trim()); } catch { throw Error('INVALID_URL'); }
    if (!['http:', 'https:', 'mailto:'].includes(u.protocol)) throw Error('URL_SCHEME_DENIED');
  }
  if (method === 'fetchWorkspaceImage') {
    if (typeof p.path !== 'string' || !p.path.trim() || p.path.length > 1024 || /[\0\r\n]/.test(p.path)) throw Error('INVALID_FIELDS');
  }
  if (method === 'workspaceInspect') {
    if (!['tree', 'read', 'searchFiles', 'gitStatus', 'gitDiff'].includes(p.action)) throw Error('INVALID_FIELDS');
    if ('path' in p && (typeof p.path !== 'string' || p.path.length > 512 || /[\0\r\n]/.test(p.path))) throw Error('INVALID_FIELDS');
    if ((p.action === 'read' || p.action === 'gitDiff') && (typeof p.path !== 'string' || !p.path.trim())) throw Error('INVALID_FIELDS');
    if (p.action === 'searchFiles' && (typeof p.query !== 'string' || !p.query.trim() || p.query.length > 120)) throw Error('INVALID_FIELDS');
    if ('depth' in p && (!Number.isInteger(p.depth) || p.depth < 1 || p.depth > 3)) throw Error('INVALID_FIELDS');
    if ('offset' in p && (!Number.isInteger(p.offset) || p.offset < 0 || p.offset > 1000000)) throw Error('INVALID_FIELDS');
    if ('length' in p && (!Number.isInteger(p.length) || p.length < 1 || p.length > 500)) throw Error('INVALID_FIELDS');
    if ('staged' in p && typeof p.staged !== 'boolean') throw Error('INVALID_FIELDS');
  }
  if (method === 'saveImageFile') {
    const allowedMimes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'image/bmp', 'image/x-icon', 'image/avif']);
    if (!allowedMimes.has(String(p.mime || '').toLowerCase().split(';')[0].trim())) throw Error('INVALID_FIELDS');
  }
  if (method === 'saveTextFile') {
    if (typeof p.data !== 'string' || p.data.includes('\0')) throw Error('INVALID_TEXT');
    if (Buffer.byteLength(p.data, 'utf8') > 4 * 1024 * 1024) throw Error('BODY_LIMIT');
    if ('ext' in p && !['md', 'txt', 'json', 'csv', 'log'].includes(String(p.ext || '').toLowerCase())) throw Error('INVALID_FIELDS');
  }
  if ('attachments' in p) {
    if (!Array.isArray(p.attachments) || p.attachments.length > 8 || !p.attachments.every(x => typeof x === 'string' && UUID_RE.test(x))) throw Error('INVALID_ID');
  }
  if ('localFiles' in p) {
    if (!Array.isArray(p.localFiles) || p.localFiles.length > 16) throw Error('INVALID_FIELDS');
    for (const item of p.localFiles) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error('INVALID_FIELDS');
      for (const k of Object.keys(item)) {
        if (!['name','path','size','mime','isDirectory'].includes(k)) throw Error('INVALID_FIELDS');
      }
      if (typeof item.path !== 'string' || !item.path.trim() || item.path.length > 2048 || /[\0\r\n]/.test(item.path)) throw Error('INVALID_FIELDS');
      if (typeof item.name !== 'string' || !item.name.trim() || item.name.length > 260 || /[\0\r\n]/.test(item.name)) throw Error('INVALID_FIELDS');
      if ('size' in item && (typeof item.size !== 'number' || !Number.isFinite(item.size) || item.size < 0)) throw Error('INVALID_FIELDS');
      if ('mime' in item && (typeof item.mime !== 'string' || item.mime.length > 120)) throw Error('INVALID_FIELDS');
      if ('isDirectory' in item && typeof item.isDirectory !== 'boolean') throw Error('INVALID_FIELDS');
    }
  }
  if ('options' in p && p.options !== undefined) validateOptionsObj(p.options);
  if (method === 'setSessionOptions') {
    const o = {};
    if ('agent' in p) o.agent = p.agent;
    if ('model' in p) o.model = p.model;
    if ('effort' in p) o.effort = p.effort;
    if ('autonomous' in p) o.autonomous = p.autonomous;
    validateOptionsObj(o);
  }
}
function internalValidate(method, p) {
  if (method === 'reconnect') {
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).length !== 0) throw Error('INVALID_FIELDS');
    return;
  }
  if (method === 'registerWorkspace') {
    if (!p || typeof p !== 'object' || Object.keys(p).length !== 1 || !Object.hasOwn(p,'path') ||
        typeof p.path !== 'string' || !p.path.trim() || p.path.length > 1024 || p.path.includes('\0')) throw Error('INVALID_FIELDS');
    return;
  }
  if (method === 'uploadAttachmentFile') {
    if (!p || typeof p !== 'object' || Object.keys(p).length !== 2 || !Object.hasOwn(p,'sessionId') || !Object.hasOwn(p,'path') ||
        typeof p.sessionId !== 'string' || !UUID_RE.test(p.sessionId) ||
        typeof p.path !== 'string' || !p.path.trim() || p.path.length > 1024 || p.path.includes('\0')) throw Error('INVALID_FIELDS');
    return;
  }
  return validate(method, p);
}
module.exports = { validate, internalValidate, workspaceLimit: 16 };
