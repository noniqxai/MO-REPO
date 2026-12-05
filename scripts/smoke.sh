#!/usr/bin/env bash
# اختبار سريع لخادم MCP بعد التشغيل أو النشر — الاستخدام: bash scripts/smoke.sh [BASE]
BASE="${1:-http://localhost:3000}"

echo "== 1) /api/health =="
curl -s "$BASE/api/health" | head -c 500; echo; echo

echo "== 2) initialize على /mcp =="
curl -sN --max-time 30 -X POST "$BASE/mcp" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke","version":"1.0"}}}' \
  | head -c 600; echo; echo

echo "== 3) tools/list (يجب أن تعرض الأدوات الخمس) =="
curl -sN --max-time 30 -X POST "$BASE/mcp" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | grep -o '"name":"[a-z_]*"' | sort -u; echo

echo "== 4) tools/call list_media =="
curl -sN --max-time 30 -X POST "$BASE/mcp" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_media","arguments":{"limit":3}}}' \
  | head -c 600; echo
