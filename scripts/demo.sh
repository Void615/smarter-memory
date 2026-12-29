#!/usr/bin/env bash
# Smarter Memory — 离线 5 分钟体验（MockRunner，不调用 Codex / 网络 / 真实 ~/.codex）
# 用法：bash scripts/demo.sh
# 保留临时目录以便检查：KEEP=1 bash scripts/demo.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$ROOT/dist/cli.js"

if [[ ! -f "$CLI" ]]; then
  echo "▸ 未找到 dist/cli.js，先安装依赖并构建…"
  (cd "$ROOT" && npm install --silent && npm run build --silent)
fi

DEMO="$(mktemp -d /tmp/sm-demo.XXXXXX)"
export SMARTER_MEMORY_HOME="$DEMO/home"
export SMARTER_MEMORY_CODEX_HOME="$DEMO/codex"
export SMARTER_MEMORY_SOCKET="$DEMO/daemon.sock"
export SMARTER_MEMORY_AGENTS_HOME="$DEMO/agents"
export SMARTER_MEMORY_LLM=mock
export NODE_NO_WARNINGS=1

PROJECT="$DEMO/project"
mkdir -p "$PROJECT/src" "$SMARTER_MEMORY_CODEX_HOME/sessions"
printf 'export function boot() { return 1; }\n' > "$PROJECT/src/boot.ts"

cleanup() {
  node "$CLI" daemon stop --cwd "$PROJECT" >/dev/null 2>&1 || true
  if [[ "${KEEP:-0}" == "1" ]]; then
    echo "▸ 已保留演示目录：$DEMO"
  else
    rm -rf "$DEMO"
  fi
}
trap cleanup EXIT

step() { printf '\n\033[1m── %s\033[0m\n' "$*"; }

# 伪造一个最小 Codex rollout（字段与真实 ~/.codex/sessions/*.jsonl 一致）
cat > "$SMARTER_MEMORY_CODEX_HOME/sessions/rollout-demo.jsonl" <<EOF
{"timestamp":"2026-12-25T10:00:00.000Z","type":"session_meta","payload":{"id":"demo-session-1","cwd":"$PROJECT"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"帮我把启动流程梳理一下。约定：启动入口必须在 src/boot.ts，不要直接改 dist。测试必须用 npm test。"}]}}
{"type":"response_item","payload":{"type":"function_call","name":"shell","call_id":"call-1","arguments":"{\"command\":[\"npm test\"]}"}}
{"type":"response_item","payload":{"type":"function_call_output","call_id":"call-1","output":"exit code: 1\nError: AssertionError: boot() should return 2\n    at src/boot.test.ts:12"}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"定位到问题：boot() 当前返回 1，测试期望 2。决定：启动入口保持 src/boot.ts，下周继续改返回值和测试。涉及文件: src/boot.ts test/boot.test.ts"}]}}
EOF

step "1/8  install —— 注册 1 个 SessionStart Hook、MCP server 与单一 Skill（写入临时 Codex 目录）"
node "$CLI" install --cwd "$PROJECT"
if node "$CLI" help | grep -qE '\btui\b'; then
  echo "✗ help 仍包含已下线的 tui 入口" >&2
  exit 1
fi
for ref in onboarding configuration memory troubleshooting; do
  if [[ ! -f "$SMARTER_MEMORY_AGENTS_HOME/skills/smarter-memory/references/$ref.md" ]]; then
    echo "✗ 缺少 Skill 资料：references/$ref.md" >&2
    exit 1
  fi
done
if [[ -e "$SMARTER_MEMORY_AGENTS_HOME/skills/smarter-memory-ops" ]]; then
  echo "✗ 仍存在旧 smarter-memory-ops Skill" >&2
  exit 1
fi
echo "→ 单一 Skill 资料齐全（references: onboarding, configuration, memory, troubleshooting）"

step "2/8  init + doctor —— 在项目内写 .smemory/config.yaml（9 页预设），并做环境自检"
node "$CLI" init --cwd "$PROJECT"
node "$CLI" doctor --cwd "$PROJECT" || true
echo "→ $(ls "$PROJECT/.smemory" | tr '\n' ' ')"

step "3/8  bootstrap —— 冷启：按配置逐页生成结构化条目（MockRunner，0 次真实 LLM 调用）"
node "$CLI" bootstrap --k 1 --cwd "$PROJECT"

step "4/8  pages + list —— 先看页目录，再看记住了什么"
node "$CLI" pages --cwd "$PROJECT"
node "$CLI" list --cwd "$PROJECT"

step "5/8  search convention '启动入口' —— 页内检索（0-LLM 词法打分）"
node "$CLI" search convention "启动入口" --cwd "$PROJECT"

step "6/8  edit —— 人工编辑条目（protection=2，后续自动沉淀不得覆盖）"
FIRST_ID="$(node "$CLI" list --page convention --cwd "$PROJECT" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.items[0]?.id||"")})')"
if [[ -n "$FIRST_ID" ]]; then
  node "$CLI" edit "$FIRST_ID" --fields '{"rule":"启动入口固定为 src/boot.ts（人工确认版）"}' --reason "demo 人工复核" --cwd "$PROJECT" >/dev/null
  node "$CLI" show "$FIRST_ID" --cwd "$PROJECT"
fi

step "7/8  SessionStart Hook —— 新会话启动异步捞取未沉淀的历史会话，零注入"
cat > "$SMARTER_MEMORY_CODEX_HOME/sessions/rollout-demo2.jsonl" <<EOF
{"timestamp":"2026-12-26T10:00:00.000Z","type":"session_meta","payload":{"id":"demo-session-2","cwd":"$PROJECT"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"准备改出口模块。约定：出口模块禁止直接读写文件，必须走 StorageGateway。"}]}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"决定：出口层拆成纯函数，IO 收敛到 StorageGateway。涉及文件: src/export.ts"}]}}
EOF
printf '{"event":"SessionStart","session_id":"demo-session-3","cwd":"%s"}' "$PROJECT" \
  | node "$ROOT/dist/shell/hook.js" SessionStart
echo "  （SessionStart Hook 无输出，返回 0）"
sleep 1
node "$CLI" status --cwd "$PROJECT" | sed -n '1,20p'

step "8/8  uninstall —— 精确还原 hooks.json / config.toml，记忆与配置保留在项目目录"
node "$CLI" uninstall --cwd "$PROJECT"
echo "  hooks.json 内容已还原 → $(ls "$SMARTER_MEMORY_CODEX_HOME")"
echo "  记忆数据保留在 → $PROJECT/.smemory"
if [[ -e "$SMARTER_MEMORY_AGENTS_HOME/skills/smarter-memory" ]]; then
  echo "✗ 卸载后仍残留受管 Skill" >&2
  exit 1
fi
echo "  受管 Skill 已移除"

printf '\n\033[1m✔ 演示结束。\033[0m 下一步：在项目目录运行 smarter-memory 完成行式引导，或看 docs/quickstart.md「路径 B / C」。\n'
