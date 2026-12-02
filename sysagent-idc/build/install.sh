#!/bin/sh
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if command -v rpm >/dev/null 2>&1 && { [ -f /etc/redhat-release ] || [ -f /etc/alinux-release ]; }; then
    exec sh "$HERE/install-rpms.sh" "$@"
elif command -v dpkg >/dev/null 2>&1; then
    exec sh "$HERE/install-debs.sh" "$@"
else
    printf '%s\n' '未识别到支持的系统：Debian/Ubuntu 或 CentOS/Alibaba Cloud Linux（RPM）。' >&2
    exit 1
fi
