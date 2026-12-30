import type { AppConfig } from './config';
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

export const SETUP_SUBCOMMANDS = ['options', 'inspect', 'check', 'plan', 'trial', 'apply'] as const;
export type SetupSubcommand = (typeof SETUP_SUBCOMMANDS)[number];

const SETUP_HELP = `Usage: smarter-memory setup <subcommand> [--json] [--cwd DIR]

Shared noninteractive onboarding interface (user-level settings live under $SMARTER_MEMORY_HOME):

  options                 Static choices, module impacts, defaults and usage reference
  inspect                 Read-only local state: agents -> projects -> sessions, install/trust, status and history
  check                   Availability and blockers without writing; reports whether a trial request is needed
  plan                    Preview a SetupPlan (selection, provider, install, manualSteps, usage); never calls a model
  trial                   Run one explicitly confirmed extraction trial without applying the plan
  apply                   Apply an explicitly confirmed SetupPlan and report step results + verification

Inputs from stdin are JSON drafts (check/inspect/plan) or confirmed plans (trial/apply):
  { "sources": ["codex","claude"], "provider": { "kind": "codex" }, ... }
  { "plan": <SetupPlan>, "confirm": true }
  { "plan": <SetupPlan>, "session": { "sourceKey": "...", "sessionId": "..." }, "confirm": true }

trial and apply require explicit "confirm": true. options/inspect/check/plan never write files or call models.
`;

const SUBCOMMAND_HELP: Record<SetupSubcommand, string> = {
  options: `Usage: smarter-memory setup options [--json]

Print the shared stages, hosts, authorization modules, strategy defaults, provider kinds and usage reference. Read-only and side-effect free.
`,
  inspect: `Usage: smarter-memory setup inspect [--json] [--cwd DIR]

Read local state only: settings/config validity, provider summary, agent -> project -> session discovery with
processed/pending counts, install/trust readiness, detailed status, recent history and manual host steps.
Optional stdin: a draft JSON object to scope selected source harnesses.
Never writes files, creates a project database, starts a daemon or calls a model.
`,
  check: `Usage: smarter-memory setup check [--json] [--cwd DIR]

Describe local availability: provider local check, whether an explicit trial request is still needed to verify
connectivity, source counts, host tool readiness, trust/reload steps and blocking conditions.
Read-only and side-effect free; never calls a model.
`,
  plan: `Usage: smarter-memory setup plan [--json] [--cwd DIR]

Preview a SetupPlan from a stdin JSON draft (or existing user settings when stdin is empty). The plan contains
selection, provider, install, manualSteps, project_changes and usage, plus blockers when a model provider or
source is missing. Never calls a model and never writes files; pass the returned plan to \`setup apply\` after
explicit confirmation.
`,
  trial: `Usage: smarter-memory setup trial [--json] [--cwd DIR] < input.json

Run one extraction trial for an explicitly chosen session. Input requires "confirm": true plus one of:
  { "plan": <SetupPlan>, "session": { "sourceKey": "...", "sessionId": "..." }, "confirm": true }
  { "draft": <draft>, "session": { ... }, "confirm": true }
No Dreaming, reconcile, host changes or formal progress writes; missing/invalid provider or session fails without
substituting another session.
`,
  apply: `Usage: smarter-memory setup apply [--json] [--cwd DIR] < confirmed-plan.json

Apply an explicitly confirmed SetupPlan: { "plan": <SetupPlan>, "confirm": true }.
Writes only the confirmed settings/install/project changes, runs formal generation for the confirmed selected
sessions (or skips when no history), records the source enable boundary, and returns step results + verification.
Missing confirmation or a not-ready/stale plan fails without writing.
`,
};

export function setupHelp(sub?: string): string {
  if (sub && (SETUP_SUBCOMMANDS as readonly string[]).includes(sub)) {
    return SUBCOMMAND_HELP[sub as SetupSubcommand];
  }
  return SETUP_HELP;
}

export interface SetupCliOptions {
  json?: boolean;
  /** Pre-supplied stdin text (tests/library); otherwise read process.stdin for piped input. */
  stdinText?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

async function readStdin(opts: SetupCliOptions): Promise<string> {
  if (opts.stdinText !== undefined) return opts.stdinText;
  if (process.stdin.isTTY) return '';
  return await new Promise<string>((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function parseJsonInput(text: string, required: boolean): unknown {
  const trimmed = text.trim();
  if (!trimmed) {
    if (required) throw new SetupError('INVALID_INPUT', 'stdin JSON input is required for this setup subcommand', 'confirm');
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch (err: any) {
    throw new SetupError('INVALID_JSON', `stdin is not valid JSON: ${String(err?.message ?? err).slice(0, 200)}`, 'draft');
  }
}

function printHumanOptions(out: SetupOptions, write: (s: string) => void): void {
  write(`Smarter Memory setup options\n`);
  write(`Stages: ${out.stages.map((s) => `${s.order}.${s.title}`).join(' → ')}\n`);
  write(`Hosts: ${out.hosts.map((h) => `${h.label} (${h.id})`).join(', ')}\n`);
  write(`Modules:\n`);
  for (const m of out.modules) write(`  ${m.id.padEnd(10)} ${m.label} [default=${m.default ? 'on' : 'off'}] ${m.impact}\n`);
  write(`Automatic Dreaming for selected projects: default ${out.dreaming.default ? 'on' : 'off'}\n`);
  write(`Cold start: recent(${out.cold_start.default_limit}) / window(${out.cold_start.default_window_days}d) / skip\n`);
  write(`New project policy: auto (default) or manual\n`);
  write(`Git ignore: default ${out.git_ignore.default ? 'yes' : 'no'} (rule ${out.git_ignore.rule})\n`);
  write(`Providers: ${out.providers.map((p) => p.kind).join(', ')}\n`);
}

function printHumanInspect(out: SetupInspect, write: (s: string) => void): void {
  write(`Project: ${out.project.name} (${out.project.project_key}) → ${out.project.target_root}\n`);
  write(`Setup state: ${out.setup_state}${out.existing_install ? ' (existing install detected)' : ''}\n`);
  write(`Settings: ${out.settings.path} ${out.settings.valid ? (out.settings.exists ? 'valid' : 'not created') : `invalid (${out.settings.error})`}\n`);
  write(`Provider: ${out.provider.summary}${out.provider.error ? ` — ${out.provider.error}` : ''}\n`);
  for (const agent of out.agents) {
    write(
      `${agent.label}${agent.selected ? ' [selected]' : ''}${agent.detected ? '' : ' [not detected]'}: ` +
        `${agent.counts.projects} project(s), ${agent.counts.sessions} session(s), processed=${agent.counts.processed}, pending=${agent.counts.pending}\n`,
    );
    for (const p of agent.projects) {
      write(`  - ${p.name} (${p.sourceKey}) root=${p.root}${p.target_root ? ' [launch]' : ''} enabled=${p.enabled} activation=${p.activation}\n`);
      for (const s of p.sessions) write(`      ${s.sessionId} ${s.status}${s.reason ? ` (${s.reason})` : ''}\n`);
    }
  }
  write(`Status: active=${out.status.totals.active} invalidated=${out.status.totals.invalidated} revisions=${out.status.totals.revisions} config=${out.status.config.source}\n`);
  if (out.status.last_generation) {
    write(`Last generation: job#${out.status.last_generation.id} ${out.status.last_generation.status} tokens=${out.status.last_generation.usage?.tokens_in ?? 0}/${out.status.last_generation.usage?.tokens_out ?? 0}\n`);
  }
  write(`History: ${out.history.length} recent job(s)\n`);
  for (const step of out.manual_steps) write(`Manual step: [${step.harness}] ${step.action} — ${step.instruction}\n`);
  for (const w of out.warnings) write(`Warning: ${w.code} — ${w.message}\n`);
}

function printHumanCheck(out: SetupCheck, write: (s: string) => void): void {
  write(`Setup check: ${out.ok ? 'ready' : 'blocked'} (state=${out.setup_state})\n`);
  write(`Provider: ${out.provider.summary} — local=${out.provider.local.ok ? 'ok' : 'fail'}${out.provider.needs_trial_request ? ' · trial request needed to verify connectivity (requires consent)' : ''}\n`);
  if (!out.provider.local.ok) write(`  ${out.provider.local.detail}\n`);
  for (const s of out.sources) {
    write(`${s.harness}: selected=${s.selected} projects=${s.projects} sessions=${s.sessions} processed=${s.processed} pending=${s.pending}\n`);
  }
  for (const h of out.hosts) {
    write(
      `Host ${h.label}: installed=${h.installed} tools=${h.tool_available ? 'ok' : 'missing'} trust=${h.trust}` +
        `${h.missing_modules.length ? ` missing=[${h.missing_modules.join(',')}]` : ''}\n`,
    );
  }
  for (const b of out.blockers) write(`Blocker [${b.code}] ${b.message}\n`);
  for (const w of out.warnings) write(`Warning [${w.code}] ${w.message}\n`);
  write(`Confirmation required before apply; planned writes=${out.confirmation.planned_writes}, model calls in preview=0\n`);
}

function printHumanPlan(out: SetupPlan, write: (s: string) => void): void {
  write(`Setup plan: ${out.ready ? 'ready' : 'blocked'}\n`);
  write(`Project: ${out.summary.project.name} → ${out.summary.project.root}\n`);
  write(`Model: ${out.provider.summary}${out.provider.local.ok ? '' : ` — ${out.provider.local.detail}`}\n`);
  write(`Selection: ${out.selection.selected_count} selected, ${out.selection.skipped_count} skipped (mode=${out.selection.mode})\n`);
  for (const src of out.summary.per_source) {
    write(`  ${src.harness}: selected=${src.selected} skipped=${src.skipped}\n`);
    for (const p of src.projects) {
      write(`    ${p.name} (${p.root}) ${p.mode ?? ''} selected=${p.selected} skipped=${p.skipped}\n`);
    }
  }
  write(`Landing roots:\n`);
  for (const t of out.targets) {
    write(
      `  ${t.root} -> ${t.memory_dir}/${t.new_project ? ' [new project]' : ''} selected=${t.selected} skipped=${t.skipped} sources=${t.sources.join(',') || 'none'}\n`,
    );
    if (t.dreaming_enabled !== null) write(`    Automatic Dreaming: ${t.dreaming_enabled ? 'on' : 'off'}\n`);
    for (const p of t.projects) {
      write(`    ${p.harness}:${p.name} selected=${p.selected} skipped=${p.skipped} mode=${p.mode ?? ''}\n`);
    }
    for (const c of t.changes) {
      write(`    ${c.action} ${c.path} (${c.kind})${c.detail ? ` — ${c.detail}` : ''}\n`);
    }
  }
  if (out.targets.length === 0) write(`  (none)\n`);
  write(`Files:\n`);
  for (const f of out.summary.files) write(`  ${f.action.padEnd(9)} ${f.path}${f.module ? ` (${f.module})` : ''}\n`);
  if (out.summary.files.length === 0) write(`  (no file changes)\n`);
  for (const step of out.manualSteps) write(`Manual step: [${step.harness}] ${step.action} — ${step.instruction}\n`);
  write(`Usage: sessions=${out.usage.sessions} batches=${out.usage.expected_batches} · ${out.usage.estimate.basis}\n`);
  for (const b of out.blockers) write(`Blocker [${b.code}] ${b.message}\n`);
  for (const w of out.warnings) write(`Warning [${w.code}] ${w.message}\n`);
  write(`Confirm with: setup apply  (preview wrote 0 files, made ${out.confirmation.model_calls} model calls)\n`);
}

function printHumanTrial(out: SetupTrialResult, write: (s: string) => void): void {
  write(`Trial: ${out.status}${out.error ? ` (${out.error})` : ''}\n`);
  write(`Session: ${out.session.sessionId} (${out.session.sourceKey})\n`);
  if (out.ok) {
    write(`Calls: ${out.call_count} [${out.calls.join(', ')}] · duration=${out.duration_ms}ms · tokens=${out.tokens_in ?? 'unknown'}/${out.tokens_out ?? 'unknown'}\n`);
    write(`Sample items: ${out.items.length} (preview only; not applied, no Dreaming)\n`);
  } else if (out.note) {
    write(`Note: ${out.note}\n`);
  }
}

function printHumanApply(out: SetupApplyResult, write: (s: string) => void): void {
  write(`Setup apply: ${out.ok ? 'ok' : 'not ok'} · verification=${out.verification.state}\n`);
  for (const step of out.steps) {
    write(`  [${step.status}] ${step.id}: ${step.detail}${step.error ? ` — ${step.error}` : ''}\n`);
  }
  write(`Config writes: ${out.verification.config_writes.status} (${out.verification.config_writes.paths.length} path(s))\n`);
  write(`Host trust: ${out.verification.host_trust.status}\n`);
  for (const step of out.verification.host_trust.steps) write(`  [${step.harness}] ${step.action} — ${step.instruction}\n`);
  write(`Tools: ${out.verification.tools.status}\n`);
  const g = out.verification.generation;
  write(`Generation: ${g.status}${g.reason ? ` (${g.reason})` : ''} selected=${g.selected} processed=${g.processed} failed=${g.failed} created=${g.created} updated=${g.updated} invalidated=${g.invalidated}\n`);
  write(`Retrieval: ${out.verification.retrieval.status} active=${out.verification.retrieval.active_items}\n`);
  for (const sample of out.verification.retrieval.samples) write(`  ${sample.id} [${sample.page}] ${sample.title}\n`);
  for (const target of out.verification.targets) {
    const g = target.generation;
    write(
      `Landing root ${target.root}: generation=${g.status}${g.reason ? ` (${g.reason})` : ''} selected=${g.selected} processed=${g.processed} failed=${g.failed} · retrieval=${target.retrieval.status} active=${target.retrieval.active_items} · writes=${target.config_writes.length}${target.error ? ` · error=${target.error}` : ''}\n`,
    );
  }
  for (const step of out.verification.next_steps) write(`Next: ${step}\n`);
  if (out.error) write(`Error [${out.error.code}]: ${out.error.message}\n`);
  write(`Verification states: ${out.verification.states.join(', ') || 'ready'}\n`);
}

function errorExitCode(code: string): number {
  if (
    code === 'INVALID_JSON' ||
    code === 'INVALID_INPUT' ||
    code === 'INVALID_DRAFT' ||
    code === 'CONFIRMATION_REQUIRED' ||
    code === 'PLAN_REQUIRED' ||
    code === 'UNKNOWN_SUBCOMMAND'
  ) {
    return 2;
  }
  return 1;
}

export async function runSetupCli(cfg: AppConfig, args: string[], opts: SetupCliOptions = {}): Promise<number> {
  const write = opts.stdout ?? ((s: string) => process.stdout.write(s));
  const writeErr = opts.stderr ?? ((s: string) => process.stderr.write(s));
  const json = Boolean(opts.json);
  const sub = (args[0] ?? '').trim();
  if (args.includes('--help') || args.includes('-h') || sub === 'help') {
    write(setupHelp(sub && (SETUP_SUBCOMMANDS as readonly string[]).includes(sub) ? sub : undefined));
    return 0;
  }
  if (!sub) {
    write(setupHelp());
    return 0;
  }
  if (!(SETUP_SUBCOMMANDS as readonly string[]).includes(sub)) {
    const err = new SetupError('UNKNOWN_SUBCOMMAND', `unknown setup subcommand: ${sub}`, 'draft');
    if (json) write(JSON.stringify({ ok: false, error: { code: err.code, message: err.message, stage: err.stage } }, null, 2) + '\n');
    else writeErr(`error: ${err.message}\n${setupHelp()}`);
    return 2;
  }
  const emitJson = (value: unknown) => write(JSON.stringify(value, null, 2) + '\n');
  try {
    switch (sub as SetupSubcommand) {
      case 'options': {
        const out = buildSetupOptions(cfg);
        if (json) emitJson(out);
        else printHumanOptions(out, write);
        return 0;
      }
      case 'inspect': {
        const stdin = await readStdin(opts);
        const input = parseJsonInput(stdin, false);
        const out = inspectSetup(cfg, input);
        if (json) emitJson(out);
        else printHumanInspect(out, write);
        return 0;
      }
      case 'check': {
        const stdin = await readStdin(opts);
        const input = parseJsonInput(stdin, false);
        const out = await checkSetup(cfg, input);
        if (json) emitJson(out);
        else printHumanCheck(out, write);
        return 0;
      }
      case 'plan': {
        const stdin = await readStdin(opts);
        const input = parseJsonInput(stdin, false);
        const out = await planSetup(cfg, input);
        if (json) emitJson(out);
        else printHumanPlan(out, write);
        return 0;
      }
      case 'trial': {
        const stdin = await readStdin(opts);
        const input = parseJsonInput(stdin, true);
        const out = await trialSetup(cfg, input);
        if (json) emitJson(out);
        else printHumanTrial(out, write);
        return out.status === 'failed' ? 1 : 0;
      }
      case 'apply': {
        const stdin = await readStdin(opts);
        const input = parseJsonInput(stdin, true);
        const out = await applySetup(cfg, input);
        if (json) emitJson(out);
        else printHumanApply(out, write);
        return out.ok ? 0 : 1;
      }
    }
  } catch (err: any) {
    if (err instanceof SetupError) {
      if (json) {
        emitJson({ ok: false, error: { code: err.code, message: err.message, ...(err.stage ? { stage: err.stage } : {}) } });
      } else {
        writeErr(`error: ${err.message}\n`);
      }
      return errorExitCode(err.code);
    }
    const message = String(err?.message ?? err);
    if (json) emitJson({ ok: false, error: { code: 'SETUP_FAILED', message } });
    else writeErr(`error: ${message}\n`);
    return 1;
  }
  return 0;
}
