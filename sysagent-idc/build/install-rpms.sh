#!/bin/sh
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
collection=0
check_only=0
for option in "$@"; do
    case "$option" in
        --check) [ "$check_only" = 0 ] || exit 2; check_only=1 ;;
        --enable-agent-collection) [ "$collection" = 0 ] || exit 2; collection=1 ;;
        *) printf '%s\n' '用法：sh install-rpms.sh [--check] [--enable-agent-collection]' >&2; exit 2 ;;
    esac
done
sysak="$HERE/@SYSAK_RPM@"
gx="$HERE/@GX_RPM@"
agentsight="$HERE/@AGENTSIGHT_RPM@"
sysagent="$HERE/@SYSAGENT_RPM@"
for package in "$sysak" "$gx" "$agentsight" "$sysagent"; do
    if [ ! -f "$package" ] || [ -L "$package" ] || [ ! -r "$package" ]; then
        printf '缺少或无法读取配套 RPM：%s\n' "$package" >&2
        exit 1
    fi
done
[ "$(uname -m)" = x86_64 ] || { printf '%s\n' '此发布件只适用于 x86_64。' >&2; exit 1; }
for tool in rpm python3 sha256sum getconf; do
    command -v "$tool" >/dev/null 2>&1 || { printf '缺少系统工具：%s\n' "$tool" >&2; exit 1; }
done
python3 -I -B - "$HERE" "$(getconf GNU_LIBC_VERSION)" <<'CHECK'
import os
import pathlib
import re
import sys
root = pathlib.Path(sys.argv[1])
match = re.fullmatch(r'glibc (\d+)\.(\d+)', sys.argv[2])
floor = tuple(map(int, '@GLIBC_MIN@'.split('.')))
if not match or tuple(map(int, match.groups())) < floor:
    raise SystemExit('此 RPM 发布件要求 glibc>=@GLIBC_MIN@；请使用兼容系统和运行库，不能强制安装或替换系统 glibc。')
try:
    fd = os.pidfd_open(os.getpid(), 0)
    os.close(fd)
except (AttributeError, OSError):
    raise SystemExit('IDC 服务要求 Python>=3.9 且内核支持 pidfd；未修改系统。')
entries = (root / 'SHA256SUMS').read_text().splitlines()
names = set()
for line in entries:
    match = re.fullmatch(r'[0-9a-f]{64}  (.+)', line)
    if not match:
        raise SystemExit('SHA256SUMS 格式无效。')
    name = match[1]
    path = pathlib.PurePosixPath(name)
    if path.is_absolute() or '..' in path.parts or name in names or '\\' in name:
        raise SystemExit('SHA256SUMS 包含不安全路径。')
    source = root / name
    if source.is_symlink() or not source.is_file() or not source.resolve().is_relative_to(root.resolve()):
        raise SystemExit('校验文件缺失或路径不安全。')
    names.add(name)
required = {'@SYSAK_RPM@', '@GX_RPM@', '@AGENTSIGHT_RPM@', '@SYSAGENT_RPM@', 'install-rpms.sh', 'install.sh'}
if not required <= names:
    raise SystemExit('校验清单未覆盖全部 RPM 和安装脚本。')
CHECK
(cd "$HERE" && sha256sum --strict --check SHA256SUMS)
for package in "$sysak" "$gx" "$agentsight" "$sysagent"; do
    [ "$(rpm -qp --qf '%{ARCH}' "$package")" = x86_64 ] || exit 1
    rpm --checksig --nosignature "$package"
done
rpm --upgrade --test --replacepkgs "$sysak" "$gx" "$agentsight" "$sysagent"
if [ "$check_only" = 1 ]; then
    printf '%s\n' 'RPM、ABI 和本机依赖检查通过；未安装、未启动服务。'
    exit 0
fi
if [ "$(id -u)" -ne 0 ]; then
    exec sudo sh "$HERE/install-rpms.sh" "$@"
fi
uid=${SYSOM_IDC_UID-${SUDO_UID-}}
case "$uid" in ''|0*|*[!0-9]*) printf '%s\n' '请通过普通用户 sudo 执行，或设置 SYSOM_IDC_UID 为已授权普通用户的数字 UID。' >&2; exit 2 ;; esac
export SYSOM_IDC_UID="$uid"
if [ "$collection" = 1 ]; then
    printf '%s\n' '你已选择主机级 AgentSight 真实调用采集：可能捕获其他进程的明文、参数及会话并保存到本机；不具备严格进程隔离。该选项不产生模型调用费用。'
fi
printf '%s\n' '安装本地 SysAK、GX、AgentSight 与 SysAgent RPM；不联网下载。缺少系统依赖时停止，请先准备目标系统的依赖包。'
rpm --upgrade --replacepkgs "$sysak" "$gx" "$agentsight" "$sysagent"
if [ "$collection" = 1 ]; then
    /usr/bin/python3 -I /usr/share/sysom/agentsight-runtime/agentsight-collection.py enable --uid "$uid" --accept-host-capture
fi
printf '%s\n' '安装完成。AgentSight 采集默认关闭；DCGM/GPU 仍需要目标主机的驱动与硬件。'
