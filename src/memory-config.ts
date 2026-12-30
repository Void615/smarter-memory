import * as fs from 'node:fs';
import * as path from 'node:path';
import { isAlias, isMap, parseDocument, stringify } from 'yaml';
import {
  DreamConfig,
  DreamSection,
  FieldDef,
  GenerationIssue,
  MemoryConfig,
  MemoryConfigLimits,
  PageDef,
} from './types';
import { atomicWriteFileSync } from './util';

export const DEFAULT_TITLE_MAX = 60;
export const DEFAULT_FIELD_MAX = 400;
export const DEFAULT_DREAM_ENABLED = true;
export const DEFAULT_DREAM_MIN_CHANGES = 5;
export const DEFAULT_DREAM_MAX_LINES = 120;
export const DEFAULT_DREAM_MAX_CHARS = 6000;
export const DEFAULT_DREAM_MAX_WIKI_PAGES = 6;
export const DEFAULT_DREAM_WIKI_MAX_LINES = 160;
export const DEFAULT_DREAM_WIKI_MAX_CHARS = 8000;

export const PROJECT_DIR_NAME = '.smemory';
export const PROJECT_CONFIG_NAME = 'config.yaml';
export const LEGACY_PROJECT_CONFIG_NAME = 'config.json';

export const DEFAULT_DREAM_SECTIONS: DreamSection[] = [
  {
    heading: '项目脉络',
    guidance: '一句话到几句话概括项目定位、核心模块、入口与关键构建/测试命令。',
  },
  {
    heading: '核心红线与约定',
    guidance: '置顶 `PINNED.md` 与 `protection=2`（人工锁定）、`protection=1`（Agent 纠偏）的关键规则，引用 `[itm_xxxxxxxx]`。',
  },
  {
    heading: '高频避坑与环境',
    guidance: '反复出现或代价高的坑点根因、解法与工具链/平台限制，引用 `[itm_xxxxxxxx]`。',
  },
  {
    heading: '近期主线',
    guidance: '最新关键决策、做到哪、待续事项，引用 `[itm_xxxxxxxx]`。',
  },
  {
    heading: 'L2 专题文档',
    guidance: '若有活跃的 `.smemory/wiki/<slug>.md`，列出向下指针（`- .smemory/wiki/<slug>.md — 简短主题`）。',
    kind: 'wiki_index',
  },
  {
    heading: 'L1 页目录速查',
    guidance: '简短指出各页有几条 active 条目，提示 Agent 细节请通过 `memory_pages` + `memory_search` 按页下钻。',
  },
];

/** L2 wiki_ops guidance; entries support the prompt placeholder syntax (e.g. `{{max_wiki_pages}}`). */
export const DEFAULT_DREAM_L2_GUIDANCE: string[] = [
  '仅当某个真实模块/领域具备稠密的跨条目知识（通常 >= 2 条相关 L1 条目或复杂的架构/避坑脉络）时，才通过 `wiki_ops` 创建或更新 `.smemory/wiki/<slug>.md`；条目稀疏或 `max_wiki_pages=0` 时返回 `wiki_ops: []`。',
  '**严禁 1:1 镜像 L1 页面**：禁止使用以下 L1 页面 ID 作为 slug：{{disallowed_slugs}}。请使用真实领域名 slug（仅小写字母、数字和连字符 `[a-z0-9-]`，如 `windows-support`、`ipc-daemon`、`auth-flow`）。',
  '活跃专题总数不超过 {{max_wiki_pages}} 个；每个专题正文总行数 ≤ {{wiki_max_lines}} 行、总字符数 ≤ {{wiki_max_chars}} 字。',
  '过时或不再值得单独维护的旧专题可使用 `action: "archive"` 归档。',
  '**多轮增量保真**：更新已有专题时保留其中仍然成立的深度细节，不因改写而丢失已有高价值排查步骤或边界说明。',
  '所有活跃的 `.smemory/wiki/<slug>.md` 都应在 `memory_md` 中作为向下指针被提及。',
];

/** 初始 memory 结构预设：9 页，每页有自己的业务字段。项目级 config.yaml 可增删改。 */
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
    signals: ['环境|路径|CLI|凭证|token|代理|proxy|端口|安装|版本|npm|node|python|brew|PATH|HOME'],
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

function defaultDreamConfig(): DreamConfig {
  return {
    enabled: DEFAULT_DREAM_ENABLED,
    min_changes: DEFAULT_DREAM_MIN_CHANGES,
    max_lines: DEFAULT_DREAM_MAX_LINES,
    max_chars: DEFAULT_DREAM_MAX_CHARS,
    max_wiki_pages: DEFAULT_DREAM_MAX_WIKI_PAGES,
    wiki_max_lines: DEFAULT_DREAM_WIKI_MAX_LINES,
    wiki_max_chars: DEFAULT_DREAM_WIKI_MAX_CHARS,
    l3: { sections: DEFAULT_DREAM_SECTIONS.map((s) => ({ ...s })) },
    l2: { guidance: [...DEFAULT_DREAM_L2_GUIDANCE] },
  };
}

export function defaultMemoryConfig(): MemoryConfig {
  return {
    version: 1,
    limits: { title_max: DEFAULT_TITLE_MAX, field_max: DEFAULT_FIELD_MAX },
    dream: defaultDreamConfig(),
    pages: DEFAULT_PAGES.map((p) => ({ ...p, fields: p.fields.map((f) => ({ ...f })) })),
  };
}

/** Convert a resolved config back to the canonical YAML input shape (pages/fields as maps). */
export function memoryConfigToYamlInput(cfg: MemoryConfig): Record<string, unknown> {
  const pages: Record<string, unknown> = {};
  for (const p of cfg.pages) {
    const fields: Record<string, string> = {};
    for (const f of p.fields) fields[f.name] = f.description ?? '';
    const entry: Record<string, unknown> = { title: p.title, description: p.description, fields };
    if (p.include !== undefined) entry.include = p.include;
    if (p.exclude !== undefined) entry.exclude = p.exclude;
    if (p.signals !== undefined) entry.signals = p.signals;
    pages[p.id] = entry;
  }
  return { version: 1, limits: cfg.limits, dream: cfg.dream, pages };
}

/** 项目级配置路径：<projectRoot>/.smemory/config.yaml */
export function memoryConfigPath(projectRoot: string): string {
  return path.join(projectRoot, PROJECT_DIR_NAME, PROJECT_CONFIG_NAME);
}

export function legacyMemoryConfigPath(projectRoot: string): string {
  return path.join(projectRoot, PROJECT_DIR_NAME, LEGACY_PROJECT_CONFIG_NAME);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function addIssue(issues: GenerationIssue[], level: GenerationIssue['level'], pathName: string, message: string): void {
  issues.push({ level, path: pathName, message });
}

function warnUnknownKeys(issues: GenerationIssue[], obj: Record<string, unknown>, allowed: string[], prefix: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      addIssue(issues, 'warning', prefix ? `${prefix}.${key}` : key, `unknown config key "${key}" ignored`);
    }
  }
}

function readClampedInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  issues: GenerationIssue[],
  pathName: string,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    addIssue(issues, 'error', pathName, `expected a number, got ${typeof raw}`);
    return fallback;
  }
  const int = Math.floor(raw);
  const clamped = Math.max(min, Math.min(max, int));
  if (clamped !== int) {
    addIssue(issues, 'warning', pathName, `value ${raw} out of range [${min}, ${max}], clamped to ${clamped}`);
  }
  return clamped;
}

function readOptionalString(
  raw: unknown,
  fallback: string,
  issues: GenerationIssue[],
  pathName: string,
): string {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'string') {
    addIssue(issues, 'error', pathName, `expected a string, got ${typeof raw}`);
    return fallback;
  }
  return raw;
}

function resolveSections(
  raw: unknown,
  issues: GenerationIssue[],
  pathName: string,
): DreamSection[] {
  if (raw === undefined) return DEFAULT_DREAM_SECTIONS.map((s) => ({ ...s }));
  if (!Array.isArray(raw) || raw.length === 0) {
    addIssue(issues, 'error', pathName, 'expected a non-empty list of sections');
    return DEFAULT_DREAM_SECTIONS.map((s) => ({ ...s }));
  }
  const sections: DreamSection[] = [];
  const seenHeadings = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const itemPath = `${pathName}[${i}]`;
    if (!isPlainObject(item)) {
      addIssue(issues, 'error', itemPath, 'section must be a mapping with heading/guidance');
      continue;
    }
    warnUnknownKeys(issues, item, ['heading', 'guidance', 'kind'], itemPath);
    const headingRaw = item.heading;
    if (typeof headingRaw !== 'string' || !headingRaw.trim()) {
      addIssue(issues, 'error', `${itemPath}.heading`, 'heading must be a non-empty string');
      continue;
    }
    const heading = headingRaw.trim();
    if (/^#+\s*/.test(heading)) {
      addIssue(issues, 'error', `${itemPath}.heading`, 'heading must not include the leading "## " prefix');
      continue;
    }
    if (/[\r\n]/.test(heading)) {
      addIssue(issues, 'error', `${itemPath}.heading`, 'heading must be a single line');
      continue;
    }
    if (seenHeadings.has(heading)) {
      addIssue(issues, 'error', `${itemPath}.heading`, `duplicate section heading "${heading}"`);
      continue;
    }
    seenHeadings.add(heading);
    const guidance = readOptionalString(item.guidance, '', issues, `${itemPath}.guidance`);
    let kind: DreamSection['kind'];
    if (item.kind !== undefined) {
      if (item.kind !== 'wiki_index') {
        addIssue(issues, 'error', `${itemPath}.kind`, `unknown section kind "${String(item.kind)}" (expected "wiki_index")`);
      } else {
        kind = 'wiki_index';
      }
    }
    const section: DreamSection = { heading, guidance };
    if (kind) section.kind = kind;
    sections.push(section);
  }
  const wikiSections = sections.filter((s) => s.kind === 'wiki_index');
  if (sections.length > 0 && wikiSections.length !== 1) {
    addIssue(
      issues,
      'error',
      pathName,
      `exactly one section must have kind: wiki_index (found ${wikiSections.length})`,
    );
  }
  return sections.length > 0 ? sections : DEFAULT_DREAM_SECTIONS.map((s) => ({ ...s }));
}

function resolveL2Guidance(raw: unknown, issues: GenerationIssue[], pathName: string): string[] {
  if (raw === undefined) return [...DEFAULT_DREAM_L2_GUIDANCE];
  if (!Array.isArray(raw)) {
    addIssue(issues, 'error', pathName, 'expected a list of guidance strings');
    return [...DEFAULT_DREAM_L2_GUIDANCE];
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== 'string' || !item.trim()) {
      addIssue(issues, 'error', `${pathName}[${i}]`, 'guidance entry must be a non-empty string');
      continue;
    }
    out.push(item.trim());
  }
  return out;
}

function resolvePage(
  id: string,
  raw: unknown,
  issues: GenerationIssue[],
): PageDef | null {
  const pagePath = `pages.${id}`;
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(id)) {
    addIssue(issues, 'error', pagePath, 'page id must match ^[a-zA-Z][a-zA-Z0-9_-]*$');
    return null;
  }
  if (!isPlainObject(raw)) {
    addIssue(issues, 'error', pagePath, 'page definition must be a mapping');
    return null;
  }
  warnUnknownKeys(issues, raw, ['title', 'description', 'fields', 'include', 'exclude', 'signals'], pagePath);
  const title = readOptionalString(raw.title, id, issues, `${pagePath}.title`).trim() || id;
  const description = readOptionalString(raw.description, '', issues, `${pagePath}.description`);
  const fields: FieldDef[] = [];
  if (!isPlainObject(raw.fields) || Object.keys(raw.fields).length === 0) {
    addIssue(issues, 'error', `${pagePath}.fields`, 'fields must be a non-empty mapping of field name -> description');
    return null;
  }
  for (const [name, desc] of Object.entries(raw.fields)) {
    const fieldPath = `${pagePath}.fields.${name}`;
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name)) {
      addIssue(issues, 'error', fieldPath, 'field name must match ^[a-zA-Z][a-zA-Z0-9_]*$');
      continue;
    }
    if (desc !== null && desc !== undefined && typeof desc !== 'string') {
      addIssue(issues, 'error', fieldPath, `expected a string description, got ${typeof desc}`);
      continue;
    }
    const field: FieldDef = { name };
    if (typeof desc === 'string' && desc.length > 0) field.description = desc;
    fields.push(field);
  }
  if (fields.length === 0) {
    addIssue(issues, 'error', `${pagePath}.fields`, 'page has no valid fields');
    return null;
  }
  const page: PageDef = { id, title, description, fields };
  if (raw.include !== undefined) page.include = readOptionalString(raw.include, '', issues, `${pagePath}.include`);
  if (raw.exclude !== undefined) page.exclude = readOptionalString(raw.exclude, '', issues, `${pagePath}.exclude`);
  if (raw.signals !== undefined) {
    if (!Array.isArray(raw.signals)) {
      addIssue(issues, 'error', `${pagePath}.signals`, 'signals must be a list of regex strings');
    } else {
      const signals: string[] = [];
      for (let i = 0; i < raw.signals.length; i++) {
        const src = raw.signals[i];
        if (typeof src !== 'string' || !src.trim()) {
          addIssue(issues, 'error', `${pagePath}.signals[${i}]`, 'signal must be a non-empty regex string');
          continue;
        }
        try {
          new RegExp(src, 'i');
          signals.push(src);
        } catch (e: any) {
          addIssue(issues, 'warning', `${pagePath}.signals[${i}]`, `invalid regex ignored: ${String(e?.message ?? e)}`);
        }
      }
      page.signals = signals;
    }
  }
  return page;
}

export interface ResolveMemoryConfigResult {
  /** Null when any error-level issue was found. */
  config: MemoryConfig | null;
  issues: GenerationIssue[];
}

/** Validate a raw YAML/JS config object into a fully resolved MemoryConfig. */
export function resolveMemoryConfig(raw: unknown): ResolveMemoryConfigResult {
  const issues: GenerationIssue[] = [];
  if (!isPlainObject(raw)) {
    addIssue(issues, 'error', '', 'config root must be a mapping');
    return { config: null, issues };
  }
  warnUnknownKeys(issues, raw, ['version', 'limits', 'pages', 'dream'], '');
  if (raw.version !== undefined && raw.version !== 1) {
    addIssue(issues, 'error', 'version', `unsupported version ${String(raw.version)} (expected 1)`);
  }

  const limits: MemoryConfigLimits = { title_max: DEFAULT_TITLE_MAX, field_max: DEFAULT_FIELD_MAX };
  if (raw.limits !== undefined) {
    if (!isPlainObject(raw.limits)) {
      addIssue(issues, 'error', 'limits', 'limits must be a mapping');
    } else {
      warnUnknownKeys(issues, raw.limits, ['title_max', 'field_max'], 'limits');
      limits.title_max = readClampedInt(raw.limits.title_max, DEFAULT_TITLE_MAX, 8, 200, issues, 'limits.title_max');
      limits.field_max = readClampedInt(raw.limits.field_max, DEFAULT_FIELD_MAX, 20, 4000, issues, 'limits.field_max');
    }
  }

  const dream: DreamConfig = defaultDreamConfig();
  if (raw.dream !== undefined) {
    if (!isPlainObject(raw.dream)) {
      addIssue(issues, 'error', 'dream', 'dream must be a mapping');
    } else {
      warnUnknownKeys(
        issues,
        raw.dream,
        ['enabled', 'min_changes', 'max_lines', 'max_chars', 'max_wiki_pages', 'wiki_max_lines', 'wiki_max_chars', 'l3', 'l2'],
        'dream',
      );
      if (raw.dream.enabled !== undefined) {
        if (typeof raw.dream.enabled !== 'boolean') {
          addIssue(issues, 'error', 'dream.enabled', 'enabled must be a boolean');
        } else {
          dream.enabled = raw.dream.enabled;
        }
      }
      dream.min_changes = readClampedInt(raw.dream.min_changes, DEFAULT_DREAM_MIN_CHANGES, 1, 100, issues, 'dream.min_changes');
      dream.max_lines = readClampedInt(raw.dream.max_lines, DEFAULT_DREAM_MAX_LINES, 30, 300, issues, 'dream.max_lines');
      dream.max_chars = readClampedInt(raw.dream.max_chars, DEFAULT_DREAM_MAX_CHARS, 1000, 20000, issues, 'dream.max_chars');
      dream.max_wiki_pages = readClampedInt(
        raw.dream.max_wiki_pages,
        DEFAULT_DREAM_MAX_WIKI_PAGES,
        0,
        20,
        issues,
        'dream.max_wiki_pages',
      );
      dream.wiki_max_lines = readClampedInt(
        raw.dream.wiki_max_lines,
        DEFAULT_DREAM_WIKI_MAX_LINES,
        30,
        400,
        issues,
        'dream.wiki_max_lines',
      );
      dream.wiki_max_chars = readClampedInt(
        raw.dream.wiki_max_chars,
        DEFAULT_DREAM_WIKI_MAX_CHARS,
        1000,
        30000,
        issues,
        'dream.wiki_max_chars',
      );
      if (raw.dream.l3 !== undefined) {
        if (!isPlainObject(raw.dream.l3)) {
          addIssue(issues, 'error', 'dream.l3', 'dream.l3 must be a mapping');
        } else {
          warnUnknownKeys(issues, raw.dream.l3, ['sections'], 'dream.l3');
          dream.l3.sections = resolveSections(raw.dream.l3.sections, issues, 'dream.l3.sections');
        }
      }
      if (raw.dream.l2 !== undefined) {
        if (!isPlainObject(raw.dream.l2)) {
          addIssue(issues, 'error', 'dream.l2', 'dream.l2 must be a mapping');
        } else {
          warnUnknownKeys(issues, raw.dream.l2, ['guidance'], 'dream.l2');
          dream.l2.guidance = resolveL2Guidance(raw.dream.l2.guidance, issues, 'dream.l2.guidance');
        }
      }
    }
  }

  const pages: PageDef[] = [];
  if (!isPlainObject(raw.pages)) {
    addIssue(
      issues,
      'error',
      'pages',
      Array.isArray(raw.pages)
        ? 'pages must be a map keyed by page id (list form is not supported in YAML config)'
        : 'pages must be a non-empty map keyed by page id',
    );
  } else {
    const entries = Object.entries(raw.pages);
    if (entries.length === 0) addIssue(issues, 'error', 'pages', 'pages must not be empty');
    for (const [id, rawPage] of entries) {
      const page = resolvePage(id, rawPage, issues);
      if (page) pages.push(page);
    }
  }

  const hasError = issues.some((i) => i.level === 'error');
  if (hasError) return { config: null, issues };
  return { config: { version: 1, limits, dream, pages }, issues };
}

export function configLimits(cfg: MemoryConfig | null | undefined): MemoryConfigLimits {
  return cfg?.limits ?? { title_max: DEFAULT_TITLE_MAX, field_max: DEFAULT_FIELD_MAX };
}

export interface ResolvedDreamLimits {
  enabled: boolean;
  min_changes: number;
  max_lines: number;
  max_chars: number;
  max_wiki_pages: number;
  wiki_max_lines: number;
  wiki_max_chars: number;
}

export function dreamLimits(cfg: MemoryConfig | null | undefined): ResolvedDreamLimits {
  const d = cfg?.dream ?? defaultDreamConfig();
  return {
    enabled: d.enabled,
    min_changes: d.min_changes,
    max_lines: d.max_lines,
    max_chars: d.max_chars,
    max_wiki_pages: d.max_wiki_pages,
    wiki_max_lines: d.wiki_max_lines,
    wiki_max_chars: d.wiki_max_chars,
  };
}

/** Heading of the L3 section that lists active L2 wiki pages. */
export function dreamWikiIndexHeading(cfg: MemoryConfig): string {
  const section = cfg.dream.l3.sections.find((s) => s.kind === 'wiki_index');
  return section?.heading ?? 'L2 专题文档';
}

export function formatIssues(issues: GenerationIssue[]): string {
  return issues
    .map((i) => `${i.level}${i.path ? ` ${i.path}` : ''}: ${i.message}`)
    .join('; ');
}

export type MemoryConfigLoadResult =
  | {
      ok: true;
      config: MemoryConfig;
      source: 'project' | 'default';
      explicitDreamEnabled?: boolean;
      issues: GenerationIssue[];
    }
  | {
      ok: false;
      source: 'invalid';
      issues: GenerationIssue[];
      error: string;
    };

/** Load and resolve `.smemory/config.yaml`; missing file uses the built-in 9-page preset. */
export function loadMemoryConfig(projectRoot: string): MemoryConfigLoadResult {
  const file = memoryConfigPath(projectRoot);
  const legacy = legacyMemoryConfigPath(projectRoot);
  const issues: GenerationIssue[] = [];

  if (fs.existsSync(file)) {
    if (fs.existsSync(legacy)) {
      addIssue(
        issues,
        'warning',
        '.smemory/config.json',
        'legacy config.json is ignored; config.yaml takes precedence and json can be removed',
      );
    }
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
    } catch (e: any) {
      const message = `failed to read ${file}: ${String(e?.message ?? e)}`;
      addIssue(issues, 'error', 'config.yaml', message);
      return { ok: false, source: 'invalid', issues, error: message };
    }
    const doc = parseDocument(text, { prettyErrors: true });
    if (doc.errors.length > 0) {
      for (const err of doc.errors) {
        addIssue(issues, 'error', 'config.yaml', err.message.split('\n')[0]);
      }
      return { ok: false, source: 'invalid', issues, error: `invalid YAML in ${file}: ${doc.errors[0].message.split('\n')[0]}` };
    }
    let raw: unknown;
    try {
      raw = doc.toJS();
    } catch (e: any) {
      const message = `failed to parse ${file}: ${String(e?.message ?? e)}`;
      addIssue(issues, 'error', 'config.yaml', message);
      return { ok: false, source: 'invalid', issues, error: message };
    }
    const resolved = resolveMemoryConfig(raw);
    issues.push(...resolved.issues);
    if (!resolved.config) {
      const errorText = formatIssues(resolved.issues.filter((i) => i.level === 'error'));
      return { ok: false, source: 'invalid', issues, error: `invalid config ${file}: ${errorText}` };
    }
    const explicitDreamEnabled = isPlainObject(raw) && isPlainObject(raw.dream) ? raw.dream.enabled : undefined;
    return {
      ok: true,
      config: resolved.config,
      source: 'project',
      issues,
      ...(typeof explicitDreamEnabled === 'boolean' ? { explicitDreamEnabled } : {}),
    };
  }

  if (fs.existsSync(legacy)) {
    const message =
      `legacy ${legacy} is no longer supported; migrate it to ${file} (YAML map schema, see docs/contracts.md §2)`;
    addIssue(issues, 'error', '.smemory/config.json', message);
    return { ok: false, source: 'invalid', issues, error: message };
  }

  return { ok: true, config: defaultMemoryConfig(), source: 'default', issues };
}

/** Write the default preset into `.smemory/config.yaml` if it does not exist. Returns true when written. */
export function ensureProjectConfig(projectRoot: string, dreaming?: boolean): boolean {
  const file = memoryConfigPath(projectRoot);
  if (fs.existsSync(file)) return false;
  const legacy = legacyMemoryConfigPath(projectRoot);
  if (fs.existsSync(legacy)) {
    throw new Error(
      `legacy ${legacy} found; refusing to create ${file}. Migrate it to YAML first (see docs/contracts.md §2).`,
    );
  }
  const config = defaultMemoryConfig();
  if (dreaming !== undefined) config.dream.enabled = dreaming;
  atomicWriteFileSync(file, stringify(memoryConfigToYamlInput(config), { lineWidth: 0 }));
  return true;
}

/** Ensure a project config exists and apply an explicit onboarding choice if needed. */
export function applyProjectDreaming(projectRoot: string, enabled?: boolean): boolean {
  if (ensureProjectConfig(projectRoot, enabled)) return true;
  if (enabled === undefined) return false;
  const file = memoryConfigPath(projectRoot);
  const doc = parseDocument(fs.readFileSync(file, 'utf8'));
  if (doc.errors.length > 0) throw doc.errors[0];
  const dream = doc.get('dream', true);
  if (isAlias(dream)) {
    const mapping = dream.resolve(doc);
    if (!isMap(mapping)) throw new Error('dream must be a mapping');
    if (mapping.get('enabled') === enabled) return false;
    const copy = mapping.clone();
    delete copy.anchor;
    doc.set('dream', copy);
  }
  if (doc.getIn(['dream', 'enabled']) === enabled) return false;
  doc.setIn(['dream', 'enabled'], enabled);
  atomicWriteFileSync(file, doc.toString({ lineWidth: 0 }));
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
  for (const f of page.fields) {
    const v = (raw as Record<string, unknown>)[f.name];
    if (typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed) continue;
    out[f.name] = trimmed.slice(0, limits.field_max);
  }
  return out;
}
