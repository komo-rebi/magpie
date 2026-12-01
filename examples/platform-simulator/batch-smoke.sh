#!/usr/bin/env bash
# hb 侧抽检批跑：每平台×动作一条，串行过 hb-simulator（Kafka 通道）
cd "$(dirname "$0")/../.." || exit 1

run_one() {
  local platform="$1" action="$2" url="$3"
  local out
  out=$(timeout 280 node examples/hb-simulator/index.cjs "$platform" "$action" "$url" 2>/dev/null)
  local status="TIMEOUT"
  local verdict=""
  if echo "$out" | grep -q "收到终态 status="; then
    status=$(echo "$out" | grep -o '收到终态 status=[a-z]*' | head -1 | cut -d= -f2)
    verdict=$(echo "$out" | grep -E "必填|验收要点" | head -0)
    local missing
    missing=$(echo "$out" | grep -c "✗")
    local errline
    errline=$(echo "$out" | grep -o '"errorCode": "[^"]*"' | head -1)
    verdict="[验收✗x${missing}] ${errline}"
  elif echo "$out" | grep -q "回执失败"; then
    status="REPLY_FAIL"
    verdict=$(echo "$out" | grep -o 'error=.*' | head -1 | cut -c1-90)
  fi
  printf "%-10s %-8s %-12s %s\n" "$platform" "$action" "$status" "$verdict"
}

echo "── 批次A：hb 三线 ──"
run_one facebook account "https://www.facebook.com/afad"
run_one facebook post "https://www.facebook.com/groups/291053670994201/posts/28228305413508985/"
run_one facebook group "https://www.facebook.com/groups/categories/"
run_one x account "https://x.com/elonmusk"
run_one x post "https://x.com/SwingTraderAdi/status/2118035317689369086"
run_one reddit account "https://www.reddit.com/user/shopify/"
run_one reddit post "https://www.reddit.com/r/BoyDinnerDiaries/comments/1xoatqp/fiancé_wants_a_month_break_no_contact_i_am/"
run_one reddit group "https://www.reddit.com/r/AmITheJerk/"
echo "── 批次B：扩展平台 ──"
run_one threads account "https://www.threads.net/@barkleyhsiao"
run_one threads post "https://www.threads.net/@whiskey_food_vlog/post/DfU0EDaE8Oi"
run_one youtube account "https://www.youtube.com/@NBCNews"
run_one youtube post "https://www.youtube.com/watch?v=ID6zwXCEC5A"
run_one instagram account "https://www.instagram.com/instagram/"
run_one instagram post "https://www.instagram.com/p/DfW34MtkoCD//"
echo "── 完成 ──"
