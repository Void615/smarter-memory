import * as fs from 'node:fs';
import * as path from 'node:path';

const outDir = process.argv[2] || 'dist';
const prefix = process.argv[3] || '';
for (const rel of ['llm/prompts', 'dream/prompts']) {
  const srcDir = path.join('src', rel);
  const dstDir = path.join(outDir, prefix, rel);
  fs.mkdirSync(dstDir, { recursive: true });
  for (const name of fs.readdirSync(srcDir)) {
    if (!name.endsWith('.md')) continue;
    fs.copyFileSync(path.join(srcDir, name), path.join(dstDir, name));
  }
}
