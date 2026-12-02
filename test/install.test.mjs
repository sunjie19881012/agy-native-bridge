import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../bin/install.mjs', import.meta.url));
const fromRepo = file => readFile(new URL('../' + file, import.meta.url), 'utf8');

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'bridge-install-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:USERPROFILE|HOME|ANTIGRAVITY_PLUGIN_DIR|AGY_NATIVE_BRIDGE_HOME|npm_execpath)$/i.test(key)));
  Object.assign(env, { USERPROFILE: root, HOME: root });
  const run = (args, extraEnv, entry = script) => spawnSync(process.execPath, [entry, ...args], {
    cwd: root, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 10_000
  });
  return { root, run };
}

test('安装器注册 npx 命令，清单同步，帮助和 dry-run 不写目录', async t => {
  const { root, run } = await fixture(t);
  const target = path.join(root, 'target');
  const ignored = path.join(root, 'ignored');
  assert.match(await fromRepo('bin/install.mjs'), /^#!\/usr\/bin\/env node/);
  assert.equal(JSON.parse(await fromRepo('package.json')).bin['agy-native-bridge'], './bin/install.mjs');
  const help = run(['-h']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /\bagy-native-bridge\b/);
  assert.match(help.stdout, /--uninstall/);
  const dry = run(['--dir', target, '--dry-run'], { ANTIGRAVITY_PLUGIN_DIR: ignored });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.stdout.split(/\r?\n/)[0], '预览安装 AGY指挥中心: ' + path.join(await realpath(root), 'target'));
  const selections = new Set(dry.stdout.split(/\r?\n/).filter(line => line.startsWith('  ')).map(line => line.trim().replaceAll('\\', '/')));
  const ps = await fromRepo('scripts/install.ps1');
  for (const [, name] of ps.match(/\$files = @\(([^)]+)\)/)[1].matchAll(/'([^']+)'/g)) assert.ok(selections.has(name));
  for (const file of ['src/mcp/server.mjs', 'skills/native-bridge/SKILL.md', 'sidecars/native_bridge/entry.mjs',
    'configs/config.example.json', 'docs/LOCAL-RELAY.md']) assert.ok(selections.has(file));
  await assert.rejects(readFile(path.join(target, 'plugin.json')), { code: 'ENOENT' });
  assert.equal(run(['--dir']).status, 1);
});

test('安装和升级覆盖插件代码，卸载仅移除插件目录，保留用户配置和偏好', async t => {
  const { root, run } = await fixture(t);
  const config = path.join(root, '.gemini', 'config', 'agy-native-bridge');
  await mkdir(config, { recursive: true });
  await writeFile(path.join(config, 'prefs.json'), '{"fixture":true}');
  const destination = path.join(root, '.gemini', 'config', 'plugins', 'agy-native-bridge');
  const install = () => run(['--skip-npm']);
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^AGY指挥中心已同步到 /);
  await writeFile(path.join(destination, 'logo.svg'), 'old fixture');
  const upgraded = install();
  assert.equal(upgraded.status, 0, upgraded.stderr);
  assert.equal(await readFile(path.join(destination, 'logo.svg'), 'utf8'), await fromRepo('logo.svg'));
  assert.equal(run(['--uninstall', '--dry-run']).status, 0);
  assert.equal(JSON.parse(await readFile(path.join(destination, 'plugin.json'), 'utf8')).name, 'agy-native-bridge');
  const uninstalled = run(['--uninstall']);
  assert.equal(uninstalled.status, 0);
  assert.equal(uninstalled.stdout.trim(), 'AGY指挥中心已卸载。');
  await assert.rejects(readFile(path.join(destination, 'plugin.json')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(config, 'prefs.json'), 'utf8'), '{"fixture":true}');
  assert.equal(run(['--dir', config, '--skip-npm']).status, 1);
  assert.equal(run(['--dir', path.dirname(config), '--uninstall']).status, 1);
});

test('安装器可使用环境指定目录，离线 npm 替身收到生产依赖参数', async t => {
  const { root, run } = await fixture(t);
  const target = path.join(root, 'custom destination');
  const npm = path.join(root, 'npm-fixture.mjs');
  await writeFile(npm, "import { writeFileSync } from 'node:fs'; writeFileSync('npm-fixture.json', JSON.stringify(process.argv.slice(2)));");
  const result = run([], { ANTIGRAVITY_PLUGIN_DIR: target, npm_execpath: npm });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(await readFile(path.join(target, 'npm-fixture.json'), 'utf8')),
    ['install', '--ignore-scripts', '--omit=dev', '--omit=optional', '--no-audit', '--no-fund', '--update-notifier=false']);
  const rejected = run(['--dir', root, '--uninstall']);
  assert.equal(rejected.status, 1);
  assert.equal(await readFile(npm, 'utf8').then(Boolean), true);
});

test('npm 包即使省略锁文件也能用同一 CLI 安装', async t => {
  const { root, run } = await fixture(t);
  const packageRoot = path.join(root, 'packed');
  const destination = path.join(root, 'installed');
  const { files } = JSON.parse(await fromRepo('package.json'));
  const source = fileURLToPath(new URL('../', import.meta.url));
  for (const relative of [...files, 'README.md', 'package.json']) {
    const file = path.join(packageRoot, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await cp(path.join(source, relative), file, { recursive: true });
  }
  const result = run(['--dir', destination, '--skip-npm'], {}, path.join(packageRoot, 'bin', 'install.mjs'));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(path.join(destination, 'bin', 'install.mjs'), 'utf8'), await fromRepo('bin/install.mjs'));
  await assert.rejects(readFile(path.join(destination, 'package-lock.json')), { code: 'ENOENT' });
});
