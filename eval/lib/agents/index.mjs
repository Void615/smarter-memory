import { runMiniAgent } from './mini.mjs';
import { runCodexAgent } from './codex.mjs';

export { runMiniAgent } from './mini.mjs';
export { runCodexAgent, buildCodexArgs, parseCodexUsage } from './codex.mjs';

export async function runAgent({ cfg, provider, task, workspace, taskDir, seqEnv, log = () => {} }) {
  if (cfg.agent.type === 'codex') {
    return runCodexAgent({ task, workspace, cfg, seqEnv, taskDir, log });
  }
  return runMiniAgent({ task, workspace, provider, cfg, log });
}