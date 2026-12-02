import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { createRequire } from 'node:module';
import {
  access, chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readFile,
  readdir, readlink, rm, unlink, writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, resolve, sep } from 'node:path';

// No epochs or lossy substitutions: the final Debian revision becomes Release.
export function rpmVersion(version) {
  if (typeof version !== 'string' || !/^[0-9][0-9A-Za-z.+~]*(?:-[0-9A-Za-z.+~]+)?$/.test(version)) {
    throw new Error(`Unsupported Debian/RPM version: ${version}`);
  }
  const split = version.lastIndexOf('-');
  return split === -1 ? { version, release: '1' } : { version: version.slice(0, split), release: version.slice(split + 1) };
}

export function rpmPackages({ version, sysakVersion, gxVersion, agentSightVersion }) {
  const entries = [
    ['sysak', sysakVersion, `sysak/sysak_${sysakVersion}_amd64.deb`],
    ['gx', gxVersion, `gx_${gxVersion}_amd64.deb`],
    ['sysom-agentsight-runtime', agentSightVersion, `sysom-agentsight-runtime_${agentSightVersion}_amd64.deb`],
    ['sysagent-idc', version, `sysagent-idc_${version}_amd64.deb`],
  ].map(([name, debVersion, deb]) => {
    const mapped = rpmVersion(debVersion);
    return { name, debVersion, deb, ...mapped, rpm: `rpm/${name}-${mapped.version}-${mapped.release}.x86_64.rpm` };
  });
  // These are the verified companions supported by this app, not floating pins.
  if (`${entries[1].version}-${entries[1].release}` !== '0.6.5-2' ||
      `${entries[2].version}-${entries[2].release}` !== '0.16.0-1') {
    throw new Error('The application requires GX 0.6.5-2 and AgentSight 0.16.0-1');
  }
  return entries;
}

export function rpmDependencies(name, { sysakVersion, agentSightGlibc = '2.38' } = {}) {
  if (!/^2\.\d+$/.test(agentSightGlibc)) throw new Error('Invalid AgentSight glibc version');
  switch (name) {
    case 'sysak': return ['python3', 'elfutils-libelf', 'libgcc', 'libstdc++', 'zlib'];
    case 'gx': return ['glibc >= 2.27', 'zlib', 'libzstd'];
    case 'sysom-agentsight-runtime':
      return [`glibc >= ${agentSightGlibc}`, 'elfutils-libelf', 'libgcc', 'libstdc++', 'zlib', 'python3', 'systemd'];
    case 'sysagent-idc': {
      const sysak = rpmVersion(sysakVersion);
      return [
        'sysom-agentsight-runtime = 0.16.0-1', 'gx = 0.6.5-2', `sysak = ${sysak.version}-${sysak.release}`,
        'glibc >= 2.27', 'gtk3', 'libnotify', 'nss', 'libXScrnSaver', 'libXtst', 'xdg-utils',
        'at-spi2-core', 'libuuid', 'libsecret', 'python3 >= 3.9', 'coreutils', 'systemd', 'chkconfig',
      ];
    }
    default: throw new Error(`Unknown RPM package: ${name}`);
  }
}

export function escapeSpec(value) {
  if (typeof value !== 'string' || /[\0\r]/.test(value)) throw new Error('Invalid spec text');
  return value.replaceAll('%', '%%');
}

export function shellQuote(value) {
  if (typeof value !== 'string' || /[\0\r\n]/.test(value)) throw new Error('Invalid shell path');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function validatePayloadPath(path) {
  // RPM's file list is glob-aware. Fail closed on ambiguous names rather than
  // allowing a literal path to select unrelated payloads. Percent is supported.
  if (!path.startsWith('/') || /[\x00-\x1f\x7f"\\*?\[\]]/.test(path) || posix.normalize(path) !== path) {
    throw new Error(`Unsafe RPM payload path: ${path}`);
  }
}

const sharedDirectories = new Set([
  '/', '/etc', '/etc/systemd', '/etc/systemd/system', '/opt', '/usr', '/usr/bin',
  '/usr/include', '/usr/lib', '/usr/lib64', '/usr/lib/systemd', '/usr/lib/systemd/system',
  '/usr/local', '/usr/share', '/usr/share/doc', '/usr/share/sysom',
  '/usr/share/applications', '/usr/share/icons', '/usr/share/icons/hicolor',
]);

const privateRoots = {
  sysak: ['/usr/local/sysak', '/etc/sysak', '/usr/share/doc/sysak'],
  gx: ['/usr/share/gx', '/usr/share/doc/gx'],
  'sysom-agentsight-runtime': ['/usr/share/sysom/agentsight-runtime', '/usr/share/doc/sysom-agentsight-runtime'],
  'sysagent-idc': ['/opt/SysAgent管家', '/usr/share/doc/sysagent-idc'],
};

export function rpmFileList(name, entries) {
  if (!privateRoots[name]) throw new Error(`Unknown RPM package: ${name}`);
  return entries.flatMap(entry => {
    validatePayloadPath(entry.path);
    if (!['file', 'directory', 'symlink'].includes(entry.type) || !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o7777) {
      throw new Error('Invalid payload entry');
    }
    if (entry.type !== 'directory' && sharedDirectories.has(entry.path)) throw new Error(`Payload replaces a shared directory: ${entry.path}`);
    if (entry.type === 'directory' && !privateRoots[name].some(root => entry.path === root || entry.path.startsWith(`${root}/`))) return [];
    const mode = name === 'sysagent-idc' && entry.path === '/opt/SysAgent管家/chrome-sandbox' ? 0o4755 : entry.mode;
    const flags = entry.type === 'directory' ? '%dir ' :
      ((name === 'gx' && entry.path === '/etc/libgx.yaml') || (name === 'sysak' && entry.path === '/etc/sysak/livetrace.conf')) ? '%config(noreplace) ' : '';
    return [`${flags}%attr(${mode.toString(8).padStart(4, '0')},root,root) "${escapeSpec(entry.path)}"`];
  }).join('\n');
}

const appPreflight = `set -eu
if ! /usr/bin/python3 -I -B -c 'import os; fd = os.pidfd_open(os.getpid(), 0); os.close(fd)'; then
    printf '%s\\n' 'SysAgent: Python os.pidfd_open and usable kernel pidfds are required; no fallback is used.' >&2
    exit 1
fi
`;

// This deliberately does not source or execute the Debian maintainer scripts.
// LiveTrace is extracted in isolation, with links/traversal checked first, and
// only a directory marked as created by this RPM can be replaced or removed.
const sysakPost = `set -eu
if [ "\${INSTALL_DIAGNOSIS_ONLY:-0}" != 1 ]; then
    /usr/bin/python3 -I -B - <<'SYSAK_RPM_LIVETRACE'
import os
import pathlib
import shutil
import tarfile
import tempfile

root = pathlib.Path('/usr/local/sysak/.sysak_components/tools')
archive = root / 'liveTrace.tar.gz'
target = root / 'liveTrace'
marker = root / '.sysagent-rpm-livetrace'
for parent in (root, *root.parents):
    if parent.is_symlink() or not parent.is_dir() or parent.stat().st_uid != 0 or parent.stat().st_mode & 0o022:
        raise RuntimeError('unsafe SysAK ancestor')
if archive.exists():
    if archive.is_symlink() or not archive.is_file():
        raise RuntimeError('unsafe LiveTrace archive')
    if os.path.lexists(marker) and (marker.is_symlink() or not marker.is_file() or marker.read_bytes() != b'sysak-rpm\\n'):
        raise RuntimeError('unsafe LiveTrace ownership marker')
    if os.path.lexists(target) and (target.is_symlink() or not target.is_dir() or not marker.is_file()):
        raise RuntimeError('refusing to replace an unowned LiveTrace')
    scratch = pathlib.Path(tempfile.mkdtemp(prefix='.livetrace-rpm-', dir=str(root)))
    try:
        with tarfile.open(str(archive), 'r:gz') as tar:
            members = tar.getmembers()
            links = set()
            link_targets = []
            names = []
            seen = set()
            regular = {pathlib.PurePosixPath(item.name) for item in members if item.isfile()}
            for item in members:
                name = pathlib.PurePosixPath(item.name)
                if name in seen or item.uid != 0 or item.gid != 0 or item.mode & 0o6000:
                    raise RuntimeError('unsafe LiveTrace archive metadata')
                seen.add(name)
                if name.is_absolute() or '..' in name.parts or not name.parts or name.parts[0] != 'liveTrace':
                    raise RuntimeError('unsafe LiveTrace archive path')
                if not (item.isfile() or item.isdir() or item.issym() or item.islnk()):
                    raise RuntimeError('unsupported LiveTrace archive entry')
                names.append(name)
                if item.issym() or item.islnk():
                    link = pathlib.PurePosixPath(item.linkname)
                    if link.is_absolute():
                        raise RuntimeError('unsafe LiveTrace archive link')
                    resolved = os.path.normpath(str(name.parent / link) if item.issym() else str(link))
                    if resolved != 'liveTrace' and not resolved.startswith('liveTrace/'):
                        raise RuntimeError('unsafe LiveTrace archive link')
                    links.add(name)
                    link_targets.append((name, link, item.issym()))
                    if item.islnk() and pathlib.PurePosixPath(resolved) not in regular:
                        raise RuntimeError('LiveTrace hardlink target is not a regular archive member')
            for name, link, symlink in link_targets:
                current = name.parent if symlink else pathlib.PurePosixPath()
                for part in link.parts:
                    current = current.parent if part == '..' else current / part
                    if current in links:
                        raise RuntimeError('LiveTrace archive contains a link chain')
            if any(parent in links for name in names for parent in name.parents):
                raise RuntimeError('LiveTrace archive writes through a link')
            tar.extractall(str(scratch), members=members)
        staged = scratch / 'liveTrace'
        if staged.is_symlink() or not staged.is_dir():
            raise RuntimeError('missing LiveTrace archive root')
        if target.exists():
            shutil.rmtree(str(target))
        staged.rename(target)
        with marker.open('w') as file:
            file.write('sysak-rpm\\n')
        marker.chmod(0o644)
    finally:
        shutil.rmtree(str(scratch))
SYSAK_RPM_LIVETRACE
fi
`;

const sysakPreun = `set -eu
if [ "$1" -eq 0 ] && [ -d /run/systemd/system ]; then
    systemctl stop sysak_livetrace.service || true
fi
`;
const sysakPostun = `set -eu
if [ "$1" -eq 0 ]; then
    /usr/bin/python3 -I -B - <<'SYSAK_RPM_REMOVE'
import pathlib
import shutil
root = pathlib.Path('/usr/local/sysak/.sysak_components/tools')
marker = root / '.sysagent-rpm-livetrace'
if all(parent.is_dir() and not parent.is_symlink() for parent in (root, *root.parents)):
    target = root / 'liveTrace'
    if marker.is_file() and not marker.is_symlink() and marker.read_bytes() == b'sysak-rpm\\n':
        if target.is_dir() and not target.is_symlink():
            shutil.rmtree(str(target))
        marker.unlink()
SYSAK_RPM_REMOVE
    if [ -d /run/systemd/system ]; then systemctl daemon-reload || true; fi
fi
`;

export function renderRpmSpec({ pkg, payload, entries, sysakVersion, agentSightGlibc, afterInstall = '', afterRemove = '' }) {
  const { version, release } = rpmVersion(pkg.debVersion);
  if (pkg.version !== version || pkg.release !== release) throw new Error('RPM version mapping mismatch');
  const dependencies = rpmDependencies(pkg.name, { sysakVersion, agentSightGlibc });
  const files = rpmFileList(pkg.name, entries);
  if (!files) throw new Error(`Empty payload for ${pkg.name}`);
  let hooks = '';
  let scriptDependencies = '';
  if (pkg.name === 'sysagent-idc') {
    if (!afterInstall.trim() || !afterRemove.trim()) throw new Error('Application requires full repository install/removal hooks');
    hooks = `%pre\n${escapeSpec(appPreflight)}\n%post\nset -- configure\n${escapeSpec(afterInstall)}\n%preun\nif [ "$1" -eq 0 ]; then\n    set -- remove\n${escapeSpec(afterRemove)}\nfi\n`;
    scriptDependencies = 'Requires(pre): python3 >= 3.9\nRequires(post): python3 >= 3.9, coreutils, systemd, chkconfig\nRequires(preun): coreutils, systemd, chkconfig\n';
  } else if (pkg.name === 'sysom-agentsight-runtime') {
    hooks = `%post\nset -eu\n/usr/bin/python3 -I -B /usr/share/sysom/agentsight-runtime/agentsight-collection.py setup\n\n%preun\nset -eu\nif [ "$1" -eq 0 ]; then\n    /usr/bin/python3 -I -B /usr/share/sysom/agentsight-runtime/agentsight-collection.py disable\nfi\n`;
    scriptDependencies = 'Requires(post): python3, systemd\nRequires(preun): python3, systemd\n';
  } else if (pkg.name === 'sysak') {
    hooks = `%post\n${escapeSpec(sysakPost)}\n%preun\n${escapeSpec(sysakPreun)}\n%postun\n${escapeSpec(sysakPostun)}`;
    scriptDependencies = 'Requires(post): python3\nRequires(preun): systemd\nRequires(postun): python3, systemd\n';
  }
  return `%global debug_package %{nil}
%global _enable_debug_packages 0
%global _build_id_links none
%global __strip /bin/true
%global __os_install_post %{nil}
%global __spec_install_post %{nil}
%global _rpmformat 4
%global _binary_payload w9.gzdio
%global _binary_filedigest_algorithm 8
%global _rpmfilename %{ARCH}/%{NAME}-%{VERSION}-%{RELEASE}.%{ARCH}.rpm
Name: ${pkg.name}
Version: ${version}
Release: ${release}
Summary: Offline ${pkg.name} package for SysAgent
License: LicenseRef-Bundled
BuildArch: x86_64
AutoReqProv: yes
Requires: ${dependencies.join(', ')}
${scriptDependencies}
%description
Locally repackaged verified Debian payload. Original binary ABI requirements
are retained; no private loader or libc replacement is provided.

%prep
%build
%install
mkdir -p -- "%{buildroot}"
cp -a -- ${escapeSpec(shellQuote(`${payload}/.`))} "%{buildroot}/"

${hooks}
%files
%defattr(-,root,root,-)
${files}
`;
}

export function renderRpmInstaller(template, options) {
  const packages = rpmPackages(options);
  const replacements = {
    SYSAK: packages[0], GX: packages[1], AGENTSIGHT: packages[2], SYSAGENT: packages[3], SYSOM: packages[3],
  };
  let result = template;
  for (const [key, pkg] of Object.entries(replacements)) {
    result = result.replaceAll(`@${key}_RPM@`, pkg.rpm).replaceAll(`@${key}_VERSION@`, pkg.debVersion);
  }
  const floor = options.glibcMin ?? '2.38';
  if (!/^2\.\d+$/.test(floor)) throw new Error('Invalid installer glibc floor');
  result = result.replaceAll('@GLIBC_MIN@', floor);
  if (/@[A-Za-z0-9_]+@/.test(result)) throw new Error('Unresolved RPM installer template placeholder');
  for (const key of ['SYSAK', 'GX', 'AGENTSIGHT', 'SYSAGENT']) {
    if (!template.includes(`@${key}_RPM@`)) throw new Error(`Missing RPM installer artifact placeholder: ${replacements[key].name}`);
  }
  return result;
}

async function safeDirectory(directory) {
  for (let current = directory; ; current = dirname(current)) {
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe directory: ${current}`);
    if (dirname(current) === current) break;
  }
}

async function regularFile(file) {
  await safeDirectory(dirname(file));
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size === 0) throw new Error(`Unsafe/nonregular file: ${file}`);
  return stat;
}

async function digest(file) {
  await regularFile(file);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size === 0) throw new Error(`Unsafe file: ${file}`);
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      bytes += bytesRead;
    }
    const after = await handle.stat();
    if (before.size !== bytes || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error(`File changed while hashing: ${file}`);
    }
    return hash.digest('hex');
  } finally { await handle.close(); }
}

async function absent(file) {
  try { await lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new Error(`RPM output already exists: ${file}`);
}

function run(command, args, cwd, inherit = false) {
  const result = spawnSync(command, args, {
    cwd, shell: false, encoding: 'utf8', maxBuffer: 1024 * 1024,
    stdio: inherit ? 'inherit' : 'pipe', env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error) throw new Error(`Cannot start ${command}: ${result.error.message}`);
  if (result.signal || result.status !== 0) throw new Error(`${command} failed (${result.signal || result.status})`);
  return result.stdout ?? '';
}

export function validateDebMetadata(text, pkg) {
  const fields = new Map();
  for (const line of text.trim().split('\n')) {
    const match = /^(Package|Version|Architecture): (\S+)$/.exec(line);
    if (!match || fields.has(match[1])) throw new Error(`Invalid deb metadata: ${pkg.name}`);
    fields.set(match[1], match[2]);
  }
  if (fields.size !== 3 || fields.get('Package') !== pkg.name || fields.get('Version') !== pkg.debVersion || fields.get('Architecture') !== 'amd64') {
    throw new Error(`Deb metadata mismatch: expected ${pkg.name} ${pkg.debVersion} amd64`);
  }
}

async function payloadEntries(payload) {
  const entries = [];
  async function walk(directory) {
    for (const name of (await readdir(directory)).sort()) {
      const file = join(directory, name);
      const path = `/${file.slice(payload.length + 1).split(sep).join('/')}`;
      validatePayloadPath(path);
      const stat = await lstat(file);
      const type = stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'symlink' : stat.isFile() ? 'file' : null;
      if (!type) throw new Error(`Unsupported payload file: ${path}`);
      // Never walk links, including links to host paths. Their bytes are retained.
      if (type === 'symlink' && /[\0\r\n]/.test(await readlink(file))) throw new Error(`Unsafe payload symlink: ${path}`);
      entries.push({ path, type, mode: stat.mode & 0o7777 });
      if (type === 'directory') await walk(file);
    }
  }
  await walk(payload);
  return entries;
}

export function parseGlibcFloor(symbols) {
  const versions = [...symbols.matchAll(/\bUND\b[^\n]*@GLIBC_(\d+)\.(\d+)/g)].map(match => [Number(match[1]), Number(match[2])]);
  if (versions.length === 0) throw new Error('No dynamic glibc dependencies found in AgentSight');
  versions.sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  return versions[0].join('.');
}

export async function buildRpms({ root, output, version, sysakVersion, gxVersion, agentSightVersion, agentSightDirectory = process.env.SYSAGENT_RPM_AGENTSIGHT_DIR }) {
  if (![root, output].every(value => typeof value === 'string' && isAbsolute(value))) throw new Error('RPM root and output must be absolute paths');
  root = resolve(root);
  output = resolve(output);
  const options = { version, sysakVersion, gxVersion, agentSightVersion };
  const packages = rpmPackages(options);
  await safeDirectory(root);
  await safeDirectory(output);
  const rpmOutput = join(output, 'rpm');
  try { await safeDirectory(rpmOutput); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const artifacts = [...packages.map(pkg => pkg.rpm), 'install-rpms.sh'];
  for (const name of artifacts) await absent(join(output, name));
  for (const pkg of packages) await regularFile(join(output, pkg.deb));
  const hooks = {};
  for (const [key, name] of [['afterInstall', 'after-install.sh'], ['afterRemove', 'after-remove.sh'], ['template', 'install-rpms.sh']]) {
    const file = join(root, 'sysagent-idc/build', name);
    await regularFile(file);
    hooks[key] = await readFile(file, 'utf8');
  }
  let compatibleRuntime;
  let agentSightGlibc = '2.38';
  if (agentSightDirectory) {
    if (!isAbsolute(agentSightDirectory)) throw new Error('AgentSight RPM directory must be absolute');
    const require = createRequire(join(root, 'package.json'));
    const { verifyAgentSightPackage } = require(join(root, 'sysagent-idc/electron/agentsight-deployment.cjs'));
    compatibleRuntime = await verifyAgentSightPackage(agentSightDirectory);
    if (compatibleRuntime.manifest.version !== agentSightVersion) throw new Error('AgentSight RPM version mismatch');
    agentSightGlibc = parseGlibcFloor(run('readelf', ['--dyn-syms', '--wide', compatibleRuntime.binary], output));
  }
  const glibcMin = `2.${Math.max(32, Number(agentSightGlibc.split('.')[1]))}`;
  const installer = renderRpmInstaller(hooks.template, { ...options, glibcMin });
  const rpmbuild = process.env.SYSAGENT_RPMBUILD || 'rpmbuild';
  if (process.env.SYSAGENT_RPMBUILD) {
    if (!isAbsolute(rpmbuild) || /[\0\r\n]/.test(rpmbuild)) throw new Error('SYSAGENT_RPMBUILD must be an absolute executable path');
    await regularFile(rpmbuild);
    await access(rpmbuild, constants.X_OK);
  }
  // Same filesystem for atomic, exclusive publication. Only this scratch is
  // removed on error; already published files are never recursively deleted.
  const scratch = await mkdtemp(join(dirname(output), '.sysagent-rpm-'));
  try {
    const built = [];
    for (const pkg of packages) {
      const topdir = join(scratch, pkg.name);
      for (const directory of ['BUILD', 'BUILDROOT', 'RPMS', 'SOURCES', 'SPECS', 'SRPMS', 'payload']) {
        await mkdir(join(topdir, directory), { recursive: true });
      }
      const source = join(output, pkg.deb);
      const originalHash = await digest(source);
      const snapshot = join(topdir, 'SOURCES', `${pkg.name}.deb`);
      await copyFile(source, snapshot, constants.COPYFILE_EXCL);
      if (await digest(snapshot) !== originalHash || await digest(source) !== originalHash) throw new Error(`Deb changed during snapshot: ${pkg.name}`);
      validateDebMetadata(run('dpkg-deb', ['-f', snapshot, 'Package', 'Version', 'Architecture'], scratch), pkg);
      const payload = join(topdir, 'payload');
      run('dpkg-deb', ['-x', snapshot, payload], scratch);
      if (await digest(snapshot) !== originalHash) throw new Error(`Deb changed during extraction: ${pkg.name}`);
      if (pkg.name === 'sysom-agentsight-runtime' && compatibleRuntime) {
        const runtime = join(payload, 'usr/share/sysom/agentsight-runtime');
        await copyFile(compatibleRuntime.binary, join(runtime, 'agentsight'));
        await chmod(join(runtime, 'agentsight'), 0o755);
        const manifest = join(agentSightDirectory, 'manifest.json');
        await regularFile(manifest);
        await copyFile(manifest, join(runtime, 'manifest.json'));
        await chmod(join(runtime, 'manifest.json'), 0o644);
        const require = createRequire(join(root, 'package.json'));
        await require(join(root, 'sysagent-idc/electron/agentsight-deployment.cjs')).verifyAgentSightPackage(runtime);
      }
      const entries = await payloadEntries(payload);
      if (pkg.name === 'gx') {
        for (const entry of entries) {
          if (entry.type !== 'file' || !/\.so(?:\.[0-9.]+)?$/.test(entry.path)) continue;
          const file = join(payload, entry.path);
          const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const header = Buffer.alloc(20);
            await handle.read(header, 0, header.length, 0);
            if (header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
                header[4] === 2 && header[5] === 1 && header.readUInt16LE(16) === 3 && header.readUInt16LE(18) === 62) {
              // RPM 4.11 detects shared-library Provides only for executable ELF files.
              entry.mode |= 0o111;
              await chmod(file, entry.mode);
            }
          } finally { await handle.close(); }
        }
      }
      const spec = renderRpmSpec({ pkg, payload, entries, sysakVersion, agentSightGlibc, ...hooks });
      const specFile = join(topdir, 'SPECS', `${pkg.name}.spec`);
      await writeFile(specFile, spec, { flag: 'wx', mode: 0o600 });
      const rpm = join(topdir, 'RPMS/x86_64', pkg.rpm.slice('rpm/'.length));
      built.push({ source: rpm, name: pkg.rpm, topdir, specFile });
    }
    // Validate the entire local input batch before invoking the RPM builder.
    for (const item of built) {
      // _topdir is a macro value, not a shell argument; percent must be escaped.
      run(rpmbuild, ['-bb', '--define', `_topdir ${escapeSpec(item.topdir)}`, item.specFile], scratch, true);
      item.hash = await digest(item.source); // Wrappers need only rpmbuild, never rpm -i/-q.
    }
    const installerFile = join(scratch, 'install-rpms.sh');
    await writeFile(installerFile, installer, { flag: 'wx', mode: 0o755 });
    built.push({ source: installerFile, name: 'install-rpms.sh', hash: await digest(installerFile) });
    await mkdir(rpmOutput, { recursive: true });
    await safeDirectory(rpmOutput);
    // Recheck the complete set before publishing; link is the final no-clobber
    // guard even if another build races this one after the check.
    for (const name of artifacts) await absent(join(output, name));
    for (const item of built) {
      await chmod(item.source, item.name.endsWith('.sh') ? 0o755 : 0o644);
      if (await digest(item.source) !== item.hash) throw new Error(`RPM changed before publication: ${item.name}`);
      const destination = join(output, item.name);
      await link(item.source, destination);
      await unlink(item.source); // Public artifact remains a single-link file.
      if (await digest(destination) !== item.hash) throw new Error(`Published RPM hash mismatch: ${item.name}`);
    }
    return artifacts;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
