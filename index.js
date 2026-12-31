/**
 * dsh-memory-framework — DSH host bridge for the local four-layer memory framework v2.0.2.
 *
 * 工作区级：每个 DSH 工作区各自有一份 <workspace>/memory-framework（L0 roles/card.md、L1 state/mind_graph.json、L2 data/diaries.jsonl）。
 * - 新建工作区：等 workspaceController 就绪后订阅 follow(signal)，收到新工作区的 upsert 帧（新 id 或主目录变化）时
 *   立即从插件自带 template/ 初始化一份（复制模板 -> 空的 data/diaries.jsonl -> memory.py init）。
 * - 已有工作区：启用插件时不批量写入；首次在该工作区发起对话或调用工具时按需初始化（懒初始化兜底）。
 * - agent/pre-step 每轮第 1 步：按会话所在工作区取 L0 roles/card.md + 该工作区 memory.py render(当前用户消息) 注入。
 * - 工具 memory_v202：recall / remember / diary / status，按 exec.agent.session 的工作区路由；每日配额按工作区独立。
 * - 所有失败只记 warn，不打断宿主轮次。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, statSync, readdirSync, copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

export const name = 'dsh-memory-framework';
export const inject = ['tools'];

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const TEMPLATE_DIR = join(PLUGIN_DIR, 'template');

const DEFAULTS = {
  enabled: true,
  python: 'python',
  folderName: 'memory-framework',
  stateDir: 'state',
  autoInit: true,
  injectEachTurn: true,
  includeCard: true,
  onlyWorkspace: true,
  top: 5,
  maxChars: 400,
  registerTools: true,
  maxWritesPerDay: 8,
  maxDiariesPerDay: 3,
};

function localDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}
function localDateTime(d = new Date()) {
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return localDate(d) + ' ' + hh + ':' + mm;
}
function normPath(p) {
  try { return resolve(String(p || '')).toLowerCase(); } catch { return ''; }
}
function sanitizeFolderName(value) {
  const raw = String(value || 'memory-framework').trim();
  if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('..') || /[<>:"|?*]/.test(raw)) return 'memory-framework';
  return raw;
}
function getService(ctx, serviceName) {
  try {
    if (typeof ctx.get === 'function') {
      const v = ctx.get(serviceName);
      if (v) return v;
    }
  } catch { /* ignore */ }
  try { return ctx[serviceName]; } catch { return undefined; }
}
function textFromContent(content) {
  if (typeof content === 'string') return content.trim();
  return (Array.isArray(content) ? content : [])
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}
function latestUserText(session) {
  let events = [];
  try {
    if (typeof session?.snapshotEvents === 'function') events = session.snapshotEvents();
    else if (Array.isArray(session?.events)) events = session.events;
  } catch { events = []; }
  if (!Array.isArray(events)) return '';
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e?.type === 'user/message' && e.data?.source?.kind === 'user') {
      const t = textFromContent(e.data.content);
      if (t) return t;
    }
  }
  return '';
}

// 当前步骤刚领取到的用户消息（pre-step 时还没写进 session 历史，首轮尤其只能从这里取）。
function claimedUserText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (m?.source?.kind === 'user') {
      const t = textFromContent(m.content);
      if (t) return t;
    }
  }
  return '';
}

// 会话 -> 所在 DSH 工作区主目录。优先按会话归属，其次按 cwd 匹配已注册工作区；都没有则返回 cwd（registered=false）。
async function resolveSessionRoot(ctx, session) {
  const cwd = session?.header && typeof session.header.cwd === 'string' ? session.header.cwd : '';
  if (!cwd) return { root: '', registered: false };
  const reg = getService(ctx, 'workspaceRegistry');
  if (reg) {
    try {
      const sid = session?.id || session?.header?.id;
      let ws;
      if (sid && typeof reg.resolveBySession === 'function') {
        try { ws = await reg.resolveBySession(sid); } catch { ws = undefined; }
      }
      if (!ws && typeof reg.resolveByPath === 'function') {
        try { ws = await reg.resolveByPath(cwd); } catch { ws = undefined; }
      }
      if (ws) {
        let dir = '';
        try {
          if (reg.environments && typeof reg.environments.mainDirectory === 'function') {
            dir = reg.environments.mainDirectory(ws.defaultEnvironmentId);
          }
        } catch { dir = ''; }
        if (typeof dir !== 'string' || !dir) dir = typeof ws.path === 'string' ? ws.path : cwd;
        return { root: dir, registered: true };
      }
      return { root: cwd, registered: false };
    } catch { /* fall through */ }
  }
  return { root: cwd, registered: false };
}

// 复制模板目录：只写入目标中不存在的文件，不覆盖任何已有文件。
function copyTemplateDir(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue;
    const s = join(src, entry.name);
    const d = join(dst, entry.name);
    if (entry.isDirectory()) copyTemplateDir(s, d);
    else if (entry.isFile() && !existsSync(d)) copyFileSync(s, d);
  }
}

let dshLlmModule = null;
async function loadDshLlm(ctx) {
  if (dshLlmModule) return dshLlmModule;
  dshLlmModule = (async () => {
    try {
      let anchor = import.meta.url;
      if (ctx?.baseUrl) {
        const base = String(ctx.baseUrl);
        anchor = pathToFileURL(join(base.startsWith('file:') ? fileURLToPath(base) : base, '_dsh_memory_v202.js')).href;
      }
      const resolved = createRequire(anchor).resolve('@deepseek-ai/dsh-llm');
      return await import(pathToFileURL(resolved).href);
    } catch { return null; }
  })();
  return dshLlmModule;
}
async function createPluginMessage(ctx, text) {
  const dshLlm = await loadDshLlm(ctx);
  const source = { kind: 'plugin:' + name, form: 'snapshot', sections: [{ name, text }] };
  if (dshLlm?.createUserMessage) {
    try {
      return dshLlm.createUserMessage({ content: [{ type: 'text', text }], source });
    } catch { /* fall through to the inline shape */ }
  }
  return Object.freeze({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source });
}

export function apply(ctx, rawConfig = {}) {
  const cfg = { ...DEFAULTS, ...(rawConfig || {}) };
  const folderName = sanitizeFolderName(cfg.folderName);
  const templateDir = cfg.templateDir ? resolve(String(cfg.templateDir)) : TEMPLATE_DIR;
  const stateDirSetting = String(cfg.stateDir || 'state');
  const writesCap = Math.max(0, Number.isFinite(Number(cfg.maxWritesPerDay)) ? Number(cfg.maxWritesPerDay) : DEFAULTS.maxWritesPerDay);
  const diariesCap = Math.max(0, Number.isFinite(Number(cfg.maxDiariesPerDay)) ? Number(cfg.maxDiariesPerDay) : DEFAULTS.maxDiariesPerDay);

  const logWarn = (message) => {
    try { ctx.logger?.warn?.(message); } catch { /* ignore */ }
  };
  const logInfo = (message) => {
    try { if (typeof ctx.logger?.info === 'function') ctx.logger.info(message); } catch { /* ignore */ }
  };

  const pathsFor = (root) => {
    const fwDir = join(root, folderName);
    const stateDir = resolve(fwDir, stateDirSetting);
    return {
      root,
      fwDir,
      stateDir,
      script: join(fwDir, 'scripts', 'memory.py'),
      cardFile: join(fwDir, 'roles', 'card.md'),
      diaryFile: join(fwDir, 'data', 'diaries.jsonl'),
      weeklyDir: join(fwDir, 'data', 'weekly'),
      graphFile: join(stateDir, 'mind_graph.json'),
      archiveDir: join(stateDir, 'archive'),
      usageFile: join(stateDir, '.plugin-usage.json'),
      injectLog: join(stateDir, 'inject-log.jsonl'),
    };
  };

  const runPy = (paths, args, timeout = 15000) => {
    const res = spawnSync(String(cfg.python), [paths.script, '--state-dir', paths.stateDir, ...args], {
      cwd: paths.fwDir,
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    if (res.error) {
      if (res.error.code === 'ENOENT') throw new Error('找不到 Python 解释器 "' + String(cfg.python) + '"，请在插件配置里把 python 设成可用的解释器路径');
      throw new Error(res.error.message || String(res.error));
    }
    if (res.status !== 0) throw new Error('memory.py exit ' + res.status + ': ' + (res.stderr || res.stdout || '').trim().slice(0, 400));
    return (res.stdout || '').trim();
  };

  const ensureRuntimeScaffolding = (paths) => {
    mkdirSync(paths.stateDir, { recursive: true });
    mkdirSync(paths.archiveDir, { recursive: true });
    mkdirSync(dirname(paths.diaryFile), { recursive: true });
    mkdirSync(paths.weeklyDir, { recursive: true });
    if (!existsSync(paths.diaryFile)) writeFileSync(paths.diaryFile, '', 'utf8');
  };

  // 确保工作区有一套可用的 memory-framework；返回该工作区的 paths（失败/未启用初始化时返回 null）。
  const ensureWorkspace = (root) => {
    if (typeof root !== 'string' || !root.trim()) return null;
    let rootAbs;
    try { rootAbs = resolve(root); } catch { return null; }
    try { if (!statSync(rootAbs).isDirectory()) return null; } catch { return null; }
    const paths = pathsFor(rootAbs);
    if (existsSync(paths.script) && existsSync(paths.graphFile)) {
      try { ensureRuntimeScaffolding(paths); } catch { /* 已完整的框架不因补齐目录失败而停用 */ }
      return paths;
    }
    if (!existsSync(paths.script)) {
      if (!cfg.autoInit) return null;
      const tplScript = join(templateDir, 'scripts', 'memory.py');
      if (!existsSync(tplScript)) {
        logWarn('[dsh-memory-framework] 找不到内置模板 ' + templateDir + '，无法初始化工作区记忆框架');
        return null;
      }
      if (existsSync(paths.fwDir)) {
        // 目录已存在但不是完整模板（缺 scripts/memory.py）：不覆盖用户文件，保持原样。
        logWarn('[dsh-memory-framework] 目录已存在但缺少 scripts/memory.py，保持原样不覆盖：' + paths.fwDir);
        return null;
      }
      try {
        copyTemplateDir(templateDir, paths.fwDir);
        logInfo('[dsh-memory-framework] 已初始化工作区记忆框架：' + paths.fwDir);
      } catch (error) {
        logWarn('[dsh-memory-framework] 复制模板失败（' + paths.fwDir + '）：' + (error?.message || error));
        return null;
      }
    }
    try {
      ensureRuntimeScaffolding(paths);
      if (!existsSync(paths.graphFile)) {
        runPy(paths, ['init']);
        logInfo('[dsh-memory-framework] 已创建识海：' + paths.graphFile);
      }
      if (!existsSync(paths.cardFile)) logWarn('[dsh-memory-framework] 缺少角色卡：' + paths.cardFile + '（可用 roles/build-card.mjs 生成）');
      return paths;
    } catch (error) {
      logWarn('[dsh-memory-framework] 初始化失败（' + paths.fwDir + '）：' + (error?.message || error));
      return null;
    }
  };

  const readUsage = (paths) => {
    try {
      const u = JSON.parse(readFileSync(paths.usageFile, 'utf8'));
      if (u && u.date === localDate()) return { date: u.date, remember: Number(u.remember) || 0 };
    } catch { /* first run */ }
    return { date: localDate(), remember: 0 };
  };
  const writeUsage = (paths, u) => {
    try { mkdirSync(paths.stateDir, { recursive: true }); writeFileSync(paths.usageFile, JSON.stringify(u, null, 2), 'utf8'); }
    catch (error) { logWarn('[dsh-memory-framework] 写入用量文件失败：' + (error?.message || error)); }
  };
  const logInject = (paths, query, block) => {
    try {
      mkdirSync(paths.stateDir, { recursive: true });
      const hits = block ? Math.max(0, block.split('\n').filter((l) => l.startsWith('- ')).length) : 0;
      appendFileSync(paths.injectLog, JSON.stringify({ at: new Date().toISOString(), query: String(query).slice(0, 120), hits }) + '\n', 'utf8');
    } catch { /* ignore */ }
  };
  const countDiariesToday = (paths) => {
    try {
      const today = localDate();
      let n = 0;
      for (const line of readFileSync(paths.diaryFile, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        try { if (String(JSON.parse(line)['时间'] || '').startsWith(today)) n += 1; } catch { /* skip bad line */ }
      }
      return n;
    } catch { return 0; }
  };

  // --- 新建工作区自动初始化：订阅 Host 的工作区变更流（baseline 只登记不写入；之后的新 upsert 才初始化） ---
  const startWorkspaceWatch = (watchCtx = ctx) => {
    if (!cfg.enabled || !cfg.autoInit) return;
    const ctrl = getService(watchCtx, 'workspaceController');
    if (!ctrl || typeof ctrl.follow !== 'function') {
      logInfo('[dsh-memory-framework] 工作区变更流不可用；新工作区将在首次对话或调用工具时初始化');
      return;
    }
    const ac = new AbortController();
    let stopped = false;
    const known = new Map(); // workspaceId -> path
    const onUpsert = (ws) => {
      try {
        if (!ws || typeof ws.workspaceId !== 'string' || typeof ws.path !== 'string' || !ws.path) return;
        const id = ws.workspaceId;
        const prev = known.get(id);
        known.set(id, ws.path);
        if (prev === undefined || normPath(prev) !== normPath(ws.path)) {
          if (existsSync(ws.path) && statSync(ws.path).isDirectory()) ensureWorkspace(ws.path);
        }
      } catch (error) {
        logWarn('[dsh-memory-framework] 新工作区初始化失败：' + (error?.message || error));
      }
    };
    const consume = async () => {
      try {
        for await (const frame of ctrl.follow(ac.signal)) {
          if (stopped) break;
          try {
            if (!frame || typeof frame.type !== 'string') continue;
            if (frame.type === 'baseline') {
              for (const item of frame.value?.items || []) {
                if (typeof item?.path === 'string') known.set(item.workspaceId, item.path);
              }
            } else if (frame.type === 'replace') {
              known.clear();
              for (const item of frame.value?.items || []) {
                if (typeof item?.path === 'string') known.set(item.workspaceId, item.path);
              }
            } else if (frame.type === 'upsert') {
              onUpsert(frame.workspace);
            } else if (frame.type === 'remove') {
              known.delete(frame.workspaceId);
            }
          } catch (error) {
            logWarn('[dsh-memory-framework] 处理工作区事件失败：' + (error?.message || error));
          }
        }
      } catch (error) {
        if (!stopped && !ac.signal.aborted) logWarn('[dsh-memory-framework] 工作区监听结束：' + (error?.message || error));
      }
    };
    const start = () => {
      consume();
      return () => { stopped = true; ac.abort(); };
    };
    try {
      if (typeof watchCtx.effect === 'function') watchCtx.effect(start);
      else start();
      logInfo('[dsh-memory-framework] 正在监听工作区变更，新工作区将自动初始化记忆框架');
    } catch (error) {
      logWarn('[dsh-memory-framework] 启动工作区监听失败：' + (error?.message || error));
      try { start(); } catch { /* ignore */ }
    }
  };

  // workspaceController 可能比本插件晚就绪：不要只试一次，等它就绪后再开始监听。
  const attachWorkspaceWatch = () => {
    if (!cfg.enabled || !cfg.autoInit) return;
    if (getService(ctx, 'workspaceController')) {
      startWorkspaceWatch(ctx);
      return;
    }
    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['workspaceController'], (watchCtx) => {
          startWorkspaceWatch(watchCtx);
        });
        return;
      } catch (error) {
        logWarn('[dsh-memory-v202] 注册工作区监听失败：' + (error?.message || error));
      }
    }
    startWorkspaceWatch(ctx);
  };

  // --- 每轮注入：按会话所在工作区的 L0 card + L1 render(当前用户消息) ---
  ctx.on(
    'agent/pre-step',
    async ({ agent, messages, step, signal }, next) => {
      const decision = await next();
      try {
        if (!cfg.enabled || !cfg.injectEachTurn) return decision;
        if (decision?.kind === 'reject' || signal?.aborted) return decision;
        if (step !== 1) return decision;
        const session = agent?.session;
        const resolved = await resolveSessionRoot(ctx, session);
        if (!resolved.root) return decision;
        const reg = getService(ctx, 'workspaceRegistry');
        if (cfg.onlyWorkspace && reg && !resolved.registered) return decision;
        const paths = ensureWorkspace(resolved.root);
        if (!paths) return decision;
        const query = claimedUserText(messages) || latestUserText(session);
        if (!query) return decision;
        const parts = [];
        if (cfg.includeCard) {
          try {
            const card = readFileSync(paths.cardFile, 'utf8').trim();
            if (card) parts.push('【角色卡 · L0（' + folderName + '/roles/card.md）】\n' + card);
          } catch { /* no card yet */ }
        }
        const out = runPy(paths, ['render', '--top', String(cfg.top), '--max-chars', String(cfg.maxChars), '--', query]);
        const block = out.startsWith('【') ? out : '';
        logInject(paths, query, block);
        if (block) parts.push(block);
        if (!parts.length) return decision;
        const message = await createPluginMessage(ctx, parts.join('\n\n'));
        return { ...decision, messages: [...(decision.messages || []), message] };
      } catch (error) {
        logWarn('[dsh-memory-framework] injection skipped: ' + (error?.message || error));
        return decision;
      }
    },
    { prepend: true },
  );

  // --- Tools ---
  if (cfg.registerTools) {
    const tool = {
      name: 'memory_v202',
      description:
        '本地四层记忆框架 v2.0.2（每个 DSH 工作区各自一份，自动按当前会话所在工作区读写）。action=recall 按 query 召回旧事；'
        + 'action=remember 主动记一条事实（source=self，level=normal|important，core 只能由人确认；中文事实不超过200字；每工作区每天最多8条）；'
        + 'action=diary 追加一条今日日记（content≤300字，mood/decision/basis/hesitation 可选，每工作区每天最多3条）；action=status 看当前工作区识海统计。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['recall', 'remember', 'diary', 'status'], description: '操作类型' },
          query: { type: 'string', description: 'recall 时填：要查的关键词或问句' },
          text: { type: 'string', description: 'remember 时填：一条事实（≤200字）' },
          level: { type: 'string', enum: ['normal', 'important'], description: 'remember 时填：等级，默认 normal' },
          tags: { type: 'string', description: 'remember 时填：逗号分隔的标签，最多8个' },
          content: { type: 'string', description: 'diary 时填：今天的细节与心情（≤300字）' },
          mood: { type: 'string', description: 'diary 时填：心情' },
          decision: { type: 'string', description: 'diary 时填：今天做的决定（可选）' },
          basis: { type: 'string', description: 'diary 时填：决定的依据，多条用 | 分隔（可选）' },
          hesitation: { type: 'string', description: 'diary 时填：犹豫的点（可选）' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { message: { type: 'string' } }, required: ['message'] },
        render: (_args, value) => [{ type: 'text', text: value.message }],
      },
      async execute(args, exec) {
        const a = args && typeof args.action === 'string' ? args.action : 'status';
        try {
          const session = exec?.agent?.session;
          const resolved = await resolveSessionRoot(ctx, session);
          if (!resolved.root) return { message: '失败：无法确定当前会话所在的工作区。' };
          const reg = getService(ctx, 'workspaceRegistry');
          if (cfg.onlyWorkspace && reg && !resolved.registered) return { message: '失败：当前会话不在已注册的 DSH 工作区内（' + resolved.root + '）。' };
          const paths = ensureWorkspace(resolved.root);
          if (!paths) return { message: '失败：工作区 ' + resolved.root + ' 尚未初始化记忆框架（autoInit 可能已关闭，或初始化失败；请看宿主日志）。' };
          const footer = '\n（当前工作区：' + paths.root + '）';

          if (a === 'recall') {
            const q = typeof args.query === 'string' ? args.query.trim() : '';
            if (!q) return { message: '失败：recall 需要 query。' };
            const raw = runPy(paths, ['recall', '--top', String(cfg.top), '--', q]);
            let items = [];
            try { items = JSON.parse(raw); } catch { items = []; }
            if (!Array.isArray(items) || items.length === 0) return { message: '没有命中。' + footer };
            const lines = items.map((it, i) => {
              const tags = Array.isArray(it.tags) && it.tags.length ? '（标签：' + it.tags.join('、') + '）' : '';
              return (i + 1) + '. [' + it.id + '] ' + it.text + tags + '〔' + it.level + '/' + it.source + ' 分' + it.score + ' ' + it.via + '〕';
            });
            return { message: '命中 ' + items.length + ' 条：\n' + lines.join('\n') + footer };
          }
          if (a === 'remember') {
            const text = typeof args.text === 'string' ? args.text.trim() : '';
            if (!text) return { message: '失败：remember 需要 text。' + footer };
            if (text.length > 200) return { message: '失败：事实 ' + text.length + ' 字，超过200字上限，请拆成多条或精简。' + footer };
            const level = args.level === 'important' ? 'important' : 'normal';
            const usage = readUsage(paths);
            if (usage.remember >= writesCap) return { message: '今日主动写入已达上限（' + usage.remember + '/' + writesCap + ' 条），明天再记；重要事实可以请人手动写入。' + footer };
            const tags = String(args.tags || '').split(/[,，]/).map((t) => t.trim()).filter(Boolean).slice(0, 8);
            const out = runPy(paths, ['remember', '--level', level, '--tags', tags.join(','), '--source', 'self', '--', text]);
            usage.remember += 1;
            writeUsage(paths, usage);
            return { message: out + '\n今日主动写入 ' + usage.remember + '/' + writesCap + ' 条。' + footer };
          }
          if (a === 'diary') {
            const content = typeof args.content === 'string' ? args.content.trim() : '';
            if (!content) return { message: '失败：diary 需要 content。' + footer };
            if (content.length > 300) return { message: '失败：日记 ' + content.length + ' 字，超过300字上限，请精简。' + footer };
            const used = countDiariesToday(paths);
            if (used >= diariesCap) return { message: '今日日记已达上限（' + used + '/' + diariesCap + ' 条）。' + footer };
            const entry = { '时间': localDateTime(), '心情': String(args.mood || '平静').trim() || '平静', '内容': content };
            if (typeof args.decision === 'string' && args.decision.trim()) {
              entry['决定'] = args.decision.trim();
              const b = String(args.basis || '').split(/[|｜]/).map((x) => x.trim()).filter(Boolean);
              if (b.length) entry['依据'] = b;
              if (typeof args.hesitation === 'string' && args.hesitation.trim()) entry['犹豫'] = args.hesitation.trim();
            }
            mkdirSync(dirname(paths.diaryFile), { recursive: true });
            appendFileSync(paths.diaryFile, JSON.stringify(entry) + '\n', 'utf8');
            return { message: '已写入日记（今日 ' + (used + 1) + '/' + diariesCap + ' 条）：' + entry['时间'] + '｜' + entry['心情'] + '｜' + entry['内容'].slice(0, 60) + footer };
          }
          if (a === 'status') {
            const out = runPy(paths, ['stats']);
            const u = readUsage(paths);
            return { message: out + '\n今日主动写入 ' + u.remember + '/' + writesCap + ' 条；今日日记 ' + countDiariesToday(paths) + '/' + diariesCap + ' 条。' + footer };
          }
          return { message: '未知 action：' + a + footer };
        } catch (error) {
          return { message: 'memory_v202 失败：' + (error?.message || error) };
        }
      },
    };
    ctx.tools.register(tool);
  }

  attachWorkspaceWatch();
}
