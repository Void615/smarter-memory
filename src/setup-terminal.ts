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
  SetupTrialResult,
} from './protocol';
import { formatTokenPair } from './usage';
import type { ColdStartRule, HarnessModules, Provider, SetupDraft } from './types';
import { iso } from './util';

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

function fmtTime(ms: number): string {
  if (!ms) return '—';
  try {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  } catch {
    return '—';
  }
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

function writeManualSteps(write: (text: string) => void, title: string, steps: Array<{ harness: HarnessId; action: string; instruction: string }>): void {
  if (steps.length === 0) {
    write(`${title}：无\n`);
    return;
  }
  write(`${title}：\n`);
  for (const step of steps) {
    write(`  - [${HOST_LABELS[step.harness]}] ${step.action} — ${step.instruction}\n`);
  }
}

function renderGuide(options: SetupOptions, write: (text: string) => void): void {
  write('Smarter Memory 尚未接入当前项目。\n');
  write('在交互终端运行 smarter-memory 会依次完成以下步骤；确认前不写文件、不调用模型，可随时取消：\n');
  for (const stage of options.stages) {
    write(`  ${stage.order}. ${stage.title} — ${stage.description}\n`);
  }
  write('当前不是交互终端：未读取输入、未写入文件、未调用模型。\n');
  write('非交互环境可使用机器接口：\n');
  write('  smarter-memory setup options --json\n');
  write('  smarter-memory setup inspect --json\n');
  write('  smarter-memory setup check --json\n');
  write('  smarter-memory setup plan --json < draft.json\n');
  write('  smarter-memory setup trial --json < input.json\n');
  write('  smarter-memory setup apply --json < confirmed-plan.json\n');
  write('修改已有配置：在交互终端运行 smarter-memory setup（不重做已启用来源的冷启）。\n');
}

// ------------------------------------------------------------------ daily overview

async function renderOverview(
  cfg: AppConfig,
  write: (text: string) => void,
  inspect: SetupInspect,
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
  const flags: string[] = [];
  if (failed) flags.push('失败/需修复');
  if (pendingTrust) flags.push('待宿主信任/重载');
  if (unverified) flags.push('未验证');
  if (!failed && !pendingTrust && !unverified) flags.push('空闲正常');

  write(`Smarter Memory 概览 — ${inspect.project.name} (${inspect.project.project_key}) → ${inspect.project.target_root}\n`);
  write(`状态：${flags.join(' · ')}\n`);
  if (failed) {
    const issues: string[] = [];
    if (!settingsValid) issues.push(`用户设置无效：${inspect.settings.error ?? inspect.settings.path}`);
    if (!configValid) issues.push(`项目配置无效：${status.config.error ?? status.config.path}`);
    if (providerMissingOrInvalid) issues.push(`模型配置：${provider.summary}${provider.error ? ` — ${provider.error}` : ''}`);
    else if (check && !check.provider.local.ok) issues.push(`模型本机检查未通过：${check.provider.local.detail}`);
    if (lastJob && (lastJob.status === 'failed' || lastJob.status === 'partial')) {
      issues.push(`最近整理 ${lastJob.status}${lastJob.error ? `：${lastJob.error}` : ''}`);
    }
    if (metrics.job_errors > 0) issues.push(`任务错误计数=${metrics.job_errors}`);
    for (const b of check?.blockers ?? []) {
      if (!issues.some((i) => i.includes(b.message))) issues.push(`[${b.code}] ${b.message}`);
    }
    if (inspect.setup_state === 'legacy_install') {
      issues.unshift('检测到已有安装但尚无用户级设置；请运行 smarter-memory setup 完成来源与模型配置');
    }
    for (const issue of issues) write(`  - ${issue}\n`);
    if (failedJobs.length > 0) {
      write(`  近期失败/部分失败任务：${failedJobs.length} 条（详情：smarter-memory setup inspect --json）\n`);
    }
  }
  if (unverified && !failed) {
    write(
      `  - 尚无真实整理或模型调用记录（LLM 调用=${metrics.llm_calls}，hooks=${metrics.hooks}）；hooks 计数不代表模型或整理已验证。\n`,
    );
  }

  write('\n宿主与来源\n');
  for (const agent of inspect.agents) {
    if (!agent.selected) {
      write(`  ${agent.label}：未选为来源${agent.detected ? '' : '（未检测到）'}\n`);
      continue;
    }
    const r = agent.readiness;
    const modState = r.installed
      ? '模块已安装'
      : `待安装模块=[${r.missing_modules.join(',') || '无'}] 缺失文件=${r.missing_files.length}`;
    const trust = r.trust === 'pending' ? ' · 待宿主信任' : '';
    write(
      `  ${agent.label}：${r.detected ? '已检测到' : '未检测到'} · ${modState}${trust} · 项目 ${agent.counts.projects} · 会话 ${agent.counts.sessions}（已处理 ${agent.counts.processed} / 待处理 ${agent.counts.pending}）\n`,
    );
    for (const p of agent.projects) {
      write(
        `    - ${p.name}：${p.enabled ? '启用' : '已关闭'} · ${p.activation} · 历史${p.history_applied ? '已应用' : '未应用'} · 会话 ${p.counts.total}（已处理 ${p.counts.processed} / 待处理 ${p.counts.pending}）\n`,
      );
    }
  }
  if (inspect.agents.every((a) => !a.selected)) {
    write('  未选择任何来源宿主；运行 smarter-memory setup 完成接入。\n');
  }

  write('\n模型\n');
  write(`  ${provider.summary}（来源：${provider.source}）${provider.error ? ` — ${provider.error}` : ''}\n`);
  if (provider.kind === 'api') {
    write(
      `  API Key：环境变量 ${provider.keyEnv ?? '—'}（${provider.keyConfigured ? '已配置' : '未配置'}）；只保存变量名，不保存密钥值\n`,
    );
  }
  if (check) {
    write(`  本机检查：${check.provider.local.ok ? '通过' : '未通过'} — ${check.provider.local.detail}\n`);
  } else {
    write('  本机检查：未检查\n');
  }
  write(`  共享：${check?.provider.shared_with_dreaming === false ? '仅生成使用此配置' : '生成与 Dreaming 共用同一配置'}\n`);
  write(
    `  连通性：${metrics.llm_calls > 0 ? `已实际调用 ${metrics.llm_calls} 次` : '未验证（尚无真实模型调用；试用需单独确认）'}\n`,
  );

  write('\n最近整理\n');
  if (!lastJob) {
    write('  暂无真实整理记录（尚未执行生成或历史被跳过）。\n');
  } else {
    write(
      `  #${lastJob.id} ${lastJob.kind}/${lastJob.status}${lastJob.trigger ? ` · trigger=${lastJob.trigger}` : ''} · 时间 ${iso(lastJob.created_at)} · 耗时 ${lastJob.duration_ms}ms\n`,
    );
    write(
      `  会话：选中=${lastJob.sessions_selected ?? '—'} 已处理=${lastJob.sessions_processed ?? '—'} 失败=${lastJob.sessions_failed ?? '—'} 跳过=${lastJob.skipped.length}\n`,
    );
    if (lastJob.totals) {
      write(
        `  结果：创建=${lastJob.totals.created} 更新=${lastJob.totals.updated} 作废=${lastJob.totals.invalidated} · LLM 调用=${lastJob.totals.llm_calls} · Token=${formatTokenPair(lastJob.usage?.tokens_in, lastJob.usage?.tokens_out)}\n`,
      );
    } else {
      write(
        `  Token=${formatTokenPair(lastJob.usage?.tokens_in, lastJob.usage?.tokens_out)} · LLM 调用=${lastJob.usage?.llm_calls ?? '未知'}\n`,
      );
    }
    if (lastJob.error) write(`  错误：${lastJob.error}\n`);
    if (lastJob.skipped.length > 0) {
      const reasons = countBy(lastJob.skipped.map((s) => s.reason));
      write(`  跳过原因：${reasons.map(([r, n]) => `${describeSkipReason(r)}×${n}`).join('；')}\n`);
    }
    if (lastJob.summary) write(`  摘要：${lastJob.summary}\n`);
    if (failedJobs.length > 1) write(`  近期失败/部分失败任务：${failedJobs.length} 条\n`);
  }

  write('\n记忆\n');
  write(
    `  条目：active ${status.totals.active} · invalidated ${status.totals.invalidated} · revisions ${status.totals.revisions}\n`,
  );
  if (status.pages.length > 0) {
    write(
      `  页面：${status.pages.map((p) => `${p.page}=${p.active}${p.invalidated ? `(作废${p.invalidated})` : ''}`).join('，')}\n`,
    );
  }
  const dream = status.dream;
  write(
    `  Dreaming：自动=${dream.auto_enabled ? '开' : '关'} · MEMORY.md=${dream.memory_md_exists ? '已生成' : '未生成'} · wiki=${dream.wiki_pages.length} 篇${dream.last_run_at ? ` · 最近 ${dream.last_run_at}` : ''}\n`,
  );
  if (dream.last_summary) write(`  最近整合：${dream.last_summary}\n`);

  write('\n计量\n');
  write(
    `  LLM 调用=${metrics.llm_calls} · Token=${formatTokenPair(metrics.llm_tokens_in, metrics.llm_tokens_out)} · hooks=${metrics.hooks}（命中=${metrics.hook_hits}） · searches=${metrics.searches} · deposits=${metrics.deposits} · 跳过=${metrics.deposit_skipped} · 任务错误=${metrics.job_errors} · mutations=${metrics.mutations}\n`,
  );

  write('\n待处理与修复入口\n');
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
    todos.push(`选择或修复模型配置（当前：${provider.summary}${provider.error ? ` — ${provider.error}` : ''}）；运行 smarter-memory setup`);
  } else if (check && !check.provider.local.ok) {
    todos.push(`模型本机检查未通过：${check.provider.local.detail}；修复后重试或运行 smarter-memory setup`);
  } else if (check?.provider.needs_trial_request && metrics.llm_calls === 0) {
    todos.push('模型连通性尚未验证：可在 smarter-memory setup 中选择「先试试」（需明确同意后执行一次提取）');
  }
  for (const step of check?.manual_steps ?? []) {
    todos.push(`[${HOST_LABELS[step.harness]}] ${step.action} — ${step.instruction}`);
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
    write('  当前无阻塞项；空闲 daemon 无需处理。\n');
  } else {
    for (const todo of todos) write(`  - ${todo}\n`);
  }
  const warningCodes = new Set<string>();
  for (const warning of [...inspect.warnings, ...(check?.warnings ?? [])]) {
    if (warning.severity !== 'warning' || warningCodes.has(warning.code)) continue;
    warningCodes.add(warning.code);
    write(`  警告 [${warning.code}] ${warning.message}\n`);
  }
  write(
    '  入口：smarter-memory setup（重新配置，不重做已启用来源冷启） · smarter-memory doctor（体检） · smarter-memory setup inspect --json（状态/历史/失败详情） · smarter-memory status（daemon 与页目录）\n',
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
    this.write(`\n[${stage.order}/${this.options.stages.length}] ${stage.title}\n${stage.description}\n`);
  }

  private async ask(prompt: string): Promise<string> {
    const answer = await this.driver.ask(prompt);
    if (answer === null) throw new TerminalCancel();
    return answer.trim();
  }

  private async askBool(question: string, def: boolean, defaultWord?: string): Promise<boolean> {
    const word = defaultWord ?? (def ? '是' : '否');
    for (;;) {
      const raw = (await this.ask(`${question} [${def ? 'Y/n' : 'y/N'}]（Enter=默认${word}）：`)).toLowerCase();
      if (raw === '') return def;
      if (['y', 'yes', '是', '1', '开', '开启', 'on'].includes(raw)) return true;
      if (['n', 'no', '否', '0', '关', '关闭', 'off'].includes(raw)) return false;
      this.write('请输入 y 或 n（直接回车使用默认值）。\n');
    }
  }

  private cancel(): never {
    throw new TerminalCancel();
  }

  private isQuit(raw: string): boolean {
    return ['q', 'quit', 'exit', '退出', '取消', 'cancel'].includes(raw.toLowerCase());
  }

  private async stageUnderstand(): Promise<'continue' | 'trial'> {
    this.header('understand');
    this.write('Smarter Memory 会把项目里的约定、避坑与进展按页整理成长期记忆，供 Codex、Claude Code 和 Antigravity 共用。\n');
    this.write('记忆保存在本地；生成与 Dreaming 会读取所选会话并调用所选模型，可能产生额度消耗。确认前不会写入文件或调用模型，中途可随时取消。\n');
    for (;;) {
      const raw = (await this.ask('请选择 [Enter=继续, t=先试试, q=退出]：')).toLowerCase();
      if (raw === '' || raw === 'c' || raw === 'continue' || raw === '继续' || raw === '1') return 'continue';
      if (['t', 'trial', 'try', '先试试', '试试', '2'].includes(raw)) return 'trial';
      if (['q', 'quit', 'exit', '退出', '取消', 'cancel', '3'].includes(raw)) this.cancel();
      this.write('无法识别，请输入 Enter、t 或 q。\n');
    }
  }

  private async stageSources(): Promise<void> {
    this.header('sources');
    const hosts = this.options.hosts;
    const detected = new Map(inspectSetup(this.cfg).agents.map((a) => [a.harness, a.detected]));
    this.write('可选择的来源宿主：\n');
    hosts.forEach((h, i) => {
      this.write(
        `  ${i + 1}. ${h.label}（${h.id}）${detected.get(h.id) ? ' · 已检测到' : ' · 未检测到'} — ${h.description}\n`,
      );
    });
    let chosen: HarnessId[];
    for (;;) {
      const current = this.draft.sources;
      const prompt = `选择来源宿主（输入编号或 id，逗号分隔${current.length ? `；Enter=保持当前 [${current.join(',')}]` : ''}；q=退出）：`;
      const raw = await this.ask(prompt);
      if (this.isQuit(raw)) this.cancel();
      if (raw === '') {
        if (current.length > 0) {
          chosen = [...current];
          break;
        }
        this.write('至少选择一个来源宿主。\n');
        continue;
      }
      const parsed = parseHostSelection(raw, hosts);
      if (!parsed || parsed.length === 0) {
        this.write(`无法识别来源选择：${raw}。请输入编号或 id，例如 1 或 codex,claude。\n`);
        continue;
      }
      chosen = parsed;
      break;
    }
    this.draft.sources = chosen;

    for (;;) {
      const view = inspectSetup(this.cfg, { draft: cloneDraft(this.draft) });
      const selectedAgents = view.agents.filter((a) => a.selected);
      const projectRows = selectedAgents.flatMap((agent) =>
        agent.projects.map((project) => ({ harness: agent.harness, project })),
      );
      this.write('来源与项目：\n');
      for (const agent of selectedAgents) {
        this.write(
          `  ${agent.label}${agent.detected ? '' : '（未检测到）'}：${agent.counts.projects} 个项目，${agent.counts.sessions} 个会话（已处理 ${agent.counts.processed} / 待处理 ${agent.counts.pending}）\n`,
        );
        if (agent.projects.length === 0) {
          this.write('    （当前窗口内无项目/会话）\n');
          continue;
        }
        for (const p of agent.projects) {
          this.write(
            `    - ${p.name}（${p.sourceKey}）→ ${p.root}/.smemory/${p.target_root ? '（当前目录）' : ''} · ${p.enabled ? '启用' : '已关闭'} · ${p.activation} · 历史${p.history_applied ? '已应用' : '未应用'} · 会话 ${p.counts.total}（已处理 ${p.counts.processed} / 待处理 ${p.counts.pending}）\n`,
          );
          const shown = p.sessions.slice(0, 5);
          for (const s of shown) {
            this.write(
              `        ${s.sessionId} · ${s.status}${s.reason ? `(${s.reason})` : ''} · 最近活动 ${fmtTime(s.lastActiveMs)}\n`,
            );
          }
          if (p.sessions.length > shown.length) {
            this.write(`        … 另有 ${p.sessions.length - shown.length} 个会话\n`);
          }
        }
      }
      if (projectRows.length === 0) {
        this.write('当前窗口内未发现所选来源的项目/会话；仍可继续配置新项目。\n');
        break;
      }
      this.write('项目列表（按需调整，直接回车使用当前选择）：\n');
      projectRows.forEach((row, i) => {
        const p = row.project;
        this.write(
          `  ${i + 1}. ${sourceLabel(p.sourceKey)} · ${p.name} → ${p.root}/.smemory/ · ${p.enabled ? '启用' : '已关闭'} · ${p.activation}\n`,
        );
      });
      const raw = await this.ask('项目启停调整（Enter=继续；输入编号切换启用/关闭，逗号分隔；q=退出）：');
      if (this.isQuit(raw)) this.cancel();
      if (raw === '') break;
      const nums = parseIndexList(raw, projectRows.length);
      if (!nums) {
        this.write('无法识别的项目编号，请输入逗号分隔的数字或直接回车继续。\n');
        continue;
      }
      const overrides = { ...this.draft.overrides };
      for (const idx of nums) {
        const row = projectRows[idx - 1];
        overrides[row.project.sourceKey] = row.project.enabled ? 'off' : 'on';
      }
      this.draft.overrides = overrides;
      this.write('已更新项目启停选择。\n');
    }
  }

  private async stageProvider(): Promise<void> {
    this.header('provider');
    const providers = this.options.providers;
    this.write('可选模型配置：\n');
    providers.forEach((p, i) => {
      this.write(
        `  ${i + 1}. ${p.label}（${p.kind}） — ${p.description}${p.fields.length ? `；字段：${p.fields.join(', ')}` : ''}\n`,
      );
    });
    for (;;) {
      const current = this.draft.provider;
      let currentSummary = '';
      if (current) {
        const info = inspectSetup(this.cfg, { draft: cloneDraft(this.draft) }).provider;
        currentSummary = info.summary;
      }
      const raw = await this.ask(
        `选择模型 [1-${providers.length}；Enter=保持当前${current ? `（${currentSummary}）` : ''}；q=退出]：`,
      );
      if (this.isQuit(raw)) this.cancel();
      let provider: Provider;
      if (raw === '') {
        if (!current) {
          this.write('尚未选择模型；缺模型不能进入授权和执行。请输入编号，或按 q 退出。\n');
          continue;
        }
        provider = current;
      } else {
        const picked = parseProviderChoice(raw, providers);
        if (!picked) {
          this.write(`无法识别的模型选项：${raw}。请输入 1-${providers.length} 或 kind。\n`);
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
    const baseUrl = await this.askValue(
      `Base URL（OpenAI Compatible，例如 https://api.example.com/v1${existing ? `；Enter=保持 ${existing.baseUrl}` : ''}）：`,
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
      `Model（模型名${existing ? `；Enter=保持 ${existing.model}` : ''}）：`,
      existing?.model,
      (v) => (v.trim() ? null : 'Model 不能为空。'),
      '请输入模型名。',
    );
    const keyEnv = await this.askValue(
      `API Key 环境变量名（只保存变量名，不保存密钥${existing ? `；Enter=保持 ${existing.keyEnv}` : '，例如 OPENAI_API_KEY'}）：`,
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
      const raw = await this.ask(question);
      const value = raw === '' ? (fallback ?? '') : raw;
      if (!value) {
        this.write(`${emptyMessage}\n`);
        continue;
      }
      const error = validate(value);
      if (error) {
        this.write(`${error}\n`);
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
      this.write(
        `\n模型检查未通过：${check.provider.error ?? check.provider.local.detail ?? blocker?.message ?? 'unknown'}\n`,
      );
      if (provider.kind === 'api') {
        this.writeApiKeyGuidance(provider.keyEnv, Boolean(check.provider.keyConfigured));
      }
      const action = (await this.ask('重试本配置 [Enter=r]、更换模型 [c]、退出 [q]：')).toLowerCase();
      if (['', 'r', 'retry', '重试'].includes(action)) continue;
      if (['c', 'change', '更换', '返回'].includes(action)) return null;
      if (['q', 'quit', 'exit', '退出', '取消', 'cancel'].includes(action)) this.cancel();
      this.write('无法识别，请输入 Enter、c 或 q。\n');
    }
  }

  private writeApiKeyGuidance(keyEnv: string, configured: boolean): void {
    this.write('API Key 配置指引：\n');
    this.write(`  配置中只保存环境变量名 ${keyEnv}，不保存密钥值，也不需要把密钥粘贴到对话中。\n`);
    this.write('  请在本机 shell 中设置：\n');
    this.write(`    export ${keyEnv}=<你的 API Key>\n`);
    this.write(`  当前环境变量 ${keyEnv}：${configured ? '已配置' : '未配置'}\n`);
  }

  private writeProviderPassed(check: SetupCheck): void {
    this.write(`\n模型：${check.provider.summary}\n`);
    this.write(
      `配置来源：${check.provider.source === 'draft' ? '本次选择' : check.provider.source === 'settings' ? '已有用户设置' : check.provider.source}\n`,
    );
    this.write(`本机检查：通过 — ${check.provider.local.detail}\n`);
    this.write(
      `共享：${check.provider.shared_with_dreaming ? '生成与 Dreaming 共用同一配置' : '仅生成使用此配置'}\n`,
    );
    if (check.provider.kind === 'api') {
      this.write(
        `API Key：仅使用环境变量 ${check.provider.keyEnv ?? '—'}（${check.provider.keyConfigured ? '已配置' : '未配置'}），不保存密钥值\n`,
      );
    }
    if (check.provider.data_sent.length > 0) {
      this.write('将发送的数据：\n');
      for (const item of check.provider.data_sent) this.write(`  - ${item}\n`);
    }
    if (check.provider.needs_trial_request) {
      this.write('连通性：本机配置通过但尚未实际调用模型；试用或正式生成前会单独征得同意，不会自动请求。\n');
    }
  }

  private async stageTrial(): Promise<'authorization' | 'sources' | 'retry'> {
    this.write('\n[试用] 先试试：单次提取\n');
    const plan = await planSetup(this.cfg, { draft: cloneDraft(this.draft) });
    const candidates = plan.selection.selected;
    if (candidates.length === 0) {
      this.write(
        '当前选择下没有可试用的有效会话（不会自动扩大范围或替换为其他历史）；返回选择来源页。\n',
      );
      return 'sources';
    }
    if (!plan.provider.configured || !plan.provider.local.ok) {
      this.write(
        `当前模型配置不可用于试用：${plan.provider.error ?? plan.provider.local.detail ?? plan.provider.summary}\n`,
      );
      return 'sources';
    }
    this.write(
      `将使用 <${plan.provider.summary}> 对所选单个会话做一次提取；将发送：${plan.provider.data_sent.join('；')}\n`,
    );
    this.write('仅发起 1 次 deposit_extract 请求；不运行冲突消解与 Dreaming，不改宿主配置，不写正式进度。\n');
    for (;;) {
      this.write('可试用的会话（来自当前选择，按最近活动）：\n');
      candidates.forEach((s, i) => {
        this.write(`  ${i + 1}. [${sourceLabel(s.sourceKey)}] ${s.sessionId} · 最近活动 ${fmtTime(s.lastActiveMs)}\n`);
      });
      let selected = candidates[0];
      for (;;) {
        const raw = await this.ask(`选择要试用的会话 [1-${candidates.length}；Enter=1；q=退出]：`);
        if (this.isQuit(raw)) this.cancel();
        if (raw === '') break;
        const num = /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (Number.isInteger(num) && num >= 1 && num <= candidates.length) {
          selected = candidates[num - 1];
          break;
        }
        this.write(`无法识别的会话编号：${raw}。请输入 1-${candidates.length}。\n`);
      }
      const consent = await this.askBool(
        `确认执行一次试用提取？将向 ${plan.provider.summary} 发送该会话内容并可能消耗额度`,
        false,
      );
      if (!consent) {
        this.write('未执行试用提取（未调用模型、未写入任何文件）。\n');
        const retry = (await this.ask('重新选择会话 [Enter]、退出 [q]：')).toLowerCase();
        if (this.isQuit(retry)) this.cancel();
        if (retry === '') continue;
        this.write('无法识别，请输入 Enter 或 q。\n');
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
        const next = (await this.ask('继续正式接入 [Enter]、再试一次 [t]、退出 [q]：')).toLowerCase();
        if (next === '' || next === 'c' || next === 'continue' || next === '继续' || next === '1') return 'authorization';
        if (['t', 'trial', 'try', '再试', '再试一次', '2'].includes(next)) return 'retry';
        if (['q', 'quit', 'exit', '退出', '取消', 'cancel', '3'].includes(next)) this.cancel();
        this.write('无法识别，请输入 Enter、t 或 q。\n');
      }
    }
  }

  private writeTrialResult(result: SetupTrialResult): void {
    this.write(`\n试用结果：${result.status}（${result.ok ? '完成' : '失败'}）\n`);
    this.write(`会话：${result.session.sessionId}（${sourceLabel(result.session.sourceKey)}）\n`);
    this.write(
      `调用：${result.call_count} 次${result.calls.length ? ` [${result.calls.join(', ')}]` : ''} · 耗时 ${result.duration_ms}ms · Token 输入/输出 ${formatTokenPair(result.tokens_in, result.tokens_out)}\n`,
    );
    if (!result.usage_known || result.tokens_in === null || result.tokens_out === null) {
      this.write('模型未返回完整 usage：缺失项显示为「未知」，不按 0 计。\n');
    }
    if (result.error) this.write(`错误：${result.error}\n`);
    if (result.note) this.write(`说明：${result.note}\n`);
    if (result.items.length === 0) {
      this.write('样例条目：无\n');
    } else {
      this.write(`样例条目：${result.items.length} 个（仅预览，未写入正式库，未运行 Dreaming/冲突消解）\n`);
      result.items.forEach((item, i) => {
        this.write(
          `  ${i + 1}. [${item.page}] ${item.op}${item.title ? ` ${item.title}` : ''}${item.reason ? ` — ${item.reason}` : ''}\n`,
        );
        if (item.fields) {
          for (const [key, value] of Object.entries(item.fields)) {
            const clipped = value.length > 120 ? `${value.slice(0, 120)}…` : value;
            this.write(`      ${key}: ${clipped}\n`);
          }
        }
      });
    }
    this.write(
      `写入：${result.writes.length === 0 ? '无（未改宿主/项目配置，未写正式进度）' : result.writes.join(', ')} · Dreaming 调用：${result.dreaming_calls}\n`,
    );
  }

  private async stageAuthorization(): Promise<void> {
    this.header('authorization');
    const selectedHosts = this.draft.sources;
    for (const mod of this.options.modules) {
      const values = selectedHosts.map((h) => Boolean(this.draft.modules[h]?.[mod.id] ?? mod.default));
      const current =
        selectedHosts.length > 0 && values.every((v) => v === values[0]) ? values[0] : mod.default;
      this.write(`\n${mod.label}（${mod.id}）\n`);
      this.write(`  作用：${mod.description}\n`);
      this.write(`  开启后：${mod.impact}\n`);
      this.write(`  关闭后：${mod.disabled_behavior}\n`);
      const files = selectedHosts.flatMap((h) =>
        (mod.host_files[h] ?? []).map((p) => `${hostLabel(this.options, h)}: ${p}`),
      );
      if (files.length > 0) {
        this.write(`  落盘位置：\n${files.map((f) => `    ${f}`).join('\n')}\n`);
      }
      const setHost = (h: HarnessId, enabled: boolean): void => {
        this.draft.modules[h] = { ...this.draft.modules[h], [mod.id]: enabled } as HarnessModules;
      };
      if (selectedHosts.length <= 1) {
        const enabled = await this.askBool(`启用「${mod.label}」`, current, current ? '开启' : '关闭');
        for (const h of selectedHosts) setHost(h, enabled);
        continue;
      }
      const currentText = selectedHosts
        .map((h, i) => `${hostLabel(this.options, h)}=${values[i] ? '开' : '关'}`)
        .join('，');
      this.write(`  当前：${currentText}\n`);
      for (;;) {
        const raw = (
          await this.ask(
            `启用「${mod.label}」？[Enter=保持当前，y=全部开启，n=全部关闭，e=按宿主分别设置]：`,
          )
        ).toLowerCase();
        if (raw === '') {
          selectedHosts.forEach((h, i) => setHost(h, values[i]));
          break;
        }
        if (['y', 'yes', '是', '1', '开', '开启', 'on', 'all'].includes(raw)) {
          for (const h of selectedHosts) setHost(h, true);
          break;
        }
        if (['n', 'no', '否', '0', '关', '关闭', 'off', 'none'].includes(raw)) {
          for (const h of selectedHosts) setHost(h, false);
          break;
        }
        if (['e', 'edit', 'custom', '按宿主', '分别', '按宿主选择'].includes(raw)) {
          for (let i = 0; i < selectedHosts.length; i++) {
            const h = selectedHosts[i];
            const enabled = await this.askBool(
              `  ${hostLabel(this.options, h)} 启用「${mod.label}」`,
              values[i],
              values[i] ? '开启' : '关闭',
            );
            setHost(h, enabled);
          }
          break;
        }
        this.write('无法识别，请输入 Enter、y、n 或 e。\n');
      }
    }

    const git = this.options.git_ignore;
    if (!isGitProject(this.cfg.projectRoot)) {
      this.write(`\nGit 忽略：${git.non_git_behavior}（规则 ${git.rule}；关闭后：${git.disabled_behavior}）\n`);
    } else {
      this.write(
        `\nGit 忽略：是否将 ${git.rule} 加入 .gitignore？（默认${git.default ? '是' : '否'}；关闭后：${git.disabled_behavior}）\n`,
      );
      this.draft.ignoreGit = await this.askBool(
        `将 ${git.rule} 加入项目 .gitignore`,
        this.draft.ignoreGit,
        this.draft.ignoreGit ? '是' : '否',
      );
    }

    this.write(
      `\n授权摘要（所选宿主）：${selectedHosts
        .map((h) => `${hostLabel(this.options, h)}: ${moduleSummary(this.options, this.draft.modules[h])}`)
        .join('；')}\n`,
    );
    const check = await checkSetup(this.cfg, { draft: cloneDraft(this.draft) });
    writeManualSteps(this.write, '宿主要求的信任/重载步骤（执行后列出）', check.manual_steps);
  }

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
    this.write('历史整理策略（对所选来源统一应用）：\n');
    modes.forEach((m, i) => {
      this.write(
        `  ${i + 1}. ${m.label}（${m.mode}） — ${m.description}${m.default_limit ? `（默认 ${m.default_limit} 个）` : ''}\n`,
      );
    });
    let mode = this.draft.coldStart.mode;
    for (;;) {
      const currentMode = modes.find((m) => m.mode === mode) ?? modes[0];
      const raw = await this.ask(
        `选择历史策略 [1-${modes.length}；Enter=保持当前 ${currentMode.label}（${currentMode.mode}）]：`,
      );
      if (raw === '') break;
      const parsed = parseColdStartMode(raw, modes);
      if (parsed) {
        mode = parsed;
        break;
      }
      this.write(`无法识别的历史策略：${raw}。请输入 1-${modes.length}。\n`);
    }
    let limit = this.draft.coldStart.limit || this.options.cold_start.default_limit;
    if (mode === 'recent') {
      limit = await this.askPositiveInt(`每个 Agent Project 最多取最近几个会话？`, limit);
      this.draft.coldStart = { mode: 'recent', limit };
    } else if (mode === 'window') {
      const defaultDays = this.draft.coldStart.windowDays ?? this.options.cold_start.default_window_days;
      const windowDays = await this.askPositiveNumber(
        `回溯窗口天数（滚动 7×24 小时）`,
        defaultDays,
      );
      this.draft.coldStart = { mode: 'window', limit, windowDays };
    } else {
      this.draft.coldStart = { mode: 'skip', limit };
    }

    const policies = this.options.new_project_policy;
    this.write('\n以后新发现项目：\n');
    policies.forEach((p, i) => this.write(`  ${i + 1}. ${p.label} — ${p.description}\n`));
    let autoEnable = this.draft.autoEnable;
    for (;;) {
      const currentPolicy = policies.find((p) => p.value === autoEnable) ?? policies[0];
      const raw = await this.ask(
        `选择新项目策略 [1-${policies.length}；Enter=保持当前 ${currentPolicy.label}]：`,
      );
      if (raw === '') break;
      const parsed = parsePolicyChoice(raw, policies);
      if (parsed !== null) {
        autoEnable = parsed;
        break;
      }
      this.write(`无法识别的新项目策略：${raw}。请输入 1-${policies.length}。\n`);
    }
    if (!autoEnable) this.pinCurrentProjectSelection();
    this.draft.autoEnable = autoEnable;

    const plan = await planSetup(this.cfg, { draft: cloneDraft(this.draft) });
    this.write('\n按当前策略预览：\n');
    this.write(
      `  将整理 ${plan.selection.selected_count} 个会话，跳过 ${plan.selection.skipped_count} 个（模式=${plan.selection.mode}，预计 ${plan.usage.expected_batches} 个批次）\n`,
    );
    for (const src of plan.summary.per_source) {
      this.write(`  ${hostLabel(this.options, src.harness)}：选中 ${src.selected}，跳过 ${src.skipped}\n`);
      for (const p of src.projects) {
        this.write(`    - ${p.name} → ${p.root}/.smemory/（${p.mode ?? '—'}）：选中 ${p.selected}，跳过 ${p.skipped}\n`);
      }
    }
    if (plan.selection.selected_count === 0) {
      this.write('  当前策略下没有待整理会话（空项目/跳过历史/已处理）；仍可继续完成配置。\n');
    }
    const reasons = countBy(plan.selection.skipped.map((s) => s.reason));
    if (reasons.length > 0) {
      this.write(`  排除原因：${reasons.map(([r, n]) => `${describeSkipReason(r)}×${n}`).join('；')}\n`);
    }
    this.write('  预览仅读取本地元信息：未写入文件，未调用模型。\n');
  }

  private async askPositiveInt(question: string, fallback: number): Promise<number> {
    for (;;) {
      const raw = await this.ask(`${question}（Enter=${fallback}）：`);
      if (raw === '') return fallback;
      if (/^\d+$/.test(raw)) {
        const n = Number(raw);
        if (Number.isInteger(n) && n > 0) return n;
      }
      this.write('请输入正整数。\n');
    }
  }

  private async askPositiveNumber(question: string, fallback: number): Promise<number> {
    for (;;) {
      const raw = await this.ask(`${question}（Enter=${fallback}）：`);
      if (raw === '') return fallback;
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
      this.write('请输入大于 0 的数字。\n');
    }
  }

  private async stageConfirm(): Promise<
    'confirm' | 'sources' | 'provider' | 'authorization' | 'strategy'
  > {
    const stage = this.stageInfo('confirm');
    for (;;) {
      const plan = await planSetup(this.cfg, { draft: cloneDraft(this.draft) });
      if (plan.blockers.length > 0) {
        this.write(`\n[${stage.order}/${this.options.stages.length}] ${stage.title}\n无法进入确认：\n`);
        for (const b of plan.blockers) this.write(`  - [${b.code}] ${b.stage}: ${b.message}\n`);
        for (const warn of plan.warnings) this.write(`  - 警告 [${warn.code}] ${warn.message}\n`);
        const raw = (await this.ask('返回修改 [Enter]、取消 [q]：')).toLowerCase();
        if (this.isQuit(raw)) this.cancel();
        const first = plan.blockers[0];
        if (first?.stage === 'sources') return 'sources';
        if (first?.stage === 'provider') return 'provider';
        if (first?.stage === 'authorization') return 'authorization';
        return 'provider';
      }
      this.io.onPlan?.(plan);
      this.writeConfirm(plan);
      const raw = (await this.ask('确认接入 [Enter]，返回修改 [b]，取消 [q]：')).toLowerCase();
      if (['', 'y', 'yes', 'confirm', '确认', '1'].includes(raw)) {
        this.confirmedPlan = plan;
        return 'confirm';
      }
      if (['b', 'back', '修改', '返回', '返回修改', '2'].includes(raw)) {
        for (;;) {
          const which = (
            await this.ask('返回修改哪一步？[1=来源, 2=模型, 3=授权, 4=策略；Enter=1]：')
          ).toLowerCase();
          if (which === '' || which === '1' || which === '来源' || which === 'sources') return 'sources';
          if (which === '2' || which === '模型' || which === 'provider') return 'provider';
          if (which === '3' || which === '授权' || which === 'authorization') return 'authorization';
          if (which === '4' || which === '策略' || which === 'strategy') return 'strategy';
          this.write('请输入 1-4。\n');
        }
      }
      if (['q', 'quit', 'exit', '退出', '取消', 'cancel', '3'].includes(raw)) this.cancel();
      this.write('无法识别，请输入 Enter、b 或 q。\n');
    }
  }

  private writeConfirm(plan: SetupPlan): void {
    const stage = this.stageInfo('confirm');
    this.write(`\n[${stage.order}/${this.options.stages.length}] ${stage.title}\n${stage.description}\n`);
    this.write('\n将使用一个模型整理以下记录\n');
    if (plan.targets.length === 0) {
      this.write('  未选择任何项目落点；仅安装宿主模块与用户设置。\n');
    }
    for (const target of plan.targets) {
      const heading = target.new_project ? `当前目录新项目 ${target.root}` : `${target.root}（${target.name}）`;
      this.write(`  落点：${heading}\n`);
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
          `    ${label} · ${p.name}  ${modeLabel} ${total} 个候选 → 选中 ${p.selected} 个（跳过 ${p.skipped} 个）\n`,
        );
      }
      this.write(`    写入位置：${target.memory_dir}/\n`);
      if (target.changes.length > 0) {
        const changeText = target.changes
          .map((c) => {
            const rel = path.relative(target.root, c.path) || c.path;
            const detail =
              c.kind === 'git-ignore' && c.detail === '.smemory/'
                ? '追加 .smemory/'
                : c.detail && c.action !== 'unchanged'
                  ? c.detail
                  : '';
            return `${actionLabel(c.action)} ${rel}${detail ? `（${detail}）` : ''}`;
          })
          .join('；');
        this.write(`    落点变更：${changeText}\n`);
      }
    }
    if (plan.targets.length === 1) {
      const target = plan.targets[0];
      if (target.new_project && target.projects.length === 0) {
        this.write(`  共 ${plan.selection.selected_count} 个会话，无历史；配置写入 ${target.memory_dir}/\n`);
      } else {
        this.write(`  共 ${plan.selection.selected_count} 个会话，写入 ${target.memory_dir}/\n`);
      }
    } else if (plan.targets.length > 1) {
      this.write(`  共 ${plan.selection.selected_count} 个会话，分布写入 ${plan.targets.length} 个落点：\n`);
      for (const target of plan.targets) {
        this.write(`    ${target.memory_dir}/（选中 ${target.selected} 个）\n`);
      }
    } else {
      this.write(`  共 ${plan.selection.selected_count} 个会话，无项目落点写入。\n`);
    }

    this.write('\n模型去向\n');
    this.write(`  生成与 Dreaming：${plan.provider.summary}\n`);
    this.write(
      `  本机检查：${plan.provider.local.ok ? '通过' : '未通过'} — ${plan.provider.local.detail}\n`,
    );
    if (plan.provider.kind === 'api') {
      this.write(
        `  API Key：仅使用环境变量 ${plan.provider.keyEnv ?? '—'}（${plan.provider.keyConfigured ? '已配置' : '未配置'}），不保存密钥值\n`,
      );
    }
    this.write(
      `  共享：${plan.provider.shared_with_dreaming ? '生成与 Dreaming 共用同一配置' : '仅生成使用此配置'}\n`,
    );
    if (plan.provider.data_sent.length > 0) {
      this.write(`  将发送的数据：${plan.provider.data_sent.join('；')}\n`);
    }

    this.write('\n授权范围（按所选宿主）\n');
    for (const harness of plan.draft.sources) {
      this.write(
        `  ${hostLabel(this.options, harness)}：${moduleSummary(this.options, plan.draft.modules[harness])}\n`,
      );
    }
    this.write(
      `  Git 忽略：${
        plan.summary.ignore_git
          ? `将 ${this.options.git_ignore.rule} 加入各落点 .gitignore（仅 Git 项目；已存在不重复追加）`
          : '不改 Git 规则；已跟踪文件不会自动取消跟踪'
      }\n`,
    );

    this.write('\n历史策略与新项目\n');
    this.write(`  历史策略：${describeColdStart(this.options, plan.draft.coldStart)}\n`);
    const policy = this.options.new_project_policy.find((p) => p.value === plan.draft.autoEnable);
    this.write(
      `  后续新项目：${policy?.label ?? (plan.draft.autoEnable ? '自动启用' : '手动启用')}${
        policy?.description ? ` — ${policy.description}` : ''
      }\n`,
    );
    const pinnedOn = Object.entries(plan.draft.overrides).filter(([, value]) => value === 'on');
    if (pinnedOn.length > 0) {
      this.write(`  当前已选项目（保持启用）：${pinnedOn.length} 个\n`);
    }

    this.write('\n用量与耗时\n');
    this.write(`  规模：${plan.usage.sessions} 个会话，预计 ${plan.usage.expected_batches} 个批次\n`);
    const est = plan.usage.estimate;
    this.write(
      `  估算：${
        est.known
          ? `调用 ${est.calls ?? '未知'} 次 · 耗时 ${est.duration_ms ?? '未知'}ms · Token 输入/输出 ${formatTokenPair(est.tokens_in, est.tokens_out)}`
          : '用量未知'
      } — ${est.basis}\n`,
    );
    this.write(
      `  Dreaming：${plan.usage.dreaming.extra_steps.join('；')}${
        plan.usage.dreaming.shared_provider ? '（共享同一模型配置）' : ''
      }\n`,
    );
    this.write(`  参考：${plan.usage.reference.note}\n`);
    this.write(`  说明：${plan.usage.note}\n`);

    this.write('\n文件变更\n');
    if (plan.summary.files.length === 0) {
      this.write('  （无新增或修改文件）\n');
    } else {
      for (const change of plan.summary.files) {
        this.write(
          `  ${actionLabel(change.action).padEnd(4)} ${change.path}${change.module ? ` (${change.module})` : ''}\n`,
        );
      }
      this.write(`  本次计划写入 ${plan.confirmation.writes.length} 个路径。\n`);
    }
    writeManualSteps(this.write, '宿主要求的信任/重载步骤', plan.manualSteps);

    this.write('\n不会处理 / 被忽略\n');
    const unselectedHosts = this.options.hosts.filter((h) => !plan.draft.sources.includes(h.id));
    this.write(
      `  未选来源宿主：${unselectedHosts.length ? unselectedHosts.map((h) => h.label).join('、') : '无'} — 不读取会话、不安装模块。\n`,
    );
    const closedModules: string[] = [];
    for (const mod of this.options.modules) {
      for (const harness of plan.draft.sources) {
        if (!plan.draft.modules[harness]?.[mod.id]) {
          closedModules.push(
            `${hostLabel(this.options, harness)}/${mod.label}（${mod.disabled_behavior}）`,
          );
        }
      }
    }
    this.write(`  已关闭模块：${closedModules.length ? closedModules.join('；') : '无'}。\n`);
    const projectNames = new Map<string, string>();
    for (const src of plan.summary.per_source) {
      for (const p of src.projects) projectNames.set(p.sourceKey, `${hostLabel(this.options, src.harness)}/${p.name}`);
    }
    const offOverrides = Object.entries(plan.draft.overrides)
      .filter(([, value]) => value === 'off')
      .map(([key]) => projectNames.get(key) ?? sourceLabel(key));
    this.write(`  已明确关闭的来源项目：${offOverrides.length ? offOverrides.join('、') : '无'}。\n`);
    if (!isGitProject(this.cfg.projectRoot)) {
      this.write(`  Git 忽略：${this.options.git_ignore.non_git_behavior}。\n`);
    } else if (!plan.draft.ignoreGit) {
      this.write(`  Git 忽略：${this.options.git_ignore.disabled_behavior}。\n`);
    }
    const skipCounts = countBy(plan.selection.skipped.map((s) => s.reason));
    if (skipCounts.length === 0) {
      this.write('  被跳过的会话：无。\n');
    } else {
      this.write(`  被跳过的会话（共 ${plan.selection.skipped_count} 个）：\n`);
      for (const [reason, count] of skipCounts) {
        const examples = plan.selection.skipped
          .filter((s) => s.reason === reason)
          .slice(0, 3)
          .map((s) => `${sourceLabel(s.sourceKey)}/${s.sessionId}`);
        this.write(
          `    - ${describeSkipReason(reason)}（${reason}）×${count}${examples.length ? `，例如 ${examples.join('、')}` : ''}\n`,
        );
      }
    }
    if (plan.warnings.length > 0) {
      this.write('  警告：\n');
      for (const warning of plan.warnings) {
        this.write(`    - [${warning.code}] ${warning.message}\n`);
      }
    }
    this.write('\n确认前未写入任何文件、未调用模型（计划模型调用 0 次）。\n');
  }

  private async stageExecute(): Promise<number> {
    if (!this.confirmedPlan) throw new Error('no confirmed plan');
    this.header('execute');
    const result = await applySetup(this.cfg, { plan: this.confirmedPlan, confirm: true });
    this.io.onApply?.(result);
    this.writeApplyResult(result);
    return result.ok ? 0 : 1;
  }

  private writeApplyResult(result: SetupApplyResult): void {
    const v = result.verification;
    this.write(
      `\n执行结果：${result.ok ? '完成' : '未完成'} · 验证状态：${verificationStateLabel(v.state)}（${v.state}）\n`,
    );
    if (result.error) this.write(`错误 [${result.error.code}]：${result.error.message}\n`);
    this.write('步骤：\n');
    for (const step of result.steps) {
      this.write(
        `  [${step.status}] ${step.id}: ${step.detail}${step.error ? ` — ${step.error}` : ''}${
          step.paths?.length ? `（${step.paths.length} 个路径）` : ''
        }\n`,
      );
    }
    this.write(`配置写入：${v.config_writes.status}（${v.config_writes.paths.length} 个路径）\n`);
    for (const p of v.config_writes.paths) this.write(`  ${p}\n`);
    this.write(
      `宿主信任：${v.host_trust.status}${v.host_trust.status === 'pending' ? '（需完成以下步骤）' : ''}\n`,
    );
    for (const step of v.host_trust.steps) {
      this.write(`  - [${HOST_LABELS[step.harness]}] ${step.action} — ${step.instruction}\n`);
    }
    this.write(`工具可用：${v.tools.status}\n`);
    for (const host of v.tools.hosts) {
      if (!host.selected) continue;
      if (host.missing_modules.length > 0 || host.missing_files.length > 0) {
        this.write(
          `  ${host.label}：缺失模块=[${host.missing_modules.join(',') || '无'}] 缺失文件=${host.missing_files.length}\n`,
        );
      } else {
        this.write(
          `  ${host.label}：${host.tool_available ? '工具可用' : '工具不可用'}（${host.installed ? '已安装' : '未完整安装'}）\n`,
        );
      }
    }
    const g = v.generation;
    this.write(
      `实际生成：${g.status}${g.reason ? `（${g.reason}）` : ''} · 选中=${g.selected} 已处理=${g.processed} 失败=${g.failed} 跳过=${g.skipped} · 创建/更新/作废=${g.created}/${g.updated}/${g.invalidated} · Token=${formatTokenPair(g.tokens_in, g.tokens_out)} · LLM 调用=${g.llm_calls} · 耗时=${g.duration_ms}ms\n`,
    );
    this.write(`检索验证：${v.retrieval.status} · active=${v.retrieval.active_items}\n`);
    if (v.retrieval.samples.length > 0) {
      this.write('真实记忆样例：\n');
      for (const sample of v.retrieval.samples) {
        this.write(`  - ${sample.id} [${sample.page}] ${sample.title}\n`);
      }
    } else {
      this.write('真实记忆样例：无（尚无有效条目）\n');
    }
    if (v.retrieval.suggested_question) {
      this.write(`核验建议：向 Agent 提问「${v.retrieval.suggested_question}」\n`);
    }
    if (v.targets.length > 0) {
      this.write('落点验证：\n');
      for (const target of v.targets) {
        const tg = target.generation;
        this.write(
          `  ${target.root}${target.new_project ? '（新项目）' : ''}：生成=${tg.status}${tg.reason ? `(${tg.reason})` : ''} 选中=${tg.selected} 已处理=${tg.processed} 失败=${tg.failed} · 检索=${target.retrieval.status} active=${target.retrieval.active_items} · 写入=${target.config_writes.length} 个路径${target.error ? ` · 错误=${target.error}` : ''}\n`,
        );
      }
    }
    if (v.next_steps.length > 0) {
      this.write('下一步：\n');
      for (const step of v.next_steps) this.write(`  - ${step}\n`);
    }
    this.write(`验证标记：${v.states.length ? v.states.join(', ') : 'ready'}\n`);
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
  if (!interactive) {
    if (isNewProject(initialInspect)) renderGuide(options, write);
    else await renderOverview(cfg, write, initialInspect);
    return 0;
  }

  const entry = io.entry ?? 'bare';
  if (entry === 'bare' && !isNewProject(initialInspect)) {
    await renderOverview(cfg, write, initialInspect);
    return 0;
  }

  const driver =
    io.lines !== undefined ? createScriptedDriver(io, write) : createTtyDriver(io);
  try {
    const session = new TerminalSession(io, cfg, options, write, driver, initialInspect.draft);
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
