#!/bin/sh
cd "$(dirname "$0")" || exit 1
sh ./start.sh || {
  echo '启动没有完成，请查看上面的提示。按回车键关闭窗口。'
  read -r answer
  exit 1
}
