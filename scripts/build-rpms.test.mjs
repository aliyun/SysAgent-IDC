import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildRpms, escapeSpec, renderRpmInstaller, renderRpmSpec, rpmDependencies,
  rpmFileList, rpmPackages, rpmVersion, shellQuote, validateDebMetadata, parseGlibcFloor,
} from './build-rpms.mjs';

const versions = { version: '0.2.19', sysakVersion: '3.18.0+git32.1b76d6578', gxVersion: '0.6.5-2', agentSightVersion: '0.16.0' };
const packages = rpmPackages(versions);
const template = `#!/bin/sh
set -eu
SYSAK='@SYSAK_RPM@'
GX='@GX_RPM@'
AGENTSIGHT='@AGENTSIGHT_RPM@'
SYSAGENT='@SYSAGENT_RPM@'
# @SYSAK_VERSION@ @GX_VERSION@ @AGENTSIGHT_VERSION@ @SYSAGENT_VERSION@ @SYSOM_VERSION@
`;
const appHooks = {
  afterInstall: "#!/bin/sh\nset -eu\nprintf '%s\\n' 'full repo install hook %{never_expand}'\n",
  afterRemove: "#!/bin/sh\nset -eu\ncase \"${1:-remove}\" in remove|purge) ;; *) exit 0 ;; esac\nprintf '%s\\n' 'repo removal'\n",
};
function spec(name, overrides = {}) {
  return renderRpmSpec({
    pkg: packages.find(pkg => pkg.name === name), payload: "/safe/payload space ; quote' %{lua:no}/payload",
    entries: [{ path: '/usr/bin/inert', type: 'file', mode: 0o755 }],
    sysakVersion: versions.sysakVersion, ...appHooks, ...overrides,
  });
}

function write(file, contents, mode = 0o644) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents, { mode });
}

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'sysagent-rpm ; fixture-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'repo');
  const output = join(base, 'release');
  mkdirSync(output);
  write(join(root, 'sysagent-idc/build/after-install.sh'), appHooks.afterInstall);
  write(join(root, 'sysagent-idc/build/after-remove.sh'), appHooks.afterRemove);
  write(join(root, 'sysagent-idc/build/install-rpms.sh'), template);
  const payloads = {
    sysak: [
      { path: '/usr/bin/sysak', mode: 0o755, data: 'verified SysAK bytes' },
      { path: '/etc/sysak/livetrace.conf', mode: 0o644, data: 'preserve configuration' },
      { path: '/usr/local/sysak/.sysak_components/tools/liveTrace.tar.gz', mode: 0o644, data: 'inert tar; never extract at build time' },
    ],
    gx: [
      { path: '/usr/bin/gx', mode: 0o755, data: 'verified GX bytes' },
      { path: '/etc/libgx.yaml', mode: 0o600, data: 'private fixture config' },
      { path: '/usr/lib64/libgx.so', mode: 0o644, data: 'verified shared library' },
      { path: '/usr/share/gx/lib/libelf.so.1', link: 'libelf.so' },
    ],
    'sysom-agentsight-runtime': [
      { path: '/usr/share/sysom/agentsight-runtime/agentsight', mode: 0o755, data: 'verified AS bytes' },
      { path: '/usr/share/sysom/agentsight-runtime/agentsight-collection.py', mode: 0o755, data: 'inert Python; never execute' },
    ],
    'sysagent-idc': [
      { path: '/opt/SysAgent管家/sysagent-idc', mode: 0o755, data: 'verified Electron bytes' },
      { path: '/opt/SysAgent管家/chrome-sandbox', mode: 0o755, data: 'verified sandbox bytes' },
      { path: '/opt/SysAgent管家/resource %{lua:inert}.txt', mode: 0o640, data: 'literal percent in filename' },
      { path: '/usr/share/applications/sysagent-idc.desktop', mode: 0o644, data: 'inert desktop entry' },
    ],
  };
  for (const pkg of packages) {
    write(join(output, pkg.deb), JSON.stringify({
      name: pkg.name, version: pkg.debVersion, architecture: 'amd64', files: payloads[pkg.name],
      originalHooks: 'forbidden arbitrary maintainer hooks',
    }));
  }
  const calls = [];
  const specs = [];
  const oldOverride = process.env.SYSAGENT_RPMBUILD;
  delete process.env.SYSAGENT_RPMBUILD;
  const original = childProcess.spawnSync;
  t.after(() => {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
    if (oldOverride === undefined) delete process.env.SYSAGENT_RPMBUILD;
    else process.env.SYSAGENT_RPMBUILD = oldOverride;
  });
  const f = { base, root, output, calls, specs, behavior: {}, options: { root, output, ...versions } };
  childProcess.spawnSync = (command, args, options) => {
    calls.push({ command, args, options });
    assert.equal(options.shell, false);
    if (command === 'readelf') {
      assert.equal(options.cwd, output);
      assert.deepEqual(args.slice(0, 2), ['--dyn-syms', '--wide']);
      return { status: 0, stdout: '1: 0 FUNC GLOBAL DEFAULT UND symbol@GLIBC_2.17' };
    }
    assert.ok(options.cwd.startsWith(join(base, '.sysagent-rpm-')));
    if (command === 'dpkg-deb') {
      assert.ok(['-f', '-x'].includes(args[0]), 'Only inspect and extract debs, never install');
      const deb = JSON.parse(readFileSync(args[1], 'utf8'));
      if (f.behavior.dpkgFailure) return { status: 2, stdout: '' };
      if (args[0] === '-f') {
        assert.deepEqual(args.slice(2), ['Package', 'Version', 'Architecture']);
        return { status: 0, stdout: `Package: ${deb.name}\nVersion: ${deb.version}\nArchitecture: ${deb.architecture}\n` };
      }
      for (const entry of deb.files) {
        const file = join(args[2], entry.path);
        if (entry.link) {
          mkdirSync(dirname(file), { recursive: true });
          symlinkSync(entry.link, file);
        } else write(file, entry.base64 ? Buffer.from(entry.base64, 'base64') : entry.data, entry.mode);
      }
      return { status: 0, stdout: '' };
    }
    assert.equal(command, process.env.SYSAGENT_RPMBUILD || 'rpmbuild', 'No rpm query, installation, shell, Python or container calls are allowed');
    assert.equal(args[0], '-bb');
    assert.equal(args[1], '--define');
    const topdir = args[2].slice('_topdir '.length).replaceAll('%%', '%');
    const text = readFileSync(args[3], 'utf8');
    specs.push(text);
    assert.doesNotMatch(text, /forbidden arbitrary maintainer hooks/);
    const name = /^Name: (.+)$/m.exec(text)[1];
    const pkg = packages.find(pkg => pkg.name === name);
    if (f.behavior.beforeBuild) f.behavior.beforeBuild({ text, name, topdir });
    if (f.behavior.rpmFailure) return { status: 17 };
    const file = join(topdir, 'RPMS/x86_64', pkg.rpm.slice(4));
    if (f.behavior.missingRpm) return { status: 0 };
    if (f.behavior.symlinkRpm) {
      mkdirSync(dirname(file), { recursive: true });
      symlinkSync(join(output, pkg.deb), file);
    } else write(file, f.behavior.emptyRpm ? '' : `inert RPM ${name}; no install\n`);
    return { status: 0 };
  };
  syncBuiltinESMExports();
  return f;
}
function noScratch(f) {
  assert.equal(readdirSync(f.base).some(name => name.startsWith('.sysagent-rpm-')), false);
}
function changeDeb(f, pkg, change) {
  const file = join(f.output, pkg.deb);
  const deb = JSON.parse(readFileSync(file, 'utf8'));
  change(deb);
  writeFileSync(file, JSON.stringify(deb));
}

test('version mapping preserves +git, revisions and ordering characters', () => {
  for (const [input, expected] of [
    ['0.2.19', { version: '0.2.19', release: '1' }],
    ['0.6.5-2', { version: '0.6.5', release: '2' }],
    ['3.18.0+git32.1b76d6578', { version: '3.18.0+git32.1b76d6578', release: '1' }],
    ['1.0~rc1-3.el7', { version: '1.0~rc1', release: '3.el7' }],
  ]) assert.deepEqual(rpmVersion(input), expected);
  for (const invalid of [undefined, '', 'v1', '1:2.3', '1.0-', '1.0-a-b', '1/../../etc', '1\nRelease: 2', '1%{lua:bad}', '1;id', '1_2']) {
    assert.throws(() => rpmVersion(invalid), /Unsupported/);
  }
  assert.deepEqual(packages.map(pkg => pkg.rpm), [
    'rpm/sysak-3.18.0+git32.1b76d6578-1.x86_64.rpm', 'rpm/gx-0.6.5-2.x86_64.rpm',
    'rpm/sysom-agentsight-runtime-0.16.0-1.x86_64.rpm', 'rpm/sysagent-idc-0.2.19-1.x86_64.rpm',
  ]);
  for (const invalid of [{ gxVersion: '0.6.5' }, { agentSightVersion: '0.15.0' }]) {
    assert.throws(() => rpmPackages({ ...versions, ...invalid }), /application requires/);
  }
});

test('same-version compatible runtime replaces only the RPM payload and manifest', async t => {
  const f = fixture(t);
  const candidate = join(f.base, 'candidate');
  write(join(candidate, 'agentsight'), 'compatible native bytes', 0o755);
  write(join(candidate, 'manifest.json'), JSON.stringify({ version: '0.16.0' }));
  write(join(f.root, 'sysagent-idc/electron/agentsight-deployment.cjs'), `
const fs = require('node:fs');
const path = require('node:path');
exports.verifyAgentSightPackage = async directory => ({ binary: path.join(directory, 'agentsight'), manifest: JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8')) });
`);
  f.behavior.beforeBuild = ({ name, topdir, text }) => {
    if (name !== 'sysom-agentsight-runtime') return;
    assert.match(text, /Requires: glibc >= 2\.17/);
    assert.equal(readFileSync(join(topdir, 'payload/usr/share/sysom/agentsight-runtime/agentsight'), 'utf8'), 'compatible native bytes');
    assert.equal(JSON.parse(readFileSync(join(topdir, 'payload/usr/share/sysom/agentsight-runtime/manifest.json'), 'utf8')).version, '0.16.0');
  };
  await buildRpms({ ...f.options, agentSightDirectory: candidate });
  assert.equal(JSON.parse(readFileSync(join(f.output, packages[2].deb), 'utf8')).files[0].data, 'verified AS bytes');
});

test('GX shared ELF library modes enable automatic RPM Provides without changing bytes', async t => {
  const f = fixture(t);
  const bytes = Buffer.alloc(64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]).copy(bytes);
  bytes.writeUInt16LE(3, 16);
  bytes.writeUInt16LE(62, 18);
  changeDeb(f, packages[1], deb => deb.files.push({ path: '/usr/share/gx/lib/private.so.1', mode: 0o644, base64: bytes.toString('base64') }));
  const original = readFileSync(join(f.output, packages[1].deb));
  f.behavior.beforeBuild = ({ name, topdir, text }) => {
    if (name !== 'gx') return;
    const file = join(topdir, 'payload/usr/share/gx/lib/private.so.1');
    assert.equal(statSync(file).mode & 0o777, 0o755);
    assert.deepEqual(readFileSync(file), bytes);
    assert.match(text, /%attr\(0755,root,root\) "\/usr\/share\/gx\/lib\/private\.so\.1"/);
    assert.equal(statSync(join(topdir, 'payload/usr/lib64/libgx.so')).mode & 0o777, 0o644);
  };
  await buildRpms(f.options);
  assert.deepEqual(readFileSync(join(f.output, packages[1].deb)), original);
});

test('compatible runtime ABI is derived from ELF symbols, not relabeled', () => {
  assert.equal(parseGlibcFloor('1: 0 FUNC GLOBAL DEFAULT UND malloc@GLIBC_2.2.5\n2: 0 FUNC GLOBAL DEFAULT UND stat@GLIBC_2.28\n'), '2.28');
  assert.equal(parseGlibcFloor('1: 0 FUNC GLOBAL DEFAULT UND symbol@GLIBC_2.38\n2: 0 FUNC WEAK DEFAULT UND symbol@GLIBC_2.39'), '2.39');
  assert.throws(() => parseGlibcFloor('not an ELF symbol table'));
  assert.ok(rpmDependencies('sysom-agentsight-runtime', { agentSightGlibc: '2.17' }).includes('glibc >= 2.17'));
  assert.throws(() => rpmDependencies('gx', { agentSightGlibc: '2.17\nRequires: bad' }));
  assert.match(renderRpmInstaller(template + '\n# @GLIBC_MIN@\n', { ...versions, glibcMin: '2.32' }), /# 2\.32/);
});

test('explicit dependencies keep ABI floors and exact companion pins', () => {
  assert.deepEqual(rpmDependencies('sysak'), ['python3', 'elfutils-libelf', 'libgcc', 'libstdc++', 'zlib']);
  assert.deepEqual(rpmDependencies('gx'), ['glibc >= 2.27', 'zlib', 'libzstd']);
  assert.deepEqual(rpmDependencies('sysom-agentsight-runtime'), ['glibc >= 2.38', 'elfutils-libelf', 'libgcc', 'libstdc++', 'zlib', 'python3', 'systemd']);
  assert.deepEqual(rpmDependencies('sysagent-idc', versions), [
    'sysom-agentsight-runtime = 0.16.0-1', 'gx = 0.6.5-2', `sysak = ${versions.sysakVersion}-1`,
    'glibc >= 2.27', 'gtk3', 'libnotify', 'nss', 'libXScrnSaver', 'libXtst', 'xdg-utils',
    'at-spi2-core', 'libuuid', 'libsecret', 'python3 >= 3.9', 'coreutils', 'systemd', 'chkconfig',
  ]);
  assert.ok(rpmDependencies('sysagent-idc', { sysakVersion: '3.4.0-7' }).includes('sysak = 3.4.0-7'));
  assert.throws(() => rpmDependencies('unknown'), /Unknown/);
});

test('spec escapes percent and shell paths, keeps ELF dependencies and preserves hashes', () => {
  assert.equal(escapeSpec('printf %s %{lua:bad}\n'), 'printf %%s %%{lua:bad}\n');
  assert.equal(shellQuote("/tmp/quote' ; path"), "'/tmp/quote'\\'' ; path'");
  assert.throws(() => shellQuote('/tmp/new\nline'), /Invalid/);
  assert.throws(() => escapeSpec('bad\0value'), /Invalid/);
  for (const pkg of packages) {
    const text = spec(pkg.name);
    assert.match(text, /^AutoReqProv: yes$/m);
    assert.match(text, /^%global _rpmformat 4$/m);
    assert.match(text, /^%global _binary_payload w9\.gzdio$/m);
    assert.match(text, /^%global debug_package %\{nil\}$/m);
    assert.match(text, /^%global __os_install_post %\{nil\}$/m);
    assert.match(text, /^%global __spec_install_post %\{nil\}$/m);
    assert.match(text, /^%global __strip \/bin\/true$/m);
    assert.ok(text.includes("cp -a -- '/safe/payload space ; quote'\\'' %%{lua:no}/payload/.'"));
    assert.doesNotMatch(text, /^URL:|AutoReqProv: no|__requires_exclude|__find_requires|LD_LIBRARY_PATH|patchelf|--nodeps/m);
  }
});

test('file manifest owns only private directories and tracks config and sandbox modes', () => {
  const infrastructure = ['/', '/usr', '/usr/bin', '/usr/lib', '/usr/lib64', '/usr/lib/systemd/system', '/usr/share', '/usr/share/icons/hicolor', '/etc', '/opt'];
  const directories = infrastructure.filter(path => path !== '/').map(path => ({ path, type: 'directory', mode: 0o755 }));
  assert.equal(rpmFileList('gx', directories), '');
  assert.equal(rpmFileList('sysak', directories), '');
  for (const path of infrastructure) {
    assert.throws(() => rpmFileList('sysak', [{ path, type: 'symlink', mode: 0o777 }]), /shared directory/);
  }
  const text = rpmFileList('gx', [
    ...directories,
    { path: '/usr/share/gx', type: 'directory', mode: 0o750 },
    { path: '/etc/libgx.yaml', type: 'file', mode: 0o600 },
    { path: '/usr/share/gx/percent%{macro}.bin', type: 'file', mode: 0o640 },
    { path: '/usr/share/gx/link', type: 'symlink', mode: 0o777 },
  ]);
  assert.match(text, /^%dir %attr\(0750,root,root\) "\/usr\/share\/gx"$/m);
  assert.match(text, /^%config\(noreplace\) %attr\(0600,root,root\) "\/etc\/libgx.yaml"$/m);
  assert.ok(text.includes('percent%%{macro}.bin'));
  assert.match(text, /^%attr\(0777,root,root\) "\/usr\/share\/gx\/link"$/m);
  assert.match(rpmFileList('sysak', [{ path: '/etc/sysak/livetrace.conf', type: 'file', mode: 0o644 }]), /^%config\(noreplace\)/);
  assert.match(rpmFileList('sysagent-idc', [{ path: '/opt/SysAgent管家/chrome-sandbox', type: 'file', mode: 0o755 }]), /^%attr\(4755,root,root\)/);
  for (const path of ['/bad\n%post', '/tmp/*.so', '/tmp/[ab]', '/tmp/../outside', '/tmp/quote"', '/tmp/\\escape']) {
    assert.throws(() => rpmFileList('gx', [{ path, type: 'file', mode: 0o644 }]), /Unsafe/);
  }
});

test('scriptlets use repository hooks, preflight pidfds, and skip removal on upgrade', () => {
  const app = spec('sysagent-idc');
  assert.match(app, /%pre\nset -eu[\s\S]*os\.pidfd_open/);
  assert.ok(app.indexOf('os.pidfd_open') < app.indexOf('\n%post\n'));
  assert.ok(app.includes(escapeSpec(appHooks.afterInstall)));
  assert.ok(app.includes(escapeSpec(appHooks.afterRemove)));
  assert.match(app, /%preun\nif \[ "\$1" -eq 0 \]; then\n    set -- remove/);
  assert.doesNotMatch(app, /%postun\n/);
  const runtime = spec('sysom-agentsight-runtime');
  assert.match(runtime, /%post\n[\s\S]*agentsight-collection\.py setup/);
  assert.match(runtime, /%preun\nset -eu\nif \[ "\$1" -eq 0 \]; then\n[^\n]*agentsight-collection\.py disable/);
  const sysak = spec('sysak');
  assert.match(sysak, /INSTALL_DIAGNOSIS_ONLY:-0/);
  assert.match(sysak, /liveTrace\.tar\.gz/);
  assert.match(sysak, /%preun\nset -eu\nif \[ "\$1" -eq 0 \]/);
  assert.match(sysak, /systemctl stop sysak_livetrace\.service/);
  assert.match(sysak, /%postun\nset -eu\nif \[ "\$1" -eq 0 \]/);
  assert.match(sysak, /marker\.read_bytes\(\) == b'sysak-rpm\\n'/);
  assert.doesNotMatch(sysak, /systemctl (?:start|restart|enable)|shutil\.rmtree\(str\(root\)\)/);
  assert.doesNotMatch(spec('gx'), /^%(?:pre|post|preun|postun)$/m);
  assert.throws(() => spec('sysagent-idc', { afterInstall: '' }), /full repository/);
});

test('LiveTrace archive validation rejects link chains and unsafe hardlinks before extraction', () => {
  const text = spec('sysak');
  const validation = text.slice(text.indexOf('            links = set()'), text.indexOf('            tar.extractall('));
  assert.ok(validation.length > 100);
  const result = childProcess.spawnSync('python3', ['-I', '-B', '-c', `
import os, pathlib, tarfile, textwrap
code = textwrap.dedent(${JSON.stringify(validation)})
def member(name, kind='file', target=''):
    item = tarfile.TarInfo(name)
    item.type = {'file': tarfile.REGTYPE, 'directory': tarfile.DIRTYPE, 'symlink': tarfile.SYMTYPE, 'hardlink': tarfile.LNKTYPE}[kind]
    item.linkname = target
    return item
def check(entries, valid):
    try:
        exec(code, {'members': entries, 'os': os, 'pathlib': pathlib})
    except RuntimeError:
        assert not valid
    else:
        assert valid
root = member('liveTrace', 'directory')
file = member('liveTrace/file')
check([root, file, member('liveTrace/link', 'symlink', 'file')], True)
check([root, file, member('liveTrace/link', 'hardlink', 'liveTrace/file')], True)
check([root, member('liveTrace/a', 'symlink', '.'), member('liveTrace/b', 'symlink', 'a/..')], False)
check([root, member('liveTrace/link', 'hardlink', 'liveTrace/missing')], False)
check([root, file, member('liveTrace/./file')], False)
check([root, member('liveTrace/a', 'symlink', '.'), member('liveTrace/a/file')], False)
check([root, member('liveTrace/link', 'symlink', '../outside')], False)
`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('installer substitutes portable RPM names and every version and fails closed', () => {
  const installer = renderRpmInstaller(template, versions);
  assert.doesNotMatch(installer, /@[A-Za-z0-9_]+@/);
  for (const pkg of packages) assert.ok(installer.includes(pkg.rpm));
  for (const version of Object.values(versions)) assert.ok(installer.includes(version));
  assert.throws(() => renderRpmInstaller(template + '@UNKNOWN_RPM@', versions), /Unresolved/);
  assert.throws(() => renderRpmInstaller(template.replace('@GX_RPM@', 'guessed.rpm'), versions), /Missing/);
});

test('repository RPM installer template renders completely without changing its logic', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const source = readFileSync(join(root, 'sysagent-idc/build/install-rpms.sh'), 'utf8');
  const rendered = renderRpmInstaller(source, versions);
  assert.doesNotMatch(rendered, /@[A-Za-z0-9_]+@/);
  let expected = source;
  for (const [key, pkg] of [['SYSAK', packages[0]], ['GX', packages[1]], ['AGENTSIGHT', packages[2]], ['SYSAGENT', packages[3]]]) {
    expected = expected.replaceAll(`@${key}_RPM@`, pkg.rpm).replaceAll(`@${key}_VERSION@`, pkg.debVersion);
  }
  expected = expected.replaceAll('@SYSOM_VERSION@', versions.version).replaceAll('@GLIBC_MIN@', '2.38');
  assert.equal(rendered, expected);
  for (const pkg of packages) assert.ok(rendered.includes(pkg.rpm));
});

test('deb metadata is exact and rejects wrong names, versions, architecture and duplicates', () => {
  const pkg = packages[0];
  const valid = `Package: ${pkg.name}\nVersion: ${pkg.debVersion}\nArchitecture: amd64\n`;
  validateDebMetadata(valid, pkg);
  for (const text of [
    valid.replace('Package: sysak', 'Package: gx'), valid.replace(pkg.debVersion, '3.0'),
    valid.replace('amd64', 'arm64'), valid + 'Architecture: amd64\n',
    valid + 'Maintainer: arbitrary\n', valid.replace('Version: ', 'Version:'),
  ]) assert.throws(() => validateDebMetadata(text, pkg), /metadata/);
});

test('mocked build publishes exclusively, keeps all input bytes, and never executes hooks', async t => {
  const f = fixture(t);
  const originals = packages.map(pkg => readFileSync(join(f.output, pkg.deb)));
  write(join(f.output, 'rpm/unrelated.rpm'), 'leave unrelated output alone');
  write(join(f.base, '.sysagent-rpm-unrelated/keep'), 'leave another build scratch alone');
  const artifacts = await buildRpms(f.options);
  assert.deepEqual(artifacts, [...packages.map(pkg => pkg.rpm), 'install-rpms.sh']);
  assert.equal(f.calls.filter(call => call.command === 'rpmbuild').length, 4);
  assert.equal(f.calls.filter(call => call.command === 'dpkg-deb' && call.args[0] === '-f').length, 4);
  assert.equal(f.calls.filter(call => call.command === 'dpkg-deb' && call.args[0] === '-x').length, 4);
  assert.equal(f.calls.slice(0, 8).every(call => call.command === 'dpkg-deb'), true, 'Validate every deb before rpmbuild');
  for (const [index, pkg] of packages.entries()) {
    assert.equal(readFileSync(join(f.output, pkg.rpm), 'utf8'), `inert RPM ${pkg.name}; no install\n`);
    assert.equal(statSync(join(f.output, pkg.rpm)).mode & 0o777, 0o644);
    assert.equal(statSync(join(f.output, pkg.rpm)).nlink, 1);
    assert.deepEqual(readFileSync(join(f.output, pkg.deb)), originals[index]);
  }
  assert.equal(readFileSync(join(f.output, 'install-rpms.sh'), 'utf8'), renderRpmInstaller(template, versions));
  assert.equal(statSync(join(f.output, 'install-rpms.sh')).mode & 0o777, 0o755);
  assert.equal(existsSync(join(f.output, 'SHA256SUMS')), false, 'Caller owns checksums');
  assert.equal(readFileSync(join(f.output, 'rpm/unrelated.rpm'), 'utf8'), 'leave unrelated output alone');
  assert.deepEqual(readdirSync(f.base).filter(name => name.startsWith('.sysagent-rpm-')), ['.sysagent-rpm-unrelated']);
  const sandboxSpec = f.specs.find(text => text.includes('Name: sysagent-idc\n'));
  assert.ok(sandboxSpec.includes('%attr(4755,root,root) "/opt/SysAgent管家/chrome-sandbox"'));
  await assert.rejects(buildRpms(f.options), /already exists/);
  assert.equal(f.calls.filter(call => call.command === 'rpmbuild').length, 4);
});

test('refuses symlink inputs, linked output directories, and existing installer before tools', async t => {
  for (const kind of ['input', 'directory', 'installer']) {
    await t.test(kind, async t => {
      const f = fixture(t);
      if (kind === 'input') {
        const file = join(f.output, packages[0].deb);
        rmSync(file);
        symlinkSync(join(f.output, packages[1].deb), file);
      } else if (kind === 'directory') symlinkSync(f.root, join(f.output, 'rpm'));
      else write(join(f.output, 'install-rpms.sh'), 'existing installer');
      await assert.rejects(buildRpms(f.options), /Unsafe|already exists/);
      assert.equal(f.calls.length, 0);
      noScratch(f);
    });
  }
});

test('failed inspection/build or nonregular, empty, missing RPM leaves no published artifacts', async t => {
  for (const behavior of ['dpkgFailure', 'rpmFailure', 'missingRpm', 'symlinkRpm', 'emptyRpm']) {
    await t.test(behavior, async t => {
      const f = fixture(t);
      f.behavior[behavior] = true;
      await assert.rejects(buildRpms(f.options), /failed|Unsafe|ENOENT/);
      for (const artifact of [...packages.map(pkg => pkg.rpm), 'install-rpms.sh']) assert.equal(existsSync(join(f.output, artifact)), false);
      noScratch(f);
    });
  }
});

test('metadata mismatch or unsafe payload fails without publication and cleans its scratch', async t => {
  for (const damage of ['name', 'version', 'architecture', 'path']) {
    await t.test(damage, async t => {
      const f = fixture(t);
      changeDeb(f, packages[0], deb => {
        if (damage === 'path') deb.files.push({ path: '/usr/local/sysak/unsafe%\npost', mode: 0o644, data: 'never published' });
        else deb[damage] = 'incorrect';
      });
      await assert.rejects(buildRpms(f.options), /metadata|Unsafe/);
      assert.equal(f.specs.length, 0);
      assert.equal(existsSync(join(f.output, 'install-rpms.sh')), false);
      noScratch(f);
    });
  }
});

test('a late companion metadata mismatch still fails before any RPM builder call', async t => {
  const f = fixture(t);
  changeDeb(f, packages[3], deb => { deb.architecture = 'arm64'; });
  await assert.rejects(buildRpms(f.options), /metadata mismatch/);
  assert.equal(f.specs.length, 0);
  assert.equal(f.calls.some(call => call.command === 'rpmbuild'), false);
  noScratch(f);
});

test('absolute rpmbuild executable override is honored, relative/nonexecutable overrides rejected', async t => {
  const f = fixture(t);
  process.env.SYSAGENT_RPMBUILD = 'relative-rpmbuild';
  await assert.rejects(buildRpms(f.options), /absolute executable/);
  const executable = join(f.base, 'mock rpmbuild executable');
  write(executable, '# inert executable fixture; never actually invoked', 0o644);
  process.env.SYSAGENT_RPMBUILD = executable;
  await assert.rejects(buildRpms(f.options), /EACCES/);
  chmodSync(executable, 0o755);
  await buildRpms(f.options);
  assert.equal(f.calls.filter(call => call.command === executable).length, 4);
  noScratch(f);
});

test('racing output is never overwritten and missing template fails before tool invocation', async t => {
  await t.test('racing output', async t => {
    const f = fixture(t);
    f.behavior.beforeBuild = ({ name }) => {
      if (name === 'sysagent-idc') write(join(f.output, packages[1].rpm), 'another builder won');
    };
    await assert.rejects(buildRpms(f.options), /already exists/);
    assert.equal(readFileSync(join(f.output, packages[1].rpm), 'utf8'), 'another builder won');
    assert.equal(existsSync(join(f.output, packages[0].rpm)), false);
    assert.equal(existsSync(join(f.output, 'install-rpms.sh')), false);
    noScratch(f);
  });
  await t.test('missing template', async t => {
    const f = fixture(t);
    rmSync(join(f.root, 'sysagent-idc/build/install-rpms.sh'));
    await assert.rejects(buildRpms(f.options), /ENOENT/);
    assert.equal(f.calls.length, 0);
    noScratch(f);
  });
});
