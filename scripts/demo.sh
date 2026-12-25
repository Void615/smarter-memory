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
  node "$CLI" daemon stop >/dev/null 2>&1 || true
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

step "1/8  install —— 把 5 个 Hook 与 MCP server 写进（临时的）Codex 目录"
node "$CLI" install

step "2/8  doctor —— 环境自检（codex 未装/未登录只是 WARN，demo 走 mock 通道）"
node "$CLI" doctor || true

step "3/8  bootstrap —— 冷启：从最近 1 个会话沉淀四类记忆（MockRunner，0 次真实 LLM 调用）"
node "$CLI" bootstrap --k 1 --cwd "$PROJECT"

step "4/8  list —— 它记住了什么（四类各一条）"
node "$CLI" list --cwd "$PROJECT"

step "5/8  search 'npm test 失败' —— 模拟 agent 深查（分类路由 → 词法定位 → 短路/精排）"
node "$CLI" search "npm test 失败" --cwd "$PROJECT" --limit 3

step "6/8  手改 Markdown → sync —— 人工修改回填真源并锁定（protection=2）"
CONV="$SMARTER_MEMORY_HOME/projects"/*/02-conventions.md
sed -i.bak 's/启动入口必须在 src\/boot.ts/启动入口固定为 src\/boot.ts（人工确认版）/' $CONV
node "$CLI" sync --cwd "$PROJECT"
node "$CLI" list --category convention --cwd "$PROJECT"

step "7/8  模拟一次 UserPromptSubmit Hook —— 命中时注入 ≤2 条提示"
printf '{"session_id":"demo-session-2","cwd":"%s","prompt":"准备改 boot.ts，启动入口有什么要注意的？"}' "$PROJECT" \
  | node "$ROOT/dist/shell/hook.js" UserPromptSubmit
echo

step "8/8  show + 卸载 —— 查看溯源；uninstall 精确还原 hooks.json / config.toml"
FIRST_ID="$(node "$CLI" list --cwd "$PROJECT" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.items[0]?.id||"")})')"
if [[ -n "$FIRST_ID" ]]; then node "$CLI" show "$FIRST_ID" --cwd "$PROJECT"; fi
node "$CLI" uninstall
echo "  hooks.json 内容已还原 → $(ls "$SMARTER_MEMORY_CODEX_HOME")"
echo "  记忆数据保留在 → $SMARTER_MEMORY_HOME"

printf '\n\033[1m✔ 演示结束。\033[0m 下一步：docs/quickstart.md「路径 B」接入真实 Codex，或 docs/product.md 了解产品口径。\n'