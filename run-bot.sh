#!/bin/sh
# Supervisor bot Telegram. Log ke bot.log di direktori yang sama.
cd "$(dirname "$0")" || exit 1
while true; do
  echo "$(date -Is) starting telegram-bot" >> bot.log
  node bot.mjs >> bot.log 2>&1
  echo "$(date -Is) telegram-bot exited code $?, restart in 30s" >> bot.log
  sleep 30
done
