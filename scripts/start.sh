#!/bin/bash
# launchd 的启动入口（见 com.sunny.jira-triage-bot.plist）。
# launchd 不读终端里 export 的变量；配置只来自 .env。日志：data/logs/bot.log
set -e
# Node 24（官方 tar 包，只给 bot 用，全局 node 不变）：node:sqlite + FTS5 需要它。回退：删掉这一段
export PATH="$HOME/.local/node24/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
cd "$(dirname "$0")/.."
mkdir -p data/logs
# 超过 10MB 就轮转一次，只留一份旧日志
if [ -f data/logs/bot.log ] && [ "$(stat -f%z data/logs/bot.log)" -gt 10485760 ]; then
  mv -f data/logs/bot.log data/logs/bot.log.1
fi
echo "=== $(date '+%Y-%m-%d %H:%M:%S') starting" >> data/logs/bot.log
exec npx --no-install tsx src/index.ts >> data/logs/bot.log 2>&1
