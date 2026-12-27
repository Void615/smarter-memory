import * as fs from 'node:fs';
import * as path from 'node:path';
import { DreamConfig, FieldDef, MemoryConfig, MemoryConfigLimits, PageDef } from './types';
import { atomicWriteFileSync, readJsonSafe } from './util';

export const DEFAULT_TITLE_MAX = 60;
export const DEFAULT_FIELD_MAX = 400;
export const DEFAULT_DREAM_ENABLED = true;
export const DEFAULT_DREAM_MIN_CHANGES = 5;
export const DEFAULT_DREAM_COOLDOWN_MS = 1_800_000;
export const DEFAULT_DREAM_MAX_LINES = 120;
export const DEFAULT_DREAM_MAX_CHARS = 6000;
export const DEFAULT_DREAM_MAX_WIKI_PAGES = 6;
export const DEFAULT_DREAM_WIKI_MAX_LINES = 160;
export const DEFAULT_DREAM_WIKI_MAX_CHARS = 8000;

export const PROJECT_DIR_NAME = '.smemory';
export const PROJECT_CONFIG_NAME = 'config.json';

/** 初始 memory 结构预设：9 页，每页有自己的业务字段。项目级 config.json 可增删改。 */
export const DEFAULT_PAGES: PageDef[] = [
  {
    id: 'nav',
    title: '导航',
    description:
      '代码库的结构、入口与运行方式：模块在哪里、是什么、怎么跑。做代码摸排、找入口、找构建或验证命令时先查这一页。',
    fields: [
      { name: 'area', description: '模块或范围' },
      { name: 'what', description: '是什么' },
      { name: 'entry', description: '入口（文件:行 / 符号）' },
      { name: 'howto', description: '怎么构建或验证' },
    ],
    include: '模块职责边界、核心入口位置、关键业务主链路、常用构建与验证路径',
    exclude: '大段源码摘抄、完整目录树、仓库 README 已有的泛泛介绍',
    signals: ['## Files\\n- ', '## Commands\\n- '],
  },
  {
    id: 'convention',
    title: '约定',
    description:
      '项目里明说或隐性的规矩、边界和红线：必须怎么做、不能怎么做。写代码、改目录、提交前查这一页。',
    fields: [
      { name: 'rule', description: '规则本身' },
      { name: 'scope', description: '适用范围' },
      { name: 'why', description: '为什么（可空）' },
    ],
    include: '协作中确认的架构约束、数据与接口边界、业务特例、不可触碰的红线',
    exclude: '指令文件已写明的个人通用风格、一次性临时口头要求',
    signals: ['必须|禁止|不要|不得|约定|规范|红线|约束|convention|constraint|\\bmust\\b|\\bnever\\b|\\balways\\b'],
  },
  {
    id: 'pitfall',
    title: '避坑',
    description:
      '踩过的坑和教训：现象、根因、解法。遇到报错、失败或要碰历史暗坑时先查这一页。',
    fields: [
      { name: 'symptom', description: '现象或报错' },
      { name: 'cause', description: '根因' },
      { name: 'fix', description: '解法或绕法' },
      { name: 'where', description: '涉及文件' },
    ],
    include: '已定位并解决的典型故障根因、被验证走不通的方案（负向知识）、环境与依赖暗坑',
    exclude: '未经验证的猜测、低级拼写笔误、尚未收尾的排障流水账',
    signals: ['=> ?FAILED|error|exception|traceback|assertionerror|failed|失败|报错|踩坑|走不通|根因|root cause'],
  },
  {
    id: 'recent',
    title: '动态',
    description:
      '近期发生的事：落地了什么改动、定了什么、做到哪、下一步。跨会话续做或问「上次 / 为什么这么定」时先查这一页。',
    fields: [
      { name: 'event', description: '发生了什么或定了什么' },
      { name: 'why', description: '取舍依据（可空）' },
      { name: 'status', description: '做到哪' },
      { name: 'next', description: '下一步' },
    ],
    include: '近期落地的核心改动背景、阶段性技术决策及取舍依据、待续工作上下文',
    exclude: '过期日常琐碎记录、已被推翻且无警示价值的旧状态',
    signals: ['决定|决策|取舍|重构|迁移|切换|改为|待续|TODO|decided|decision|next step'],
  },
  {
    id: 'experience',
    title: '经验',
    description:
      '做完事沉淀下来的可复用做法：什么场景下怎么做、为什么有效、边界在哪。下次遇到类似任务时查这一页。',
    fields: [
      { name: 'scene', description: '什么场景或信号出现时该想起它' },
      { name: 'practice', description: '做法：可复用的步骤或套路' },
      { name: 'why', description: '为什么有效、依据是什么' },
      { name: 'boundary', description: '适用边界或反例（可空）' },
    ],
    include: '从实践结果里得到的可复用做法、判断与排查套路',
    exclude: '外部给定的硬规矩（进约定）、单次失败的具体复现（进避坑）',
    signals: ['经验|做法|套路|复盘|下次|以后|有效|奏效|learned|lesson|practice|pattern|playbook'],
  },
  {
    id: 'preference',
    title: '偏好',
    description:
      '关于人的信息：用户、合作者或团队的习惯、偏好、雷区，做事时怎么体现。涉及沟通方式、交付风格时查这一页。',
    fields: [
      { name: 'who', description: '对象（用户 / 某人 / 团队）' },
      { name: 'pref', description: '偏好或事实' },
      { name: 'apply', description: '怎么做算照做' },
    ],
    include: '用户、合作者、团队的稳定偏好、做事习惯与雷区',
    exclude: '一次性指令、与做事无关的闲聊',
    signals: ['偏好|喜欢|习惯|风格|口味|称呼|叫我|prefer|preference|style'],
  },
  {
    id: 'environment',
    title: '环境',
    description:
      '本机和工具链的事实：路径、CLI 用法、凭证位置、网络限制、依赖版本。跑命令、找配置、连外部服务时查这一页。',
    fields: [
      { name: 'item', description: '工具、路径或凭证' },
      { name: 'fact', description: '事实或正确用法' },
      { name: 'limit', description: '限制或坑（可空）' },
    ],
    include: '本机环境、工具链的正确用法、凭证位置、网络与权限限制、依赖版本',
    exclude: '密钥明文、通用软件常识',
    signals: ['环境|路径|CLI|lark-cli|凭证|token|代理|proxy|端口|安装|版本|npm|node|python|brew|PATH|HOME'],
  },
  {
    id: 'pointer',
    title: '指针',
    description:
      '去哪儿看：文档、链接、看板、报表、ID 的入口。想知道某类信息该去哪里查时看这一页。',
    fields: [
      { name: 'name', description: '名称' },
      { name: 'loc', description: 'URL / 路径 / ID' },
      { name: 'when', description: '什么时候该去' },
    ],
    include: '文档、看板、报表、系统入口的链接与 ID，以及什么场景该去查它',
    exclude: '把文档全文抄进来（只记去哪儿看）',
    signals: ['https?://|\\.feishu\\.|docx|wiki|看板|文档|链接|space_id|入口'],
  },
  {
    id: 'term',
    title: '术语',
    description:
      '项目或领域里的术语、缩写、内部系统名和含义。遇到不懂的词或别名时查这一页。',
    fields: [
      { name: 'term', description: '术语' },
      { name: 'meaning', description: '含义' },
      { name: 'alias', description: '别称或易混（可空）' },
    ],
    include: '项目 / 领域内的术语、缩写、内部系统名与别名',
    exclude: '通用词典释义',
    signals: ['术语|简称|缩写|别名|指的是|含义|aka|meaning'],
  },
];

export function defaultMemoryConfig(): MemoryConfig {
  return {
    version: 1,
    limits: { title_max: DEFAULT_TITLE_MAX, field_max: DEFAULT_FIELD_MAX },
    pages: DEFAULT_PAGES.map((p) => ({ ...p, fields: p.fields.map((f) => ({ ...f })) })),
  };
}

/** 项目级配置路径：<projectRoot>/.smemory/config.json */
export function memoryConfigPath(projectRoot: string): string {
  return path.join(projectRoot, PROJECT_DIR_NAME, PROJECT_CONFIG_NAME);
}

export function normalizePage(raw: any): PageDef | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(id)) return null;
  const fields: FieldDef[] = [];
  if (Array.isArray(raw.fields)) {
    for (const f of raw.fields) {
      const name = typeof f === 'string' ? f : typeof f?.name === 'string' ? f.name : '';
      if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name)) continue;
      if (fields.some((x) => x.name === name)) continue;
      fields.push({ name, description: typeof f?.description === 'string' ? f.description : undefined });
    }
  }
  if (!fields.length) return null;
  const page: PageDef = {
    id,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : id,
    description: typeof raw.description === 'string' ? raw.description : '',
    fields,
  };
  if (typeof raw.include === 'string') page.include = raw.include;
  if (typeof raw.exclude === 'string') page.exclude = raw.exclude;
  if (Array.isArray(raw.signals)) {
    page.signals = raw.signals.filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0);
  }
  if (typeof raw.prompt === 'string' && raw.prompt.trim()) page.prompt = raw.prompt;
  return page;
}

/** Validate & normalize a config object; invalid pages are dropped. Returns null if no usable page remains. */
export function normalizeMemoryConfig(raw: any): MemoryConfig | null {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.pages)) return null;
  const pages: PageDef[] = [];
  for (const p of raw.pages) {
    const page = normalizePage(p);
    if (!page) continue;
    if (pages.some((x) => x.id === page.id)) continue;
    pages.push(page);
  }
  if (!pages.length) return null;
  const limits: MemoryConfigLimits = {};
  if (raw.limits && typeof raw.limits === 'object') {
    if (Number.isFinite(Number(raw.limits.title_max))) limits.title_max = Math.max(8, Math.min(200, Number(raw.limits.title_max)));
    if (Number.isFinite(Number(raw.limits.field_max))) limits.field_max = Math.max(20, Math.min(4000, Number(raw.limits.field_max)));
  }
  const out: MemoryConfig = { version: 1, limits, pages };
  if (raw.dream && typeof raw.dream === 'object') {
    const dream: DreamConfig = {};
    if (typeof raw.dream.enabled === 'boolean') {
      dream.enabled = raw.dream.enabled;
    }
    if (raw.dream.min_changes !== undefined && Number.isFinite(Number(raw.dream.min_changes))) {
      dream.min_changes = Math.max(1, Math.min(100, Math.floor(Number(raw.dream.min_changes))));
    }
    if (raw.dream.cooldown_ms !== undefined && Number.isFinite(Number(raw.dream.cooldown_ms))) {
      dream.cooldown_ms = Math.max(0, Math.min(86_400_000, Math.floor(Number(raw.dream.cooldown_ms))));
    }
    if (raw.dream.max_lines !== undefined && Number.isFinite(Number(raw.dream.max_lines))) {
      dream.max_lines = Math.max(30, Math.min(300, Math.floor(Number(raw.dream.max_lines))));
    }
    if (raw.dream.max_chars !== undefined && Number.isFinite(Number(raw.dream.max_chars))) {
      dream.max_chars = Math.max(1000, Math.min(20000, Math.floor(Number(raw.dream.max_chars))));
    }
    if (raw.dream.max_wiki_pages !== undefined && Number.isFinite(Number(raw.dream.max_wiki_pages))) {
      dream.max_wiki_pages = Math.max(0, Math.min(20, Math.floor(Number(raw.dream.max_wiki_pages))));
    }
    if (raw.dream.wiki_max_lines !== undefined && Number.isFinite(Number(raw.dream.wiki_max_lines))) {
      dream.wiki_max_lines = Math.max(30, Math.min(400, Math.floor(Number(raw.dream.wiki_max_lines))));
    }
    if (raw.dream.wiki_max_chars !== undefined && Number.isFinite(Number(raw.dream.wiki_max_chars))) {
      dream.wiki_max_chars = Math.max(1000, Math.min(30000, Math.floor(Number(raw.dream.wiki_max_chars))));
    }
    if (Object.keys(dream).length > 0) {
      out.dream = dream;
    }
  }
  if (raw.prompts && typeof raw.prompts === 'object') {
    out.prompts = {};
    if (typeof raw.prompts.extract === 'string' && raw.prompts.extract.trim()) out.prompts.extract = raw.prompts.extract;
    if (typeof raw.prompts.reconcile === 'string' && raw.prompts.reconcile.trim()) out.prompts.reconcile = raw.prompts.reconcile;
  }
  return out;
}

export function configLimits(cfg: MemoryConfig | null | undefined): { title_max: number; field_max: number } {
  return {
    title_max: cfg?.limits?.title_max ?? DEFAULT_TITLE_MAX,
    field_max: cfg?.limits?.field_max ?? DEFAULT_FIELD_MAX,
  };
}

export interface ResolvedDreamLimits {
  enabled: boolean;
  min_changes: number;
  cooldown_ms: number;
  max_lines: number;
  max_chars: number;
  max_wiki_pages: number;
  wiki_max_lines: number;
  wiki_max_chars: number;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function dreamLimits(cfg: MemoryConfig | null | undefined): ResolvedDreamLimits {
  const d = cfg?.dream;
  return {
    enabled: typeof d?.enabled === 'boolean' ? d.enabled : DEFAULT_DREAM_ENABLED,
    min_changes: clampInt(d?.min_changes, DEFAULT_DREAM_MIN_CHANGES, 1, 100),
    cooldown_ms: clampInt(d?.cooldown_ms, DEFAULT_DREAM_COOLDOWN_MS, 0, 86_400_000),
    max_lines: clampInt(d?.max_lines, DEFAULT_DREAM_MAX_LINES, 30, 300),
    max_chars: clampInt(d?.max_chars, DEFAULT_DREAM_MAX_CHARS, 1000, 20000),
    max_wiki_pages: clampInt(d?.max_wiki_pages, DEFAULT_DREAM_MAX_WIKI_PAGES, 0, 20),
    wiki_max_lines: clampInt(d?.wiki_max_lines, DEFAULT_DREAM_WIKI_MAX_LINES, 30, 400),
    wiki_max_chars: clampInt(d?.wiki_max_chars, DEFAULT_DREAM_WIKI_MAX_CHARS, 1000, 30000),
  };
}

/** Load project config; missing or invalid file falls back to the built-in 9-page preset. */
export function loadMemoryConfig(projectRoot: string): { config: MemoryConfig; source: 'project' | 'default' | 'invalid_fallback'; error?: string } {
  const file = memoryConfigPath(projectRoot);
  if (!fs.existsSync(file)) return { config: defaultMemoryConfig(), source: 'default' };
  const raw = readJsonSafe<any>(file, null);
  const normalized = normalizeMemoryConfig(raw);
  if (!normalized) {
    return { config: defaultMemoryConfig(), source: 'invalid_fallback', error: `invalid config: ${file}` };
  }
  return { config: normalized, source: 'project' };
}

/** Write the default preset into `.smemory/config.json` if the file does not exist. Returns true when written. */
export function ensureProjectConfig(projectRoot: string): boolean {
  const file = memoryConfigPath(projectRoot);
  if (fs.existsSync(file)) return false;
  atomicWriteFileSync(file, JSON.stringify(defaultMemoryConfig(), null, 2) + '\n');
  return true;
}

export function findPage(cfg: MemoryConfig, pageId: string): PageDef | undefined {
  return cfg.pages.find((p) => p.id === pageId);
}

export function pageFieldNames(page: PageDef): string[] {
  return page.fields.map((f) => f.name);
}

/** Keep only declared field names, trim strings, clip to field_max and drop empties. */
export function cleanPageFields(page: PageDef, raw: unknown, limits: { field_max: number }): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  const allowed = new Set(pageFieldNames(page));
  for (const f of page.fields) {
    const v = (raw as Record<string, unknown>)[f.name];
    if (typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed) continue;
    out[f.name] = trimmed.slice(0, limits.field_max);
  }
  void allowed;
  return out;
}
