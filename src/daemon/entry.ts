import * as fs from 'node:fs';
import { getConfig } from '../config';
import { createRunner } from '../llm';
import { cleanupIpcPath } from '../platform';
import { Store } from '../store/store';
import { rawRequest } from './client';
import { DaemonServer } from './server';

async function main(): Promise<void> {
  const cfg = getConfig();
  if (fs.existsSync(cfg.disableFlagPath)) process.exit(0);
  try {
    fs.mkdirSync(cfg.runtimeDir, { recursive: true });
    fs.mkdirSync(cfg.spoolDir, { recursive: true });
  } catch {
    process.exit(0);
  }

  // Single-instance guard (one daemon per project directory): if another daemon answers, exit quietly.
  try {
    await rawRequest(cfg.socketPath, 'ping', {}, 300);
    process.exit(0);
  } catch {
    /* not running → proceed */
  }
  cleanupIpcPath(cfg.socketPath);

  const store = new Store(cfg.dbPath);
  const runner = createRunner(cfg);
  const server = new DaemonServer(cfg, store, runner);
  const ok = await server.listen();
  if (!ok) {
    store.close();
    process.exit(0);
  }
  try {
    fs.writeFileSync(cfg.pidPath, String(process.pid));
  } catch {
    /* ignore */
  }

  const onSignal = () => {
    void server.shutdown('signal');
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  process.on('uncaughtException', (e) => server.log(`uncaughtException: ${e?.stack ?? e}`));
  process.on('unhandledRejection', (e: any) => server.log(`unhandledRejection: ${e?.stack ?? e}`));

  await server.startBackgroundWork();
}

main().catch((e) => {
  try {
    const cfg = getConfig();
    fs.mkdirSync(cfg.runtimeDir, { recursive: true });
    fs.appendFileSync(cfg.logPath, `${new Date().toISOString()} daemon fatal: ${e?.stack ?? e}\n`);
  } catch {
    /* ignore */
  }
  process.exit(1);
});
