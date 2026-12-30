import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import type { HarnessId } from './adapters/types';
import { parseSourceKey } from './activation';
import type { AppConfig } from './config';
import { HOST_LABELS } from './doctor';
import { isGitProject } from './git-ignore';
import {
  applySetup,
  buildSetupOptions,
  checkSetup,
  inspectSetup,
  planSetup,
  SetupError,
  trialSetup,
} from './setup';
import type {
  SetupApplyResult,
  SetupCheck,
  SetupInspect,
  SetupOptions,
  SetupPlan,
  SetupPlanTarget,
  SetupProjectChange,
  SetupTrialResult,
  UsageReferenceSample,
} from './protocol';
import { formatTokenPair } from './usage';
import type { ColdStartRule, HarnessModules, Provider, SetupDraft } from './types';
import {
  createTerminalStyle,
  middleTruncate,
  padDisplay,
  renderColumns,
  shortenPath,
  type TerminalStyle,
} from './terminal-style';

/**
 * Interactive terminal onboarding and daily overview built strictly on the shared setup workflow.
 * Contracts:
 *  - 1. Every choice, default, impact and result shown here comes from T11 (`buildSetupOptions`,
 *       `inspectSetup`, `checkSetup`, `planSetup`, `trialSetup`, `applySetup`); no second option model.
 *  - 2. Bare `smarter-memory` runs the seven-stage line guide only for a first-time project. Once
 *       configured it prints one screen and asks nothing; `smarter-memory setup` re-enters the guide
 *       and existing source activation keeps cold start from repeating.
 *  - 3. Without a TTY the bare command never reads stdin and never writes: it prints status when
 *       configured, or a guide explanation when not.
 *  - 4. Nothing is written and no model is called before explicit confirmation (including trial consent).
 */

export interface SetupIO {
  cfg: AppConfig;
  /** Text output; defaults to stdout. */
  write?: (text: string) => void;
  /** Error output; defaults to `write`. */
  writeErr?: (text: string) => void;
  /** Scripted lines (tests) or an async line source; omit to read a TTY line by line. */
  lines?: string[] | AsyncIterable<string>;
  /** Force interactive (true) or status/guide only (false). */
  interactive?: boolean;
  /** TTY detection override from the CLI. */
  isTTY?: boolean;
  /** `bare` = first-run guide then status; `setup` = explicit reconfigure entry. */
  entry?: 'bare' | 'setup';
  /** Emit machine-readable status/guide and never prompt. */
  json?: boolean;
  /** Force ANSI color on/off (tests); defaults to real-TTY detection. */
  color?: boolean;
  /** Recorded prompts (tests / parity checks). */
  questions?: string[];
  /** Capture hooks for tests and Skill parity checks. */
  onPlan?: (plan: SetupPlan) => void;
  onTrial?: (result: SetupTrialResult) => void;
  onApply?: (result: SetupApplyResult) => void;
}

export class TerminalCancel extends Error {
  constructor(message = '已取消，未写入任何文件，也未调用模型。') {
    super(message);
    this.name = 'TerminalCancel';
  }
}

interface PromptDriver {
  ask(prompt: string): Promise<string | null>;
  close(): void;
}

function arrayIterator(lines: string[]): AsyncIterator<string> {
  let index = 0;
  return {
    next: async () =>
      index < lines.length ? { value: lines[index++], done: false } : { value: undefined, done: true },
  };
}

function createScriptedDriver(io: SetupIO, write: (text: string) => void): PromptDriver {
  const source = io.lines as string[] | AsyncIterable<string>;
  const iter = Array.isArray(source) ? arrayIterator(source) : source[Symbol.asyncIterator]();
  return {
    async ask(prompt: string): Promise<string | null> {
      io.questions?.push(prompt);
      write(prompt);
      const res = await iter.next();
      if (res.done) return null;
      return String(res.value ?? '').replace(/\r$/, '');
    },
    close() {},
  };
}

function createTtyDriver(io: SetupIO): PromptDriver {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let closed = false;
  const pending = new Set<() => void>();
  rl.on('close', () => {
    closed = true;
    for (const fn of pending) fn();
    pending.clear();
  });
  rl.on('SIGINT', () => {
    rl.close();
  });
  return {
    async ask(prompt: string): Promise<string | null> {
      io.questions?.push(prompt);
      if (closed) return null;
      return await new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (value: string | null) => {
          if (settled) return;
          settled = true;
          pending.delete(onClose);
          resolve(value);
        };
        const onClose = () => finish(null);
        pending.add(onClose);
        rl.question(prompt).then(
          (answer) => finish(answer.replace(/\r$/, '')),
          () => finish(null),
        );
      });
    },
    close() {
      if (!closed) rl.close();
    },
  };
}

function cloneDraft(draft: SetupDraft): SetupDraft {
  return JSON.parse(JSON.stringify(draft)) as SetupDraft;
}

function resolveInteractive(io: SetupIO): boolean {
  if (io.interactive !== undefined) return io.interactive;
  if (io.isTTY !== undefined) return io.isTTY;
  if (io.lines !== undefined) return true;
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function isNewProject(inspect: SetupInspect): boolean {
  return inspect.setup_state === 'new' && !inspect.existing_install;
}

type Tone = 'ok' | 'warn' | 'fail' | 'off';

type ManualStepLike = { harness: HarnessId; action: string; instruction: string };

function fmtDateTime(ms: number): string {
  if (!ms) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtAgo(ms: number, now = Date.now()): string {
  if (!ms) return '—';
  const diff = Math.max(0, now - ms);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return fmtDateTime(ms).slice(0, 10);
}

function hostLabel(options: SetupOptions, harness: HarnessId): string {
  return options.hosts.find((h) => h.id === harness)?.label ?? HOST_LABELS[harness];
}

function sourceLabel(sourceKey: string): string {
  const parsed = parseSourceKey(sourceKey);
  return parsed ? HOST_LABELS[parsed.harness] : sourceKey;
}

function countBy(values: string[]): Array<[string, number]> {
  const map = new Map<string, number>();
  for (const v of values) map.set(v, (map.get(v) ?? 0) + 1);
  return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const SKIP_REASON_LABELS: Record<string, string> = {
  current_session: '当前触发会话',
  out_of_window: '超出发现窗口',
  limit_exceeded: '超出冷启数量上限',
  unchanged: '已处理且未变化',
  before_enable: '启用前旧会话（不补录）',
  source_disabled: '来源已关闭',
  missing: '会话文件缺失',
  missing_transcript: '会话文件缺失',
  empty: '空会话',
  low_signal: '低信号',
  no_signal: '无有效信号',
  duplicate: '重复会话',
  history_skipped: '已跳过历史',
  not_enabled: '来源未启用',
};

function describeSkipReason(reason: string): string {
  return SKIP_REASON_LABELS[reason] ?? reason;
}

function moduleSummary(options: SetupOptions, modules: HarnessModules | undefined): string {
  return options.modules
    .map((m) => `${m.label}=${modules?.[m.id] ? '开' : '关'}`)
    .join('，');
}

function describeColdStart(options: SetupOptions, rule: ColdStartRule): string {
  const opt = options.cold_start.modes.find((m) => m.mode === rule.mode);
  if (rule.mode === 'recent') return `${opt?.label ?? '最近 N 个'}（每个项目最近 ${rule.limit} 个）`;
  if (rule.mode === 'window') {
    return `${opt?.label ?? '近 7 天全部'}（窗口 ${rule.windowDays ?? options.cold_start.default_window_days} 天）`;
  }
  return opt?.label ?? '跳过历史';
}

function actionLabel(action: string): string {
  const map: Record<string, string> = {
    create: '新增',
    update: '修改',
    delete: '删除',
    unchanged: '不变',
    skip: '跳过',
    none: '已忽略',
  };
  return map[action] ?? action;
}

function verificationStateLabel(state: SetupApplyResult['verification']['state']): string {
  const map: Record<SetupApplyResult['verification']['state'], string> = {
    ready: '已就绪',
    pending_trust: '待宿主信任/重载',
    no_history: '已配置，等待有效会话',
    no_content: '本次无有效内容',
    partial_failure: '部分失败',
    failed: '失败',
  };
  return map[state] ?? state;
}

function providerSourceLabel(source: string): string {
  const map: Record<string, string> = {
    draft: '本次选择',
    settings: '用户设置',
    missing: '未配置',
    invalid: '配置无效',
  };
  return map[source] ?? source;
}

function providerFailureReason(check: {
  kind?: string;
  local: { ok: boolean; detail: string };
  error?: string;
  keyEnv?: string;
  keyConfigured?: boolean;
}): string {
  if (check.keyEnv && check.keyConfigured === false) return `未配置环境变量 ${check.keyEnv}`;
  return check.error ?? check.local.detail;
}

function providerCheckLine(
  style: TerminalStyle,
  check: {
    kind?: string;
    local: { ok: boolean; detail: string };
    error?: string;
    keyEnv?: string;
    keyConfigured?: boolean;
  },
): string {
  if (check.local.ok) {
    let detail = '仅检查了本机配置，尚未发起请求';
    if (check.kind === 'codex' || check.kind === 'claude' || check.kind === 'antigravity') {
      const model = /model=([^\s)]+)/.exec(check.local.detail)?.[1];
      const label =
        check.kind === 'codex' ? 'Codex' : check.kind === 'claude' ? 'Claude Code' : 'Antigravity';
      detail = `${label} 本机配置可用${model ? ` · 模型 ${model}` : ''}（尚未调用模型）`;
    }
    return `${style.green('✓')} 本机检查：通过 — ${detail}`;
  }
  return `${style.red('✕')} 本机检查：未通过 — ${providerFailureReason(check)}`;
}

function manualStepText(step: ManualStepLike): string {
  if (step.action === 'trust-hooks') {
    return '在 /hooks 中信任 smarter-memory 钩子（运行 codex，再输入 /hooks）';
  }
  if (step.action === 'reload') {
    if (step.harness === 'claude') {
      return '重开新会话，或运行 /reload-plugins 加载插件和 MCP 工具';
    }
    if (step.harness === 'antigravity') {
      return '重开 Antigravity 会话加载插件和 MCP 工具';
    }
  }
  return step.instruction;
}

function manualStepLine(step: ManualStepLike, style: TerminalStyle): string {
  return `${style.dim(`[${HOST_LABELS[step.harness]}]`)} ${manualStepText(step)}`;
}

function glyph(style: TerminalStyle, tone: Tone): string {
  if (tone === 'ok') return style.green('✓');
  if (tone === 'warn') return style.yellow('!');
  if (tone === 'fail') return style.red('✕');
  return style.dim('–');
}

function displayPath(p: string, cfg: AppConfig, maxWidth = 200): string {
  return middleTruncate(shortenPath(p, { home: cfg.home }), maxWidth);
}

function summarizeFiles(paths: string[], cfg: AppConfig): string {
  if (paths.length === 0) return '—';
  if (paths.length === 1) return displayPath(paths[0], cfg, 72);
  const dirs = paths.map((p) => p.split(/[\\/]/).slice(0, -1));
  let common = dirs[0] ?? [];
  for (const dir of dirs.slice(1)) {
    let i = 0;
    while (i < common.length && i < dir.length && common[i] === dir[i]) i++;
    common = common.slice(0, i);
  }
  if (common.length > 0) {
    return `${displayPath(common.join(path.sep), cfg, 64)}${path.sep}（${paths.length} 个文件）`;
  }
  return `${displayPath(paths[0], cfg, 64)} 等 ${paths.length} 个文件`;
}

function formatUsageReference(ref: UsageReferenceSample): string {
  const extract = ref.samples.find((s) => s.kind === 'extract') ?? ref.samples[0];
  if (!extract) return `${ref.recorded_at} · ${ref.channel} 参考样例：${ref.note}`;
  const secs = (ms: number | null | undefined): string => {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return '';
    return ` ${Number((ms / 1000).toFixed(1))} 秒`;
  };
  const parts = [
    `${extract.sessions} 个会话提取${secs(extract.duration_ms)}（Token ${formatTokenPair(extract.tokens_in, extract.tokens_out)}）`,
  ];
  const reconcile = ref.samples.find((s) => s.kind === 'reconcile');
  if (reconcile) parts.push(`后续整合${secs(reconcile.duration_ms) ? `另${secs(reconcile.duration_ms)}` : ''}`);
  return `${ref.recorded_at} · ${ref.channel} 参考样例：${parts.join('，')}`;
}

function sessionStatusLabel(status: string): string {
  const map: Record<string, string> = {
    processed: '已整理',
    pending: '待整理',
    changed: '有更新',
    missing: '文件缺失',
  };
  return map[status] ?? status;
}

function generationReasonLabel(reason: string): string {
  const map: Record<string, string> = {
    no_history: '无可整理的历史',
    no_new_sessions: '没有新会话',
    history_skipped: '已跳过历史',
    not_enabled: '来源未启用',
    source_disabled: '来源已关闭',
    done: '完成',
    partial: '部分完成',
    failed: '失败',
    empty: '无有效内容',
    skipped: '跳过',
    not_run: '未运行',
  };
  return map[reason] ?? reason;
}

const STEP_LABELS: Record<string, string> = {
  settings: '用户设置',
  install: '宿主配置',
  project: '项目配置',
  generate: '会话整理',
  activation: '启用记录',
};

function resolveColor(io: SetupIO, interactive: boolean): boolean {
  if (io.color !== undefined) return io.color;
  if (!interactive) return false;
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false;
  if ((process.env.TERM ?? '').toLowerCase() === 'dumb') return false;
  return Boolean(process.stdout.isTTY);
}

function renderGuide(options: SetupOptions, write: (text: string) => void, style: TerminalStyle): void {
  write(`\n  ${style.bold('Smarter Memory')} ${style.dim('·')} 尚未接入当前项目\n\n`);
  write('  在交互终端运行 smarter-memory，会依次完成：\n');
  for (const stage of options.stages) {
    write(`    ${stage.order}. ${stage.title} — ${stage.description}\n`);
  }
  write('\n  当前不是交互终端：未读取输入、未写入文件、未调用模型。\n');
  write('  非交互环境可使用机器接口：\n');
  write(`    ${style.accent('smarter-memory setup options --json')}\n`);
  write(`    ${style.accent('smarter-memory setup inspect --json')}\n`);
  write(`    ${style.accent('smarter-memory setup check --json')}\n`);
  write(`    ${style.accent('smarter-memory setup plan --json')} < draft.json\n`);
  write(`    ${style.accent('smarter-memory setup trial --json')} < input.json\n`);
  write(`    ${style.accent('smarter-memory setup apply --json')} < confirmed-plan.json\n`);
  write('  修改已有配置：在交互终端运行 smarter-memory setup（不重做已启用来源的冷启）。\n');
}

// ------------------------------------------------------------------ daily overview

async function renderOverview(
  cfg: AppConfig,
  write: (text: string) => void,
  inspect: SetupInspect,
  style: TerminalStyle,
): Promise<void> {
  let check: SetupCheck | null = null;
  try {
    check = await checkSetup(cfg);
  } catch {
    check = null;
  }
  const status = inspect.status;
  const provider = inspect.provider;
  const lastJob = status.last_generation;
  const metrics = status.metrics;
  const settingsValid = inspect.settings.valid;
  const configValid = status.config.valid;
  const providerMissingOrInvalid =
    !provider.configured || provider.source === 'invalid' || Boolean(provider.error);
  const providerLocalFailed = check ? !check.provider.local.ok : providerMissingOrInvalid;
  const failedJobs = inspect.history.filter((h) => h.status === 'failed' || h.status === 'partial');
  const failed =
    inspect.setup_state === 'invalid_settings' ||
    !settingsValid ||
    !configValid ||
    providerMissingOrInvalid ||
    providerLocalFailed ||
    lastJob?.status === 'failed' ||
    lastJob?.status === 'partial' ||
    metrics.job_errors > 0;
  const pendingTrust =
    !failed &&
    ((check?.manual_steps.length ?? 0) > 0 ||
      (inspect.manual_steps.length > 0 && provider.configured && inspect.agents.some((a) => a.selected)));
  const unverified = !lastJob || metrics.llm_calls === 0;

  const stateLabel = failed ? '需要修复' : pendingTrust ? '待宿主信任/重载' : unverified ? '未验证' : '空闲正常';
  const stateTone: Tone = failed ? 'fail' : pendingTrust ? 'warn' : unverified ? 'off' : 'ok';

  write(
    `\n  ${style.bold('Smarter Memory')} ${style.dim('·')} ${inspect.project.name} ${style.dim('·')} ${displayPath(
      inspect.project.target_root,
      cfg,
    )}\n`,
  );
  write(`  ${style.bold('状态')}  ${glyph(style, stateTone)} ${style.bold(stateLabel)}\n`);

  if (failed) {
    const issues: string[] = [];
    if (!settingsValid) issues.push(`用户设置无效：${inspect.settings.error ?? inspect.settings.path}`);
    if (!configValid) issues.push(`项目配置无效：${status.config.error ?? status.config.path}`);
    if (providerMissingOrInvalid) {
      issues.push(`模型配置：${provider.summary}${provider.error ? ` — ${provider.error}` : ''}`);
    } else if (check && !check.provider.local.ok) {
      issues.push(`模型本机检查未通过：${providerFailureReason(check.provider)}`);
    }
    if (lastJob && (lastJob.status === 'failed' || lastJob.status === 'partial')) {
      issues.push(`最近整理${lastJob.status === 'partial' ? '部分失败' : '失败'}${lastJob.error ? `：${lastJob.error}` : ''}`);
    }
    if (metrics.job_errors > 0) issues.push(`任务错误计数：${metrics.job_errors}`);
    for (const b of check?.blockers ?? []) {
      if (!issues.some((i) => i.includes(b.message))) issues.push(`[${b.code}] ${b.message}`);
    }
    if (inspect.setup_state === 'legacy_install') {
      issues.unshift('检测到已有安装但尚无用户级设置；请运行 smarter-memory setup 完成来源与模型配置');
    }
    for (const issue of issues) write(`    ${glyph(style, 'fail')} ${issue}\n`);
    if (failedJobs.length > 0) {
      write(`    近期失败/部分失败任务：${failedJobs.length} 条（详情：smarter-memory setup inspect --json）\n`);
    }
  }
  if (unverified && !failed) {
    write(
      `    ${style.dim('–')} 尚无真实整理或模型调用记录（LLM 调用=${metrics.llm_calls}，hooks=${metrics.hooks}）；hooks 计数不代表模型或整理已验证。\n`,
    );
  }

  write(`\n  ${style.bold('宿主与来源')}\n`);
  for (const agent of inspect.agents) {
    if (!agent.selected) {
      write(`    ${padDisplay(agent.label, 12)}${style.dim(`未选为来源${agent.detected ? '' : '（未检测到）'}`)}\n`);
      continue;
    }
    const r = agent.readiness;
    const parts: string[] = [];
    if (!r.detected) parts.push('未检测到');
    if (r.installed) parts.push('已接入');
    else {
      const missing = r.missing_modules.length ? r.missing_modules.join('、') : '受管文件';
      parts.push(`待安装：${missing}`);
    }
    if (r.trust === 'pending') parts.push('待宿主信任');
    parts.push(
      `项目 ${agent.counts.projects} · 会话 ${agent.counts.sessions}（已处理 ${agent.counts.processed} / 待处理 ${agent.counts.pending}）`,
    );
    write(`    ${padDisplay(agent.label, 12)}${parts.join(' · ')}\n`);
    for (const p of agent.projects) {
      const history = p.history_applied ? '历史已整理' : '历史未整理';
      write(
        `      ${p.name}  ${p.enabled ? style.green('已启用') : style.dim('已关闭')} · ${history} · 会话 ${p.counts.total}（已处理 ${p.counts.processed} / 待处理 ${p.counts.pending}）\n`,
      );
    }
  }
  if (inspect.agents.every((a) => !a.selected)) {
    write('    未选择任何来源宿主；运行 smarter-memory setup 完成接入。\n');
  }

  write(`\n  ${style.bold('模型')}\n`);
  write(
    `    ${provider.summary}${style.dim(`（来源：${providerSourceLabel(provider.source)}）`)}${provider.error ? ` — ${provider.error}` : ''}\n`,
  );
  if (provider.kind === 'api') {
    write(
      `    API Key：环境变量 ${provider.keyEnv ?? '—'}（${provider.keyConfigured ? '已配置' : '未配置'}）；只保存变量名，不保存密钥值\n`,
    );
  }
  if (check) write(`    ${providerCheckLine(style, check.provider)}\n`);
  else write('    本机检查：未检查\n');
  write(
    `    共享：${check?.provider.shared_with_dreaming === false ? '仅生成使用此配置' : '生成与 Dreaming 共用同一配置'}\n`,
  );
  write(
    `    连通性：${metrics.llm_calls > 0 ? `已实际调用 ${metrics.llm_calls} 次` : '未验证（尚无真实模型调用；试用需单独确认）'}\n`,
  );

  write(`\n  ${style.bold('最近整理')}\n`);
  if (!lastJob) {
    write('    暂无整理记录（尚未执行生成或历史被跳过）。\n');
  } else {
    const statusMap: Record<string, string> = {
      done: '完成',
      failed: '失败',
      partial: '部分失败',
      queued: '排队中',
      running: '进行中',
    };
    const trigger = lastJob.trigger === 'manual' ? '手动' : lastJob.trigger === 'auto' ? '自动' : '—';
    write(
      `    ${style.accent(`#${lastJob.id}`)}  ${trigger} · ${statusMap[lastJob.status] ?? lastJob.status} · ${fmtDateTime(
        lastJob.created_at,
      )} · ${lastJob.duration_ms}ms\n`,
    );
    write(
      `    会话  选中 ${lastJob.sessions_selected ?? '—'} · 已处理 ${lastJob.sessions_processed ?? '—'} · 失败 ${lastJob.sessions_failed ?? '—'} · 跳过 ${lastJob.skipped.length}\n`,
    );
    if (lastJob.totals) {
      write(
        `    结果  新建 ${lastJob.totals.created} · 更新 ${lastJob.totals.updated} · 作废 ${lastJob.totals.invalidated} · LLM 调用 ${lastJob.totals.llm_calls} 次 · Token ${formatTokenPair(
          lastJob.usage?.tokens_in,
          lastJob.usage?.tokens_out,
        )}\n`,
      );
    } else {
      write(
        `    结果  Token ${formatTokenPair(lastJob.usage?.tokens_in, lastJob.usage?.tokens_out)} · LLM 调用 ${lastJob.usage?.llm_calls ?? '未知'} 次\n`,
      );
    }
    if (lastJob.error) write(`    错误：${lastJob.error}\n`);
    if (lastJob.skipped.length > 0) {
      const reasons = countBy(lastJob.skipped.map((s) => s.reason));
      write(`    跳过原因：${reasons.map(([r, n]) => `${describeSkipReason(r)}×${n}`).join('；')}\n`);
    }
    if (lastJob.summary) write(`    摘要：${lastJob.summary}\n`);
    if (failedJobs.length > 1) write(`    近期失败/部分失败任务：${failedJobs.length} 条\n`);
  }

  write(`\n  ${style.bold('记忆')}\n`);
  write(
    `    条目  ${status.totals.active} 条有效 · ${status.totals.invalidated} 条作废 · ${status.totals.revisions} 次修订\n`,
  );
  if (status.pages.length > 0) {
    write(
      `    页面  ${status.pages
        .map((p) => `${p.page} ${p.active}${p.invalidated ? `（作废 ${p.invalidated}）` : ''}`)
        .join('、')}\n`,
    );
  }
  const dream = status.dream;
  write(
    `    Dreaming  自动${dream.auto_enabled ? '开启' : '关闭'} · 概览${dream.memory_md_exists ? '已生成' : '未生成'} · 专题 ${dream.wiki_pages.length} 篇${
      dream.last_run_at ? ` · 最近 ${dream.last_run_at}` : ''
    }\n`,
  );
  if (dream.last_summary) write(`    最近整合：${dream.last_summary}\n`);

  write(`\n  ${style.bold('计量')}\n`);
  write(
    `    LLM 调用 ${metrics.llm_calls} · Token ${formatTokenPair(metrics.llm_tokens_in, metrics.llm_tokens_out)} · hooks ${metrics.hooks}（命中 ${metrics.hook_hits}） · 检索 ${metrics.searches} · 整理 ${metrics.deposits} · 跳过 ${metrics.deposit_skipped} · 任务错误 ${metrics.job_errors} · 编辑 ${metrics.mutations}\n`,
  );

  write(`\n  ${style.bold('待处理与修复入口')}\n`);
  const todos: string[] = [];
  if (inspect.setup_state === 'legacy_install') {
    todos.push('检测到已有安装但尚无用户级设置；运行 smarter-memory setup 完成来源与模型配置');
  }
  if (!settingsValid) {
    todos.push(`修复用户设置 ${inspect.settings.path}（${inspect.settings.error ?? 'invalid'}）；运行 smarter-memory setup 重新配置`);
  }
  if (!configValid) {
    todos.push(`修复项目配置 ${status.config.path}：${status.config.error ?? 'invalid'}`);
  }
  if (providerMissingOrInvalid) {
    todos.push(
      `选择或修复模型配置（当前：${provider.summary}${provider.error ? ` — ${provider.error}` : ''}）；运行 smarter-memory setup`,
    );
  } else if (check && !check.provider.local.ok) {
    todos.push(`模型本机检查未通过：${providerFailureReason(check.provider)}；修复后重试或运行 smarter-memory setup`);
  } else if (check?.provider.needs_trial_request && metrics.llm_calls === 0) {
    todos.push('模型连通性尚未验证：可在 smarter-memory setup 中选择「先试试」（需明确同意后执行一次提取）');
  }
  for (const step of check?.manual_steps ?? []) {
    todos.push(manualStepLine(step, style));
  }
  for (const agent of inspect.agents) {
    if (!agent.selected) continue;
    const r = agent.readiness;
    if (!r.installed) {
      todos.push(
        `${agent.label} 待安装/修复模块：${r.missing_modules.join(',') || '受管文件'}（运行 smarter-memory setup 重新应用）`,
      );
    }
  }
  if (lastJob && (lastJob.status === 'failed' || lastJob.status === 'partial')) {
    todos.push('最近整理未完全成功；查看 smarter-memory setup inspect --json 的 history，必要时在 setup 中重试失败会话');
  }
  if (failedJobs.length > 0 && (!lastJob || (lastJob.status !== 'failed' && lastJob.status !== 'partial'))) {
    todos.push(`存在 ${failedJobs.length} 条历史失败/部分失败任务；查看 smarter-memory setup inspect --json 的 history`);
  }
  if (status.totals.active === 0 && !failed && !lastJob) {
    todos.push('尚无有效记忆；等待所选来源出现有效会话，或检查历史策略与跳过原因');
  }
  if (todos.length === 0) {
    write('    当前无阻塞项；空闲 daemon 无需处理。\n');
  } else {
    for (const todo of todos) write(`    · ${todo}\n`);
  }
  const warningCodes = new Set<string>();
  for (const warning of [...inspect.warnings, ...(check?.warnings ?? [])]) {
    if (warning.severity !== 'warning' || warningCodes.has(warning.code)) continue;
    warningCodes.add(warning.code);
    write(`    ${style.yellow('!')} [${warning.code}] ${warning.message}\n`);
  }
  write(
    `\n  入口  smarter-memory setup 重新配置（不重做已启用来源冷启） · doctor 体检 · setup inspect --json 查看详情 · status 运行状态\n`,
  );
}

// ------------------------------------------------------------------ guided session

class TerminalSession {
  private draft: SetupDraft;
  private confirmedPlan: SetupPlan | null = null;

  constructor(
    private readonly io: SetupIO,
    private readonly cfg: AppConfig,
    private readonly options: SetupOptions,
    private readonly write: (text: string) => void,
    private readonly driver: PromptDriver,
    initialDraft: SetupDraft,
    private readonly style: TerminalStyle,
  ) {
    this.draft = cloneDraft(initialDraft);
  }

  async run(): Promise<number> {
    let stage: 'understand' | 'sources' | 'provider' | 'trial' | 'authorization' | 'strategy' | 'confirm' | 'execute' =
      'understand';
    let trialPending = false;
    for (;;) {
      switch (stage) {
        case 'understand': {
          const decision = await this.stageUnderstand();
          trialPending = decision === 'trial';
          stage = 'sources';
          break;
        }
        case 'sources':
          await this.stageSources();
          stage = 'provider';
          break;
        case 'provider':
          await this.stageProvider();
          stage = trialPending ? 'trial' : 'authorization';
          break;
        case 'trial': {
          const next = await this.stageTrial();
          if (next === 'retry') {
            stage = 'trial';
          } else if (next === 'sources') {
            stage = 'sources';
          } else {
            trialPending = false;
            stage = 'authorization';
          }
          break;
        }
        case 'authorization':
          await this.stageAuthorization();
          stage = 'strategy';
          break;
        case 'strategy':
          await this.stageStrategy();
          stage = 'confirm';
          break;
        case 'confirm': {
          const next = await this.stageConfirm();
          if (next === 'confirm') stage = 'execute';
          else stage = next;
          break;
        }
        case 'execute':
          return await this.stageExecute();
      }
    }
  }

  private stageInfo(id: SetupOptions['stages'][number]['id']): SetupOptions['stages'][number] {
    const stage = this.options.stages.find((s) => s.id === id);
    if (!stage) throw new Error(`missing setup stage: ${id}`);
    return stage;
  }

  private header(id: SetupOptions['stages'][number]['id']): void {
    const stage = this.stageInfo(id);
    this.write(
      `\n  ${this.style.accent(`${stage.order}/${this.options.stages.length}`)}  ${this.style.bold(stage.title)}\n\n`,
    );
  }

  private async ask(prompt: string): Promise<string> {
    const answer = await this.driver.ask(prompt);
    if (answer === null) throw new TerminalCancel();
    return answer.trim();
  }

  private askLine(text: string): Promise<string> {
    return this.ask(`  ${this.style.accent('›')} ${text} `);
  }

  private async askBool(question: string, def: boolean): Promise<boolean> {
    for (;;) {
      const raw = (
        await this.askLine(`${question} [${def ? 'Y/n' : 'y/N'}]（Enter=${def ? '是' : '否'}）`)
      ).toLowerCase();
      if (this.isQuit(raw)) this.cancel();
      if (raw === '') return def;
      if (['y', 'yes', '是', '1', '开', '开启', 'on'].includes(raw)) return true;
      if (['n', 'no', '否', '0', '关', '关闭', 'off'].includes(raw)) return false;
      this.write(`  ${glyph(this.style, 'warn')} 请输入 y 或 n（直接回车使用默认值）。\n`);
    }
  }

  private cancel(): never {
    throw new TerminalCancel();
  }

  private isQuit(raw: string): boolean {
    return ['q', 'quit', 'exit', '退出', '取消', 'cancel'].includes(raw.toLowerCase());
  }

  private warn(message: string): void {
    this.write(`  ${glyph(this.style, 'warn')} ${message}\n`);
  }

  private async stageUnderstand(): Promise<'continue' | 'trial'> {
    this.header('understand');
    const stage = this.stageInfo('understand');
    this.write(`  ${stage.description}\n\n`);
    this.write(`  ${this.style.dim('·')} 确认前不写入文件，也不调用模型\n`);
    this.write(`  ${this.style.dim('·')} 中途可随时取消\n\n`);
    for (;;) {
      const raw = (await this.askLine('开始接入 [Enter] · 先试一个会话 [t] · 退出 [q]')).toLowerCase();
      if (raw === '' || raw === 'c' || raw === 'continue' || raw === '继续' || raw === '1') return 'continue';
      if (['t', 'trial', 'try', '先试试', '试试', '2'].includes(raw)) return 'trial';
      if (this.isQuit(raw) || raw === '3') this.cancel();
      this.warn('无法识别，请输入 Enter、t 或 q。');
    }
  }

  // ---------------------------------------------------------------- sources

  private sourceView(): SetupInspect {
    const allHosts = this.options.hosts.map((h) => h.id);
    return inspectSetup(this.cfg, { draft: { ...cloneDraft(this.draft), sources: allHosts } });
  }

  private async stageSources(): Promise<void> {
    const hosts = this.options.hosts;
    const hostIds = hosts.map((h) => h.id);
    if (this.draft.sources.length === 0) {
      const all = inspectSetup(this.cfg, { draft: { ...cloneDraft(this.draft), sources: hostIds } });
      const detected = all.agents.filter((a) => a.detected).map((a) => a.harness);
      this.draft.sources = detected.length > 0 ? detected : hostIds;
    }
    for (;;) {
      this.header('sources');
      this.write('  从以下宿主的本地会话中整理记忆；同一目录的多个宿主共用一份 .smemory/。\n\n');
      const view = this.sourceView();
      const rows: string[][] = [['编号', '宿主 / 项目', '状态', '待整理', '最近活动']];
      hosts.forEach((h, i) => {
        const agent = view.agents.find((a) => a.harness === h.id);
        const selected = this.draft.sources.includes(h.id);
        const projects = agent?.projects ?? [];
        rows.push([
          String(i + 1),
          h.label,
          selected ? this.style.green('已启用') : this.style.dim('已关闭'),
          projects.length > 0 ? `${agent?.counts.pending ?? 0} 个` : '未发现项目',
          this.latestActivity(projects),
        ]);
        for (const p of projects) {
          const landing = displayPath(path.join(p.root, '.smemory'), this.cfg, 44);
          rows.push([
            '',
            `  └ ${p.name}  ${this.style.dim(landing)}`,
            p.enabled ? this.style.green('已启用') : this.style.dim('已关闭'),
            `${p.counts.pending} 个`,
            this.latestActivity([p]),
          ]);
        }
      });
      for (const line of renderColumns(rows, 2)) this.write(`  ${line}\n`);
      this.write('\n');
      const action = await this.sourcePrompt();
      if (action === 'continue') {
        const dreaming = this.options.dreaming;
        this.write(`  ${this.style.dim(dreaming.description)}\n`);
        this.draft.dreaming = await this.askBool(
          '为本次选中的项目开启自动 Dreaming？',
          this.draft.dreaming ?? dreaming.default,
        );
        return;
      }
      if (action === 'projects') await this.editProjects();
    }
  }

  private latestActivity(projects: Array<{ sessions: Array<{ lastActiveMs: number }> }>): string {
    let max = 0;
    for (const p of projects) {
      for (const s of p.sessions) {
        if (s.lastActiveMs > max) max = s.lastActiveMs;
      }
    }
    return max ? fmtAgo(max) : '—';
  }

  private async sourcePrompt(): Promise<'continue' | 'projects' | 'toggle'> {
    for (;;) {
      const raw = await this.askLine('Enter 继续 · 输入编号切换宿主 · p 按项目调整 · v 查看会话 · q 退出');
      if (this.isQuit(raw)) this.cancel();
      if (raw === '') return 'continue';
      const low = raw.toLowerCase();
      if (low === 'p') return 'projects';
      if (low === 'v') {
        this.writeSessions();
        continue;
      }
      const parsed = parseHostSelection(raw, this.options.hosts);
      if (!parsed || parsed.length === 0) {
        this.warn(`无法识别的编号：${raw}。请输入宿主编号（如 1 或 1,2）。`);
        continue;
      }
      const next = new Set(this.draft.sources);
      for (const id of parsed) {
        if (next.has(id)) next.delete(id);
        else next.add(id);
      }
      if (next.size === 0) {
        this.warn('至少保留一个来源宿主。');
        continue;
      }
      this.draft.sources = this.options.hosts.map((h) => h.id).filter((id) => next.has(id));
      return 'toggle';
    }
  }

  private writeSessions(): void {
    const view = this.sourceView();
    let any = false;
    for (const h of this.options.hosts) {
      if (!this.draft.sources.includes(h.id)) continue;
      const agent = view.agents.find((a) => a.harness === h.id);
      for (const p of agent?.projects ?? []) {
        if (p.sessions.length === 0) continue;
        any = true;
        this.write(
          `\n  ${this.style.bold(`${h.label} / ${p.name}`)} ${this.style.dim(`（${p.sessions.length} 个会话）`)}\n`,
        );
        for (const s of p.sessions.slice(0, 8)) {
          this.write(
            `    ${padDisplay(s.sessionId, 22)} ${padDisplay(sessionStatusLabel(s.status), 8)} ${fmtAgo(s.lastActiveMs)}\n`,
          );
        }
        if (p.sessions.length > 8) this.write(`    … 另有 ${p.sessions.length - 8} 个会话\n`);
      }
    }
    if (!any) this.write('\n  当前所选来源在窗口内没有会话；仍可继续配置新项目。\n');
  }

  private async editProjects(): Promise<void> {
    const initial = inspectSetup(this.cfg, { draft: cloneDraft(this.draft) });
    const hasProjects = initial.agents.some(
      (a) => this.draft.sources.includes(a.harness) && a.projects.length > 0,
    );
    if (!hasProjects) {
      this.write('\n  当前窗口内未发现所选来源的项目/会话；仍可继续配置新项目。\n');
      return;
    }
    for (;;) {
      const view = inspectSetup(this.cfg, { draft: cloneDraft(this.draft) });
      const rows = view.agents
        .filter((a) => this.draft.sources.includes(a.harness))
        .flatMap((a) => a.projects.map((p) => ({ label: a.label, p })));
      this.write(`\n  ${this.style.bold('按项目调整启用')}\n`);
      rows.forEach((row, i) => {
        this.write(
          `    ${i + 1}. ${row.label} · ${row.p.name}  ${
            row.p.enabled ? this.style.green('已启用') : this.style.dim('已关闭')
          }\n`,
        );
      });
      const raw = await this.askLine('Enter 继续 · 输入编号切换项目启用 · q 退出');
      if (this.isQuit(raw)) this.cancel();
      if (raw === '') return;
      const nums = parseIndexList(raw, rows.length);
      if (!nums) {
        this.warn('无法识别的项目编号，请输入逗号分隔的数字或直接回车继续。');
        continue;
      }
      const overrides = { ...this.draft.overrides };
      for (const idx of nums) {
        const row = rows[idx - 1];
        overrides[row.p.sourceKey] = row.p.enabled ? 'off' : 'on';
      }
      this.draft.overrides = overrides;
    }
  }

  // ---------------------------------------------------------------- provider

  private async stageProvider(): Promise<void> {
    this.header('provider');
    const providers = this.options.providers;
    this.write('  生成和 Dreaming 共用同一个模型；只会发送压缩后的会话内容、命令片段和相关记忆。\n\n');
    const rows: string[][] = [['编号', '模型配置', '说明']];
    providers.forEach((p, i) => rows.push([String(i + 1), p.label, p.description]));
    for (const line of renderColumns(rows, 2)) this.write(`  ${line}\n`);
    this.write('\n');
    for (;;) {
      const current = this.draft.provider;
      let currentSummary = '';
      if (current) {
        currentSummary = inspectSetup(this.cfg, { draft: cloneDraft(this.draft) }).provider.summary;
      }
      const raw = await this.askLine(
        `选择模型 [1-${providers.length}]（${
          current ? `Enter 保持当前：${currentSummary}` : 'Enter 保持当前'
        }） · 退出 [q]`,
      );
      if (this.isQuit(raw)) this.cancel();
      let provider: Provider;
      if (raw === '') {
        if (!current) {
          this.warn('尚未选择模型；请输入编号，或按 q 退出。');
          continue;
        }
        provider = current;
      } else {
        const picked = parseProviderChoice(raw, providers);
        if (!picked) {
          this.warn(`无法识别的模型选项：${raw}。请输入 1-${providers.length}。`);
          continue;
        }
        if (picked.kind === 'api') {
          const existingApi = current?.kind === 'api' ? current : undefined;
          provider = { kind: 'api', ...(await this.askApiFields(existingApi)) };
        } else {
          provider = { kind: picked.kind as HarnessId };
        }
      }
      const outcome = await this.validateProvider(provider);
      if (outcome) {
        this.draft.provider = provider;
        this.writeProviderPassed(outcome);
        return;
      }
    }
  }

  private async askApiFields(existing?: { baseUrl: string; model: string; keyEnv: string }): Promise<{
    baseUrl: string;
    model: string;
    keyEnv: string;
  }> {
    this.write(`\n  ${this.style.bold('填写 OpenAI Compatible 配置')}\n`);
    this.write(`  ${this.style.dim('API Key 只保存环境变量名，不读取或保存密钥值。')}\n\n`);
    const baseUrl = await this.askValue(
      `Base URL${existing ? `（Enter 保持 ${existing.baseUrl}）` : '（如 https://api.example.com/v1）'}`,
      existing?.baseUrl,
      (v) => {
        try {
          const url = new URL(v);
          if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'Base URL 必须使用 http 或 https。';
          return null;
        } catch {
          return 'Base URL 无效。';
        }
      },
      '请输入 Base URL。',
    );
    const model = await this.askValue(
      `模型名${existing ? `（Enter 保持 ${existing.model}）` : ''}`,
      existing?.model,
      (v) => (v.trim() ? null : '模型名不能为空。'),
      '请输入模型名。',
    );
    const keyEnv = await this.askValue(
      `API Key 环境变量名${existing ? `（Enter 保持 ${existing.keyEnv}）` : '（如 OPENAI_API_KEY）'}`,
      existing?.keyEnv,
      (v) => {
        if (/\s/.test(v) || /^sk[-_]/i.test(v)) return '只填写环境变量名，不要粘贴密钥值。';
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) return '环境变量名只能包含字母、数字和下划线，且不能以数字开头。';
        return null;
      },
      '请输入 API Key 所在的环境变量名。',
    );
    return { baseUrl, model, keyEnv };
  }

  private async askValue(
    question: string,
    fallback: string | undefined,
    validate: (value: string) => string | null,
    emptyMessage: string,
  ): Promise<string> {
    for (;;) {
      const raw = await this.askLine(question);
      const value = raw === '' ? (fallback ?? '') : raw;
      if (!value) {
        this.warn(emptyMessage);
        continue;
      }
      const error = validate(value);
      if (error) {
        this.warn(error);
        continue;
      }
      return value;
    }
  }

  /**
   * Validate one provider candidate through T11. Returns the passing check, or null after staying
   * on the provider step (retry / change / quit prompt already handled).
   */
  private async validateProvider(provider: Provider): Promise<SetupCheck | null> {
    for (;;) {
      const check = await checkSetup(this.cfg, { draft: { ...cloneDraft(this.draft), provider } });
      const blocker = check.blockers.find((b) => b.stage === 'provider');
      const ok = check.provider.local.ok && !check.provider.error && !blocker;
      if (ok) return check;
      this.write(`\n  ${providerCheckLine(this.style, check.provider)}\n`);
      if (blocker) this.write(`  ${glyph(this.style, 'fail')} ${blocker.message}\n`);
      if (provider.kind === 'api') {
        this.writeApiKeyGuidance(provider.keyEnv, Boolean(check.provider.keyConfigured));
      }
      const action = (await this.askLine('重试本配置 [Enter] · 更换模型 [c] · 退出 [q]')).toLowerCase();
      if (['', 'r', 'retry', '重试'].includes(action)) continue;
      if (['c', 'change', '更换', '返回'].includes(action)) return null;
      if (this.isQuit(action)) this.cancel();
      this.warn('无法识别，请输入 Enter、c 或 q。');
    }
  }

  private writeApiKeyGuidance(keyEnv: string, configured: boolean): void {
    this.write(`  ${this.style.dim('API Key 配置指引')}\n`);
    this.write(`    只保存环境变量名 ${keyEnv}，不读取或保存密钥值。\n`);
    this.write(`    在本机 shell 中设置：\n      export ${keyEnv}=<你的 API Key>\n`);
    this.write(`    当前环境变量 ${keyEnv}：${configured ? '已配置' : '未配置'}\n`);
  }

  private writeProviderPassed(check: SetupCheck): void {
    this.write(`\n  ${this.style.green('✓')} 本机检查：通过\n`);
    this.write(`  模型：${this.style.bold(check.provider.summary)}\n`);
    this.write(`  配置来源：${providerSourceLabel(check.provider.source)}\n`);
    if (check.provider.kind === 'api') {
      this.write(
        `  API Key：使用环境变量 ${check.provider.keyEnv ?? '—'}（${check.provider.keyConfigured ? '已配置' : '未配置'}），只保存变量名\n`,
      );
    }
    this.write(
      `  共享：${check.provider.shared_with_dreaming ? '生成与 Dreaming 共用同一配置' : '仅生成使用此配置'}\n`,
    );
    if (check.provider.data_sent.length > 0) {
      this.write(`  将发送：${check.provider.data_sent.join('；')}\n`);
    }
    if (check.provider.needs_trial_request) {
      this.write(`  ${this.style.dim('仅检查了本机配置，尚未发起请求；正式生成或试用前会单独征得同意。')}\n`);
    }
  }

  // ---------------------------------------------------------------- trial

  private async stageTrial(): Promise<'authorization' | 'sources' | 'retry'> {
    this.write(`\n  ${this.style.accent('试用')}  ${this.style.bold('先试一个会话')}\n\n`);
    const plan = await planSetup(this.cfg, { draft: cloneDraft(this.draft) });
    const candidates = plan.selection.selected;
    if (candidates.length === 0) {
      this.warn('当前选择下没有可试用的有效会话；返回选择来源页。');
      return 'sources';
    }
    if (!plan.provider.configured || !plan.provider.local.ok) {
      this.write(`  ${glyph(this.style, 'fail')} 当前模型配置不可用于试用：${providerFailureReason(plan.provider)}\n`);
      return 'sources';
    }
    this.write(`  将使用 ${this.style.bold(plan.provider.summary)} 对所选单个会话做一次提取。\n`);
    this.write(`  将发送：${plan.provider.data_sent.join('；')}\n`);
    this.write(`  ${this.style.dim('仅发起一次提取，不运行冲突消解与 Dreaming，不改宿主配置，不写正式进度。')}\n`);
    for (;;) {
      this.write(`\n  ${this.style.bold('可试用的会话')}\n`);
      candidates.forEach((s, i) => {
        this.write(`    ${i + 1}. ${sourceLabel(s.sourceKey)} / ${s.sessionId}  ${fmtAgo(s.lastActiveMs)}\n`);
      });
      let selected = candidates[0];
      for (;;) {
        const raw = await this.askLine(`选择要试用的会话 [1-${candidates.length}]（Enter=1） · 退出 [q]`);
        if (this.isQuit(raw)) this.cancel();
        if (raw === '') break;
        const num = /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (Number.isInteger(num) && num >= 1 && num <= candidates.length) {
          selected = candidates[num - 1];
          break;
        }
        this.warn(`无法识别的会话编号：${raw}。请输入 1-${candidates.length}。`);
      }
      const consent = await this.askBool(
        `确认执行一次试用提取？将向 ${plan.provider.summary} 发送该会话内容并可能消耗额度`,
        false,
      );
      if (!consent) {
        this.write(`  ${this.style.dim('未执行试用提取（未调用模型、未写入任何文件）。')}\n`);
        const retry = (await this.askLine('重新选择会话 [Enter] · 退出 [q]')).toLowerCase();
        if (this.isQuit(retry)) this.cancel();
        if (retry === '') continue;
        this.warn('无法识别，请输入 Enter 或 q。');
        continue;
      }
      const result = await trialSetup(this.cfg, {
        plan,
        session: { sourceKey: selected.sourceKey, sessionId: selected.sessionId, path: selected.path },
        confirm: true,
      });
      this.io.onTrial?.(result);
      this.writeTrialResult(result);
      for (;;) {
        const next = (await this.askLine('继续正式接入 [Enter] · 再试一次 [t] · 退出 [q]')).toLowerCase();
        if (next === '' || ['c', 'continue', '继续', '1'].includes(next)) return 'authorization';
        if (['t', 'trial', 'try', '再试', '再试一次', '2'].includes(next)) return 'retry';
        if (this.isQuit(next)) this.cancel();
        this.warn('无法识别，请输入 Enter、t 或 q。');
      }
    }
  }

  private writeTrialResult(result: SetupTrialResult): void {
    const tone: Tone = result.ok ? 'ok' : 'fail';
    this.write(`\n  ${glyph(this.style, tone)} 试用结果：${result.ok ? '完成' : '失败'}\n`);
    this.write(`    会话    ${result.session.sessionId}（${sourceLabel(result.session.sourceKey)}）\n`);
    this.write(
      `    调用：${result.call_count} 次${result.calls.length ? ` [${result.calls.join(', ')}]` : ''} · 耗时 ${result.duration_ms}ms · Token 输入/输出 ${formatTokenPair(
        result.tokens_in,
        result.tokens_out,
      )}\n`,
    );
    if (!result.usage_known || result.tokens_in === null || result.tokens_out === null) {
      this.write('    模型未返回完整 usage：缺失项显示为「未知」，不按 0 计。\n');
    }
    if (result.error) this.write(`    错误：${result.error}\n`);
    if (result.note) this.write(`    说明：${result.note}\n`);
    if (result.items.length === 0) {
      this.write('    样例条目：无\n');
    } else {
      this.write(
        `    样例条目：${result.items.length} 个（仅预览，未写入正式库，未运行 Dreaming/冲突消解）\n`,
      );
      result.items.forEach((item, i) => {
        this.write(
          `      ${i + 1}. [${item.page}] ${item.op}${item.title ? ` ${item.title}` : ''}${item.reason ? ` — ${item.reason}` : ''}\n`,
        );
        if (item.fields) {
          for (const [key, value] of Object.entries(item.fields)) {
            const clipped = value.length > 120 ? `${value.slice(0, 120)}…` : value;
            this.write(`         ${key}: ${clipped}\n`);
          }
        }
      });
    }
    this.write(
      `    写入：${result.writes.length === 0 ? '无（未改宿主/项目配置，未写正式进度）' : result.writes.join(', ')} · Dreaming 调用：${result.dreaming_calls}\n`,
    );
  }

  // ---------------------------------------------------------------- authorization

  private async stageAuthorization(): Promise<void> {
    this.header('authorization');
    const selectedHosts = this.draft.sources;
    const mods = this.options.modules;
    const git = this.options.git_ignore;
    const gitIsProject = isGitProject(this.cfg.projectRoot);
    for (;;) {
      this.write('  选择要启用的能力。默认全部开启；绿色为开启，灰色为关闭。\n\n');
      const rows: string[][] = [['编号', '能力', '状态', '作用']];
      mods.forEach((mod, i) => {
        const state = selectedHosts
          .map((h) => {
            const on = Boolean(this.draft.modules[h]?.[mod.id] ?? mod.default);
            return `${hostLabel(this.options, h)} ${on ? this.style.green('✓') : this.style.dim('–')}`;
          })
          .join(' · ');
        rows.push([String(i + 1), mod.label, state, mod.description]);
      });
      const gitOn = this.draft.ignoreGit;
      const gitState = !gitIsProject
        ? this.style.dim('跳过')
        : gitOn
          ? this.style.green('✓')
          : this.style.dim('–');
      const gitDesc = !gitIsProject
        ? git.non_git_behavior.replace(/。$/, '')
        : `将 ${git.rule} 加入各项目 .gitignore`;
      rows.push([String(mods.length + 1), 'Git 忽略', gitState, gitDesc]);
      for (const line of renderColumns(rows, 2)) this.write(`  ${line}\n`);
      this.write('\n');
      const raw = await this.askLine('Enter 接受 · 输入编号切换 · e 按宿主设置 · ? 写入位置与关闭影响 · q 退出');
      if (this.isQuit(raw)) this.cancel();
      if (raw === '') return;
      const low = raw.toLowerCase();
      if (low === 'e') {
        await this.editModulesByHost();
        continue;
      }
      if (raw.startsWith('?')) {
        this.writeAuthorizationDetails(raw.slice(1).trim());
        continue;
      }
      const nums = parseIndexList(raw, mods.length + 1);
      if (!nums) {
        this.warn(`无法识别的编号：${raw}。请输入 1-${mods.length + 1}。`);
        continue;
      }
      for (const n of nums) {
        if (n === mods.length + 1) {
          if (!gitIsProject) {
            this.warn('非 Git 项目，无需设置 Git 忽略。');
            continue;
          }
          this.draft.ignoreGit = !this.draft.ignoreGit;
          continue;
        }
        const mod = mods[n - 1];
        const allOn = selectedHosts.every((h) => Boolean(this.draft.modules[h]?.[mod.id] ?? mod.default));
        const next = !allOn;
        for (const h of selectedHosts) {
          this.draft.modules[h] = { ...this.draft.modules[h], [mod.id]: next } as HarnessModules;
        }
      }
    }
  }

  private async editModulesByHost(): Promise<void> {
    const selectedHosts = this.draft.sources;
    if (selectedHosts.length === 0) return;
    this.write(`\n  ${this.style.bold('按宿主分别设置')}\n`);
    this.write(`  ${this.style.dim('Enter 保持当前 · 输入要开启的宿主编号（如 1 或 1,2）· a 全部开启 · n 全部关闭')}\n\n`);
    const labels = selectedHosts.map((h, i) => `${i + 1}=${hostLabel(this.options, h)}`);
    for (const mod of this.options.modules) {
      for (;;) {
        const values = selectedHosts.map((h) => Boolean(this.draft.modules[h]?.[mod.id] ?? mod.default));
        const state = selectedHosts
          .map((h, i) => `${hostLabel(this.options, h)} ${values[i] ? this.style.green('✓') : this.style.dim('–')}`)
          .join(' · ');
        const raw = await this.askLine(`${mod.label}  [${state}]`);
        if (raw === '') break;
        const low = raw.toLowerCase();
        let nextValues: boolean[] | null = null;
        if (['a', 'all', '全部', '全部开启'].includes(low)) {
          nextValues = selectedHosts.map(() => true);
        } else if (['n', 'none', '全部关闭', '关闭'].includes(low)) {
          nextValues = selectedHosts.map(() => false);
        } else {
          const nums = parseIndexList(raw, selectedHosts.length);
          if (!nums) {
            this.warn(`无法识别的宿主编号：${raw}。可用编号：${labels.join('，')}。`);
            continue;
          }
          nextValues = selectedHosts.map((_, i) => nums.includes(i + 1));
        }
        selectedHosts.forEach((h, i) => {
          this.draft.modules[h] = { ...this.draft.modules[h], [mod.id]: nextValues![i] } as HarnessModules;
        });
        break;
      }
    }
  }

  private writeAuthorizationDetails(which: string): void {
    const mods = this.options.modules;
    const selectedHosts = this.draft.sources;
    const gitRow = mods.length + 1;
    if (which === String(gitRow)) {
      this.writeGitDetail();
      return;
    }
    const list = which === '' ? mods : mods.filter((_, i) => which === String(i + 1));
    if (list.length === 0) {
      this.warn(`没有编号 ${which} 的能力。`);
      return;
    }
    for (const mod of list) {
      this.write(`\n  ${this.style.bold(mod.label)} ${this.style.dim(`(${mod.id})`)}\n`);
      this.write(`    ${this.style.dim('开启后')}  ${mod.impact}\n`);
      this.write(`    ${this.style.dim('关闭后')}  ${mod.disabled_behavior}\n`);
      if (selectedHosts.some((h) => (mod.host_files[h] ?? []).length > 0)) {
        this.write(`    ${this.style.dim('写入位置')}\n`);
        for (const h of selectedHosts) {
          const paths = mod.host_files[h] ?? [];
          if (paths.length === 0) continue;
          this.write(`      ${hostLabel(this.options, h)}  ${summarizeFiles(paths, this.cfg)}\n`);
        }
      }
    }
    if (which === '') this.writeGitDetail();
  }

  private writeGitDetail(): void {
    const git = this.options.git_ignore;
    this.write(`\n  ${this.style.bold('Git 忽略')}\n`);
    this.write(`    ${this.style.dim('规则')}  ${git.rule}\n`);
    this.write(`    ${this.style.dim('关闭后')}  ${git.disabled_behavior}\n`);
    this.write(`    ${this.style.dim('非 Git 项目')}  ${git.non_git_behavior}\n`);
  }

  // ---------------------------------------------------------------- strategy

  /** Keep projects enabled in this run independently from the policy for future discovered projects. */
  private pinCurrentProjectSelection(): void {
    const view = inspectSetup(this.cfg, { draft: cloneDraft(this.draft) });
    const overrides = { ...this.draft.overrides };
    for (const agent of view.agents) {
      if (!this.draft.sources.includes(agent.harness)) continue;
      for (const p of agent.projects) {
        if (overrides[p.sourceKey] === 'off') continue;
        if (p.enabled) overrides[p.sourceKey] = 'on';
      }
    }
    this.draft.overrides = overrides;
  }

  private async stageStrategy(): Promise<void> {
    this.header('strategy');
    const modes = this.options.cold_start.modes;
    this.write('  先选择这次要整理多少历史，再决定以后新发现的项目怎么处理。\n\n');
    const rows: string[][] = [['编号', '历史策略', '说明']];
    modes.forEach((m, i) =>
      rows.push([
        String(i + 1),
        `${m.label}${m.default_limit ? `（默认 ${m.default_limit} 个）` : ''}`,
        m.description,
      ]),
    );
    for (const line of renderColumns(rows, 2)) this.write(`  ${line}\n`);
    this.write('\n');
    let mode = this.draft.coldStart.mode;
    for (;;) {
      const currentMode = modes.find((m) => m.mode === mode) ?? modes[0];
      const raw = await this.askLine(
        `选择历史策略 [1-${modes.length}]（Enter 保持当前：${currentMode.label}）`,
      );
      if (raw === '') break;
      const parsed = parseColdStartMode(raw, modes);
      if (parsed) {
        mode = parsed;
        break;
      }
      this.warn(`无法识别的历史策略：${raw}。请输入 1-${modes.length}。`);
    }
    let limit = this.draft.coldStart.limit || this.options.cold_start.default_limit;
    if (mode === 'recent') {
      limit = await this.askPositiveInt('每个项目最多取最近几个会话', limit);
      this.draft.coldStart = { mode: 'recent', limit };
    } else if (mode === 'window') {
      const defaultDays = this.draft.coldStart.windowDays ?? this.options.cold_start.default_window_days;
      const windowDays = await this.askPositiveNumber('回溯天数（滚动 7×24 小时）', defaultDays);
      this.draft.coldStart = { mode: 'window', limit, windowDays };
    } else {
      this.draft.coldStart = { mode: 'skip', limit };
    }

    const policies = this.options.new_project_policy;
    this.write(`\n  ${this.style.bold('以后新发现的项目')}\n`);
    const policyRows: string[][] = [['编号', '策略', '说明']];
    policies.forEach((p, i) => policyRows.push([String(i + 1), p.label, p.description]));
    for (const line of renderColumns(policyRows, 2)) this.write(`  ${line}\n`);
    this.write('\n');
    let autoEnable = this.draft.autoEnable;
    for (;;) {
      const currentPolicy = policies.find((p) => p.value === autoEnable) ?? policies[0];
      const raw = await this.askLine(
        `选择新项目策略 [1-${policies.length}]（Enter 保持当前：${currentPolicy.label}）`,
      );
      if (raw === '') break;
      const parsed = parsePolicyChoice(raw, policies);
      if (parsed !== null) {
        autoEnable = parsed;
        break;
      }
      this.warn(`无法识别的新项目策略：${raw}。请输入 1-${policies.length}。`);
    }
    if (!autoEnable) this.pinCurrentProjectSelection();
    this.draft.autoEnable = autoEnable;

    const plan = await planSetup(this.cfg, { draft: cloneDraft(this.draft) });
    this.write(`\n  ${this.style.bold('预览')}\n`);
    this.write(
      `    将整理 ${plan.selection.selected_count} 个会话 · 跳过 ${plan.selection.skipped_count} 个 · 预计 ${plan.usage.expected_batches} 个批次\n`,
    );
    for (const src of plan.summary.per_source) {
      const label = hostLabel(this.options, src.harness);
      if (src.projects.length === 0) {
        this.write(`    ${label}  选中 0 · 跳过 ${src.skipped}\n`);
        continue;
      }
      for (const p of src.projects) {
        const modeLabel = p.mode === 'incremental' ? '增量' : p.mode === 'cold' ? '历史' : '未启用';
        this.write(
          `    ${label} · ${p.name}  ${displayPath(path.join(p.root, '.smemory'), this.cfg, 44)}  ${modeLabel} · 选中 ${p.selected} / 跳过 ${p.skipped}\n`,
        );
      }
    }
    if (plan.selection.selected_count === 0) {
      this.write('    当前策略下没有待整理会话（空项目/跳过历史/已处理）；仍可继续完成配置。\n');
    }
    const reasons = countBy(plan.selection.skipped.map((s) => s.reason));
    if (reasons.length > 0) {
      this.write(`    排除原因：${reasons.map(([r, n]) => `${describeSkipReason(r)}×${n}`).join('；')}\n`);
    }
    this.write(`    ${this.style.dim('仅读取本地元信息：未写入文件，未调用模型。')}\n`);
  }

  private async askPositiveInt(question: string, fallback: number): Promise<number> {
    for (;;) {
      const raw = await this.askLine(`${question}（Enter=${fallback}）`);
      if (raw === '') return fallback;
      if (/^\d+$/.test(raw)) {
        const n = Number(raw);
        if (Number.isInteger(n) && n > 0) return n;
      }
      this.warn('请输入正整数。');
    }
  }

  private async askPositiveNumber(question: string, fallback: number): Promise<number> {
    for (;;) {
      const raw = await this.askLine(`${question}（Enter=${fallback}）`);
      if (raw === '') return fallback;
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
      this.warn('请输入大于 0 的数字。');
    }
  }

  // ---------------------------------------------------------------- confirm

  private async stageConfirm(): Promise<'confirm' | 'sources' | 'provider' | 'authorization' | 'strategy'> {
    const stage = this.stageInfo('confirm');
    for (;;) {
      const plan = await planSetup(this.cfg, { draft: cloneDraft(this.draft) });
      if (plan.blockers.length > 0) {
        this.write(
          `\n  ${this.style.accent(`${stage.order}/${this.options.stages.length}`)}  ${this.style.bold(stage.title)}\n\n`,
        );
        this.write(`  ${glyph(this.style, 'fail')} 无法进入确认：\n`);
        for (const b of plan.blockers) this.write(`    ${this.style.red('✕')} [${b.code}] ${b.message}\n`);
        for (const warn of plan.warnings) this.write(`    ${this.style.yellow('!')} [${warn.code}] ${warn.message}\n`);
        const raw = (await this.askLine('返回修改 [Enter] · 取消 [q]')).toLowerCase();
        if (this.isQuit(raw)) this.cancel();
        const first = plan.blockers[0];
        if (first?.stage === 'sources') return 'sources';
        if (first?.stage === 'provider') return 'provider';
        if (first?.stage === 'authorization') return 'authorization';
        return 'provider';
      }
      this.io.onPlan?.(plan);
      this.writeConfirm(plan);
      for (;;) {
        const raw = (
          await this.askLine('确认接入 [Enter] · 返回修改 [b] · 查看全部文件 [v] · 取消 [q]')
        ).toLowerCase();
        if (['', 'y', 'yes', 'confirm', '确认', '1'].includes(raw)) {
          this.confirmedPlan = plan;
          return 'confirm';
        }
        if (raw === 'v') {
          this.writeFileChanges(plan);
          continue;
        }
        if (['b', 'back', '修改', '返回', '返回修改', '2'].includes(raw)) {
          for (;;) {
            const which = (
              await this.askLine('返回修改哪一步？[1=来源 · 2=模型 · 3=授权 · 4=策略]（Enter=1）')
            ).toLowerCase();
            if (which === '' || which === '1' || which === '来源' || which === 'sources') return 'sources';
            if (which === '2' || which === '模型' || which === 'provider') return 'provider';
            if (which === '3' || which === '授权' || which === 'authorization') return 'authorization';
            if (which === '4' || which === '策略' || which === 'strategy') return 'strategy';
            this.warn('请输入 1-4。');
          }
        }
        if (this.isQuit(raw) || raw === '3') this.cancel();
        this.warn('无法识别，请输入 Enter、b、v 或 q。');
      }
    }
  }

  private targetChangeText(target: SetupPlanTarget, change: SetupProjectChange): string {
    const rel = path.relative(target.root, change.path) || change.path;
    const action = actionLabel(change.action);
    let detail = '';
    if (change.kind === 'git-ignore') {
      if (change.action === 'skip' && change.detail === 'not-git') detail = '非 Git 项目';
      else if (change.action === 'skip') detail = change.detail ?? '';
      else if (change.action === 'create' || change.action === 'update') {
        detail = change.detail === '.smemory/' ? '追加 .smemory/' : change.detail ?? '';
      }
    } else if (change.kind === 'project-config') {
      if (change.action === 'unchanged') detail = '';
      else detail = change.detail === 'default 9-page memory config' ? '默认 9 页配置' : change.detail ?? '';
    } else if (change.detail && change.action !== 'unchanged') {
      detail = change.detail;
    }
    return `${action} ${rel}${detail ? `（${detail}）` : ''}`;
  }

  private writeFileChanges(plan: SetupPlan): void {
    this.write(
      `\n  ${this.style.bold(`文件变更（计划写入 ${plan.confirmation.writes.length} 个路径）`)}\n`,
    );
    if (plan.summary.files.length === 0) {
      this.write('    无新增或修改文件\n');
      return;
    }
    const moduleLabel = (id?: string): string =>
      id ? this.options.modules.find((m) => m.id === id)?.label ?? id : '';
    for (const change of plan.summary.files) {
      const mod = moduleLabel(change.module);
      this.write(
        `    ${padDisplay(actionLabel(change.action), 4)} ${displayPath(change.path, this.cfg, 300)}${
          mod ? `  ${this.style.dim(`(${mod})`)}` : ''
        }\n`,
      );
    }
  }

  private writeConfirm(plan: SetupPlan): void {
    const stage = this.stageInfo('confirm');
    this.write(
      `\n  ${this.style.accent(`${stage.order}/${this.options.stages.length}`)}  ${this.style.bold(stage.title)}\n\n`,
    );

    this.write(`  ${this.style.bold(`将整理 ${plan.selection.selected_count} 个会话`)}\n`);
    if (plan.targets.length === 0) {
      this.write('    未选择任何项目落点；仅安装宿主模块与用户设置。\n');
    }
    for (const target of plan.targets) {
      const heading = target.new_project
        ? `当前目录新项目 ${displayPath(target.root, this.cfg)}`
        : `${displayPath(target.root, this.cfg)}（${target.name}）`;
      this.write(`  ${this.style.dim('落点')}  ${heading}\n`);
      if (target.projects.length === 0) {
        this.write('    当前窗口内未发现项目/会话；无历史可整理，仅写入项目配置\n');
      }
      for (const p of target.projects) {
        const label = hostLabel(this.options, p.harness);
        const total = p.selected + p.skipped;
        const modeLabel =
          p.mode === 'incremental'
            ? '增量'
            : p.mode === 'cold'
              ? describeColdStart(this.options, plan.summary.cold_start)
              : '未启用';
        this.write(
          `    ${label} · ${p.name}  ${modeLabel} · ${total} 个候选 → 选中 ${p.selected} 个（跳过 ${p.skipped} 个）\n`,
        );
      }
      this.write(`    ${this.style.dim('写入位置')}  ${displayPath(target.memory_dir, this.cfg)}/\n`);
      this.write(`    ${this.style.dim('自动 Dreaming')}  ${target.dreaming_enabled ? '开启' : '关闭'}\n`);
      if (target.changes.length > 0) {
        const changeText = target.changes.map((c) => this.targetChangeText(target, c)).join('；');
        this.write(`    ${this.style.dim('落点变更')}  ${changeText}\n`);
      }
    }
    if (plan.targets.length === 1) {
      const target = plan.targets[0];
      if (target.new_project && target.projects.length === 0) {
        this.write(`  共 ${plan.selection.selected_count} 个会话，无历史；仅写入项目配置\n`);
      } else {
        this.write(`  共 ${plan.selection.selected_count} 个会话\n`);
      }
    } else if (plan.targets.length > 1) {
      this.write(`  共 ${plan.selection.selected_count} 个会话，分布写入 ${plan.targets.length} 个落点：\n`);
      for (const target of plan.targets) {
        this.write(`    ${displayPath(target.memory_dir, this.cfg)}/（选中 ${target.selected} 个）\n`);
      }
    } else {
      this.write(`  共 ${plan.selection.selected_count} 个会话，无项目落点写入。\n`);
    }

    this.write(`\n  ${this.style.bold('模型')}\n`);
    this.write(`    ${plan.provider.summary}\n`);
    this.write(
      `    ${this.style.dim('共享')}  ${plan.provider.shared_with_dreaming ? '生成与 Dreaming 共用同一配置' : '仅生成使用此配置'}\n`,
    );
    if (plan.provider.kind === 'api') {
      this.write(
        `    ${this.style.dim('API Key')}  环境变量 ${plan.provider.keyEnv ?? '—'}（${plan.provider.keyConfigured ? '已设置' : '未设置'}），只保存变量名\n`,
      );
    }
    if (plan.provider.data_sent.length > 0) {
      this.write(`    ${this.style.dim('将发送')}  ${plan.provider.data_sent.join('；')}\n`);
    }

    this.write(`\n  ${this.style.bold('授权范围')}\n`);
    for (const harness of plan.draft.sources) {
      this.write(
        `    ${hostLabel(this.options, harness)}：${moduleSummary(this.options, plan.draft.modules[harness])}\n`,
      );
    }
    this.write(
      `    Git 忽略：${
        plan.summary.ignore_git
          ? `将 ${this.options.git_ignore.rule} 加入各落点 .gitignore（仅 Git 项目；已存在不重复追加）`
          : '不改 Git 规则；已跟踪文件不会自动取消跟踪'
      }\n`,
    );
    this.write(
      `    ${this.style.dim(`计划写入 ${plan.confirmation.writes.length} 个路径，按 [v] 查看全部文件。`)}\n`,
    );

    this.write(`\n  ${this.style.bold('历史策略与新项目')}\n`);
    this.write(`    ${this.style.dim('历史策略')}  ${describeColdStart(this.options, plan.draft.coldStart)}\n`);
    const policy = this.options.new_project_policy.find((p) => p.value === plan.draft.autoEnable);
    this.write(
      `    ${this.style.dim('后续新项目')}  ${policy?.label ?? (plan.draft.autoEnable ? '自动启用' : '手动启用')}${
        policy?.description ? ` — ${policy.description}` : ''
      }\n`,
    );
    const pinnedOn = Object.entries(plan.draft.overrides).filter(([, value]) => value === 'on');
    if (pinnedOn.length > 0) {
      this.write(`    当前已选项目保持启用（${pinnedOn.length} 个）\n`);
    }

    this.write(`\n  ${this.style.bold('用量与耗时')}\n`);
    this.write(`    ${this.style.dim('规模')}  ${plan.usage.sessions} 个会话 · 预计 ${plan.usage.expected_batches} 个批次\n`);
    const est = plan.usage.estimate;
    if (est.known) {
      this.write(
        `    ${this.style.dim('估算')}  调用 ${est.calls ?? '未知'} 次 · 耗时 ${est.duration_ms ?? '未知'}ms · Token ${formatTokenPair(
          est.tokens_in,
          est.tokens_out,
        )}\n`,
      );
      this.write(`    ${this.style.dim('依据')}  ${est.basis}\n`);
    } else {
      this.write(`    ${this.style.dim('估算')}  ${est.basis || '用量未知'}\n`);
    }
    this.write(
      `    ${this.style.dim('Dreaming')}  ${plan.usage.dreaming.extra_steps.join('；')}${
        plan.usage.dreaming.shared_provider ? '（共享同一模型配置）' : ''
      }\n`,
    );
    this.write(`    ${this.style.dim('参考')}  ${formatUsageReference(plan.usage.reference)}\n`);
    this.write(`    ${this.style.dim('说明')}  ${plan.usage.note}\n`);

    const ignored: string[] = [];
    const unselectedHosts = this.options.hosts.filter((h) => !plan.draft.sources.includes(h.id));
    if (unselectedHosts.length > 0) {
      ignored.push(`未选来源宿主  ${unselectedHosts.map((h) => h.label).join('、')}（不读取会话、不安装模块）`);
    }
    const closedModules: string[] = [];
    for (const mod of this.options.modules) {
      for (const harness of plan.draft.sources) {
        if (!plan.draft.modules[harness]?.[mod.id]) {
          closedModules.push(`${hostLabel(this.options, harness)} / ${mod.label}：${mod.disabled_behavior}`);
        }
      }
    }
    if (closedModules.length > 0) ignored.push(`已关闭模块  ${closedModules.join('；')}`);
    const projectNames = new Map<string, string>();
    for (const src of plan.summary.per_source) {
      for (const p of src.projects) projectNames.set(p.sourceKey, `${hostLabel(this.options, src.harness)} / ${p.name}`);
    }
    const offOverrides = Object.entries(plan.draft.overrides)
      .filter(([, value]) => value === 'off')
      .map(([key]) => projectNames.get(key) ?? sourceLabel(key));
    if (offOverrides.length > 0) ignored.push(`已关闭项目  ${offOverrides.join('、')}`);
    if (!isGitProject(this.cfg.projectRoot)) {
      ignored.push(`Git 忽略  ${this.options.git_ignore.non_git_behavior}`);
    } else if (!plan.draft.ignoreGit) {
      ignored.push(`Git 忽略  ${this.options.git_ignore.disabled_behavior}`);
    }
    const skipCounts = countBy(plan.selection.skipped.map((s) => s.reason));
    if (skipCounts.length > 0) {
      const lines = skipCounts.map(([reason, count]) => {
        const examples = plan.selection.skipped
          .filter((s) => s.reason === reason)
          .slice(0, 3)
          .map((s) => `${sourceLabel(s.sourceKey)}/${s.sessionId}`);
        return `${describeSkipReason(reason)} ×${count}${examples.length ? `（如 ${examples.join('、')}）` : ''}`;
      });
      ignored.push(`跳过会话（共 ${plan.selection.skipped_count} 个）  ${lines.join('；')}`);
    }
    for (const warning of plan.warnings) {
      ignored.push(`警告  [${warning.code}] ${warning.message}`);
    }
    if (ignored.length > 0) {
      this.write(`\n  ${this.style.bold('不会处理 / 被忽略')}\n`);
      for (const item of ignored) this.write(`    · ${item}\n`);
    }

    this.write(`\n  ${this.style.dim('确认前未写入任何文件、未调用模型（计划模型调用 0 次）。')}\n`);
  }

  // ---------------------------------------------------------------- execute

  private startSpinner(label: string): { stop: () => void } {
    const canAnimate = this.io.lines === undefined && process.stdout.isTTY === true;
    if (!canAnimate) {
      this.write(`  ${this.style.accent('›')} ${label}…\n`);
      return { stop: () => {} };
    }
    const frames = ['◐', '◓', '◑', '◒'];
    let i = 0;
    const render = (): void => {
      this.write(`\r  ${this.style.accent(frames[i++ % frames.length])} ${label}…`);
    };
    render();
    const timer = setInterval(render, 120);
    timer.unref?.();
    return {
      stop: () => {
        clearInterval(timer);
        this.write('\r\x1b[2K');
      },
    };
  }

  private async stageExecute(): Promise<number> {
    if (!this.confirmedPlan) throw new Error('no confirmed plan');
    this.header('execute');
    const spinner = this.startSpinner('正在写入配置并整理所选会话');
    let result: SetupApplyResult;
    try {
      result = await applySetup(this.cfg, { plan: this.confirmedPlan, confirm: true });
    } finally {
      spinner.stop();
    }
    this.io.onApply?.(result);
    this.writeApplyResult(result);
    return result.ok ? 0 : 1;
  }

  private writeApplyResult(result: SetupApplyResult): void {
    const v = result.verification;
    const style = this.style;
    this.write(
      `\n  ${style.bold('执行结果')}  ${result.ok ? style.green('完成') : style.red('未完成')} · ${style.dim('验证状态')} ${verificationStateLabel(
        v.state,
      )}\n`,
    );
    if (result.error) this.write(`  ${glyph(style, 'fail')} [${result.error.code}] ${result.error.message}\n`);
    if (!result.ok) {
      for (const step of result.steps) {
        if (step.status !== 'failed' && step.status !== 'partial') continue;
        this.write(
          `  ${glyph(style, step.status === 'failed' ? 'fail' : 'warn')} ${STEP_LABELS[step.id] ?? step.id}：${
            step.error ?? step.detail
          }\n`,
        );
      }
    }

    const cw = v.config_writes;
    const configCount = cw.paths.length;
    const configTone: Tone = cw.status === 'failed' ? 'fail' : 'ok';
    const configText =
      cw.status === 'failed'
        ? `配置写入失败（${configCount} 个文件）`
        : cw.status === 'unchanged'
          ? '配置无变更'
          : `写入配置（${configCount} 个文件）`;
    this.write(`  ${glyph(style, configTone)} ${configText}\n`);

    const g = v.generation;
    const genTone: Tone =
      g.status === 'done'
        ? 'ok'
        : g.status === 'failed'
          ? 'fail'
          : g.status === 'skipped' || g.status === 'not_run'
            ? 'off'
            : 'warn';
    let genText: string;
    if (g.status === 'done') {
      genText = `整理会话（${g.processed}/${g.selected}） · ${g.duration_ms}ms · Token ${formatTokenPair(
        g.tokens_in,
        g.tokens_out,
      )}`;
    } else if (g.status === 'partial') {
      genText = `整理会话部分完成（${g.processed}/${g.selected}，失败 ${g.failed}）`;
    } else if (g.status === 'failed') {
      genText = `整理会话失败${g.reason ? `（${generationReasonLabel(g.reason)}）` : ''}`;
    } else if (g.status === 'empty') {
      genText = '整理会话：本次无有效内容';
    } else if (g.status === 'skipped') {
      genText = `整理会话：跳过（${generationReasonLabel(g.reason ?? 'skipped')}）`;
    } else {
      genText = '整理会话：未运行';
    }
    this.write(`  ${glyph(style, genTone)} ${genText}\n`);
    if (g.status === 'done' || g.status === 'partial') {
      this.write(
        `    ${style.dim('结果')}  新建 ${g.created} · 更新 ${g.updated} · 作废 ${g.invalidated} · LLM 调用 ${g.llm_calls} 次${
          g.failed ? ` · 失败 ${g.failed}` : ''
        }\n`,
      );
    }

    const t = v.tools;
    const toolTone: Tone = t.status === 'available' ? 'ok' : t.status === 'partial' ? 'warn' : 'fail';
    const toolHosts = t.hosts.filter((h) => h.selected).map((h) => h.label);
    const toolText =
      t.status === 'available'
        ? `工具可用（${toolHosts.join('、') || '无已选宿主'}）`
        : t.status === 'partial'
          ? '工具部分可用'
          : '工具不可用';
    this.write(`  ${glyph(style, toolTone)} ${toolText}\n`);
    for (const host of t.hosts) {
      if (!host.selected) continue;
      if (host.missing_modules.length > 0 || host.missing_files.length > 0) {
        this.write(
          `      ${host.label}  缺失模块：${host.missing_modules.join('、') || '无'} · 缺失文件：${host.missing_files.length}\n`,
        );
      } else if (!host.tool_available || !host.installed) {
        this.write(
          `      ${host.label}  ${host.tool_available ? '' : '工具不可用'}${host.installed ? '' : '未完整安装'}\n`,
        );
      }
    }

    if (v.host_trust.status === 'pending') {
      this.write(`  ${glyph(style, 'warn')} 等待宿主操作\n`);
      for (const step of v.host_trust.steps) {
        this.write(`      ${manualStepLine(step, style)}\n`);
      }
    }

    const r = v.retrieval;
    const retTone: Tone = r.status === 'available' ? 'ok' : r.status === 'empty' ? 'warn' : 'off';
    const retText =
      r.status === 'available'
        ? `检索验证：可检索（${r.active_items} 条有效）`
        : r.status === 'empty'
          ? '检索验证：暂无有效条目'
          : '检索验证：未运行';
    this.write(`  ${glyph(style, retTone)} ${retText}\n`);

    if (r.samples.length > 0) {
      this.write(`\n  ${style.bold('真实记忆样例')}\n`);
      for (const sample of r.samples) {
        this.write(`    · [${sample.page}] ${sample.title}\n`);
      }
    }
    if (r.suggested_question) {
      this.write(`  ${style.bold('核验建议')}：向 Agent 提问「${r.suggested_question}」\n`);
    }

    if (v.targets.length > 0) {
      this.write(`\n  ${style.bold('落点验证')}\n`);
      for (const target of v.targets) {
        const tg = target.generation;
        const tr = target.retrieval;
        const genPart =
          tg.status === 'done'
            ? `整理 ${tg.processed}/${tg.selected}`
            : `整理 ${generationReasonLabel(tg.status === 'skipped' ? tg.reason ?? 'skipped' : tg.status)}`;
        const retPart =
          tr.status === 'available'
            ? `检索 ${tr.active_items} 条`
            : `检索 ${tr.status === 'not_run' ? '未运行' : '暂无条目'}`;
        this.write(
          `    ${displayPath(target.root, this.cfg, 80)}${target.new_project ? '（新项目）' : ''}  ${genPart} · ${retPart} · 写入 ${
            target.config_writes.length
          } 个文件${target.error ? ` · ${style.red(`错误：${target.error}`)}` : ''}\n`,
        );
      }
    }

    const manualTexts = new Set(v.host_trust.steps.map((s) => s.instruction));
    const remainingSteps = v.next_steps.filter((step) => {
      if (manualTexts.has(step)) return false;
      if (r.suggested_question && step.includes(r.suggested_question)) return false;
      return true;
    });
    if (remainingSteps.length > 0) {
      this.write(`\n  ${style.bold('下一步：')}\n`);
      for (const step of remainingSteps) this.write(`    · ${step}\n`);
    }
    this.write(`\n  ${style.dim('之后运行 smarter-memory 查看状态。')}\n`);
  }
}

// ------------------------------------------------------------------ parsers

function parseHostSelection(
  raw: string,
  hosts: SetupOptions['hosts'],
): HarnessId[] | null {
  const tokens = raw
    .split(/[,，\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return null;
  const picked = new Set<HarnessId>();
  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      const idx = Number(token) - 1;
      if (idx < 0 || idx >= hosts.length) return null;
      picked.add(hosts[idx].id);
      continue;
    }
    const low = token.toLowerCase();
    const compact = low.replace(/\s+/g, '');
    const match = hosts.find(
      (h) =>
        h.id === low ||
        h.label.toLowerCase() === low ||
        h.label.toLowerCase().replace(/\s+/g, '') === compact,
    );
    if (!match) return null;
    picked.add(match.id);
  }
  return hosts.filter((h) => picked.has(h.id)).map((h) => h.id);
}

function parseIndexList(raw: string, max: number): number[] | null {
  const tokens = raw
    .split(/[,，\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return null;
  const out: number[] = [];
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) return null;
    const n = Number(token);
    if (n < 1 || n > max) return null;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

function parseProviderChoice(
  raw: string,
  providers: SetupOptions['providers'],
): SetupOptions['providers'][number] | null {
  const low = raw.toLowerCase();
  if (/^\d+$/.test(raw)) {
    const idx = Number(raw) - 1;
    return idx >= 0 && idx < providers.length ? providers[idx] : null;
  }
  const compact = low.replace(/\s+/g, '');
  return (
    providers.find(
      (p) =>
        p.kind === low ||
        p.label.toLowerCase() === low ||
        p.label.toLowerCase().replace(/\s+/g, '') === compact,
    ) ?? null
  );
}

function parseColdStartMode(
  raw: string,
  modes: SetupOptions['cold_start']['modes'],
): ColdStartRule['mode'] | null {
  if (/^\d+$/.test(raw)) {
    const idx = Number(raw) - 1;
    return idx >= 0 && idx < modes.length ? modes[idx].mode : null;
  }
  const low = raw.toLowerCase();
  const compact = low.replace(/\s+/g, '');
  const match = modes.find(
    (m) =>
      m.mode === low ||
      m.label.toLowerCase() === low ||
      m.label.toLowerCase().replace(/\s+/g, '') === compact,
  );
  return match ? match.mode : null;
}

function parsePolicyChoice(
  raw: string,
  policies: SetupOptions['new_project_policy'],
): boolean | null {
  if (/^\d+$/.test(raw)) {
    const idx = Number(raw) - 1;
    return idx >= 0 && idx < policies.length ? policies[idx].value : null;
  }
  const low = raw.toLowerCase();
  if (['auto', '自动', '自动启用', 'true', 'y', 'yes', 'on'].includes(low)) return true;
  if (['manual', '手动', '手动启用', 'false', 'n', 'no', 'off'].includes(low)) return false;
  const compact = low.replace(/\s+/g, '');
  const match = policies.find(
    (p) => p.label.toLowerCase() === low || p.label.toLowerCase().replace(/\s+/g, '') === compact,
  );
  return match ? match.value : null;
}

// ------------------------------------------------------------------ public entry

export async function runSetupTerminal(io: SetupIO): Promise<number> {
  const cfg = io.cfg;
  const write = io.write ?? ((text: string) => process.stdout.write(text));
  const writeErr = io.writeErr ?? write;
  const options = buildSetupOptions(cfg);
  const initialInspect = inspectSetup(cfg);

  if (io.json) {
    const payload = isNewProject(initialInspect)
      ? {
          setup_state: initialInspect.setup_state,
          noninteractive: true,
          interactive_required: true,
          stages: options.stages,
          hosts: options.hosts,
          modules: options.modules,
          message: '交互式引导需要 TTY；非交互环境请使用 setup options|inspect|check|plan|trial|apply --json。',
        }
      : initialInspect;
    write(JSON.stringify(payload, null, 2) + '\n');
    return 0;
  }

  const interactive = resolveInteractive(io);
  const style = createTerminalStyle(resolveColor(io, interactive));
  if (!interactive) {
    if (isNewProject(initialInspect)) renderGuide(options, write, style);
    else await renderOverview(cfg, write, initialInspect, style);
    return 0;
  }

  const entry = io.entry ?? 'bare';
  if (entry === 'bare' && !isNewProject(initialInspect)) {
    await renderOverview(cfg, write, initialInspect, style);
    return 0;
  }

  const driver =
    io.lines !== undefined ? createScriptedDriver(io, write) : createTtyDriver(io);
  try {
    const session = new TerminalSession(io, cfg, options, write, driver, initialInspect.draft, style);
    return await session.run();
  } catch (err) {
    if (err instanceof TerminalCancel) {
      write(`${err.message}\n`);
      return 0;
    }
    if (err instanceof SetupError) {
      writeErr(`error: ${err.message}\n`);
      return err.code === 'INVALID_INPUT' || err.code === 'INVALID_DRAFT' ? 2 : 1;
    }
    writeErr(`error: ${String((err as { message?: unknown })?.message ?? err)}\n`);
    return 1;
  } finally {
    driver.close();
  }
}
