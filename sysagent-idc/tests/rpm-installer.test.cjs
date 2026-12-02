const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const template = fs.readFileSync(path.resolve(__dirname, '../build/install-rpms.sh'), 'utf8');
const packages = ['sysak', 'gx', 'agentsight', 'sysagent'];
function fixture(t, glibc = '2.38') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rpm installer '));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(directory, 'rpm'));
  let script = template.replaceAll('@GLIBC_MIN@', '2.38');
  for (const name of packages) {
    const relative = `rpm/${name}.rpm`;
    script = script.replaceAll(`@${name.toUpperCase()}_RPM@`, relative);
    fs.writeFileSync(path.join(directory, relative), `inert ${name} fixture; never install`);
  }
  fs.writeFileSync(path.join(directory, 'install-rpms.sh'), script);
  fs.writeFileSync(path.join(directory, 'install.sh'), 'inert dispatcher fixture');
  const names = [...packages.map(name => `rpm/${name}.rpm`), 'install-rpms.sh', 'install.sh'];
  fs.writeFileSync(path.join(directory, 'SHA256SUMS'), names.map(name => `${createHash('sha256').update(fs.readFileSync(path.join(directory, name))).digest('hex')}  ${name}\n`).join(''));
  const log = path.join(directory, 'calls');
  for (const [name, body] of Object.entries({
    uname: 'printf "%s\\n" x86_64',
    getconf: `printf '%s\\n' 'glibc ${glibc}'`,
    rpm: 'printf "%s\\n" "$*" >> "$RPM_TEST_LOG"; case "$1" in -qp) printf x86_64;; --checksig|--upgrade) exit 0;; *) exit 90;; esac',
    dnf: 'exit 91', yum: 'exit 92', sudo: 'exit 93', id: 'printf "%s\\n" 0',
  })) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return {
    directory,
    run(...args) { return spawnSync('/bin/sh', [path.join(directory, 'install-rpms.sh'), ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, RPM_TEST_LOG: log, SYSOM_IDC_UID: '1000' } }); },
    calls() { return fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''; },
  };
}

test('RPM check-only verifies local packages without invoking any installer', t => {
  const f = fixture(t);
  const result = f.run('--check');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /未安装、未启动服务/);
  assert.match(f.calls(), /--upgrade --test --replacepkgs/);
  assert.equal(f.calls().split('\n').filter(line => line.startsWith('--upgrade')).length, 1);
});

test('old glibc is rejected before package transaction', t => {
  const f = fixture(t, '2.28');
  const result = f.run('--check');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /glibc>=2\.38/);
  assert.equal(f.calls(), '');
});

test('tampered RPM is rejected before querying or installing', t => {
  const f = fixture(t);
  fs.appendFileSync(path.join(f.directory, 'rpm/gx.rpm'), 'tampered');
  assert.notEqual(f.run('--check').status, 0);
  assert.equal(f.calls(), '');
});

test('missing RPM and unknown or duplicate options fail closed', t => {
  const f = fixture(t);
  assert.equal(f.run('--unknown').status, 2);
  assert.equal(f.run('--check', '--check').status, 2);
  fs.unlinkSync(path.join(f.directory, 'rpm/gx.rpm'));
  assert.notEqual(f.run('--check').status, 0);
  assert.equal(f.calls(), '');
});

test('RPM installation replaces identical versions without repository access', t => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const transactions = f.calls().split('\n').filter(line => line.startsWith('--upgrade'));
  assert.equal(transactions.length, 2);
  assert.match(transactions[0], /--test --replacepkgs/);
  assert.match(transactions[1], /^--upgrade --replacepkgs /);
  assert.doesNotMatch(transactions[1], /--test/);
  assert.match(result.stdout, /安装完成/);
});

test('RPM installer uses only local transactions and requires explicit capture consent', () => {
  assert.doesNotMatch(template, /\bdnf\b|\byum\b/);
  assert.match(template, /rpm --upgrade --replacepkgs/);
  assert.doesNotMatch(template, /--nodeps|--force|--nogpgcheck|--oldpackage/);
  assert.match(template, /if \[ "\$collection" = 1 \]; then[\s\S]+enable --uid "\$uid" --accept-host-capture/);
});
