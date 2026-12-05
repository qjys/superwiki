import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const cli = fileURLToPath(new URL('../../apps/cli/dist/cli.js', import.meta.url));
test('缺少 gh 时提示安装、PATH 和可直接运行的验证命令', () => {
  const emptyPath = fileURLToPath(new URL('./fixtures/', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'wiki', 'init', 'example/team-wiki', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: emptyPath },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(JSON.parse(result.stderr).code, 'DEPENDENCY_MISSING');
  assert.match(JSON.parse(result.stderr).error, /安装 GitHub CLI.*PATH.*gh --version/);
});
test('仅接受 GitHub 已支持的主机、协议与端口组合', async () => {
  const { repoSlug } = await import('../../packages/core/dist/index.js');
  for (const address of [
    'https://github.com:80/',
    'ssh://git@github.com:443/',
    'ssh://git@ssh.github.com:22/',
    'https://ssh.github.com:443/',
    'ssh://git@github.com.example/',
    'https://user@github.com/',
  ]) {
    assert.throws(() => repoSlug(address + 'example/team-wiki'), /GitHub 仓库/);
  }
});
test('未安装全局 CLI 也可显示使用说明和稳定的 JSON 错误', () => {
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /superwiki curator run/);
  const collect = spawnSync(process.execPath, [cli, 'collect', '--help'], { encoding: 'utf8' });
  assert.match(collect.stdout, /collect <Codex会话文件>.*JSON/);
  assert.doesNotMatch(collect.stdout, /--project|--json/);
  for (const args of [['collect'], ['collect', '--unknown'], ['--project', '.', 'collect', 'bad.jsonl']]) {
    const failed = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, '');
    assert.equal(JSON.parse(failed.stderr).code, 'INVALID_ARGUMENT');
  }
  const detail = spawnSync(process.execPath, [cli, 'help', 'project', 'join'], { encoding: 'utf8' });
  assert.equal(detail.status, 0, detail.stderr);
  assert.match(detail.stdout, /--read-only/);
  assert.doesNotMatch(detail.stdout, /--once/);
  for (const cmd of [
    ['wiki', 'sync', '--issue', '1'],
    ['question', 'show'],
    ['question', 'show', 'abc'],
    ['wiki', 'sync', '--unknown'],
    ['question', 'missing'],
    ['draft', 'publish'],
    ['nonesuch'],
    ['wiki', 'sync', 'unexpected'],
    ['sync'],
    ['curator', 'status', '--once'],
    ['assistant', 'configure', '--frequency', 'soon'],
    ['assistant', 'configure', '--bounty-mode', 'interval'],
  ]) {
    const error = spawnSync(process.execPath, [cli, ...cmd, '--json'], { encoding: 'utf8' });
    assert.equal(error.status, 1);
    assert.ok(JSON.parse(error.stderr).error);
    assert.equal(JSON.parse(error.stderr).code, 'INVALID_ARGUMENT');
    assert.equal(error.stdout, '');
  }
});

test('帮助和版本的 JSON 输出可直接由脚本读取', () => {
  for (const args of [[], ['wiki'], ['--help'], ['help', 'project', 'join'], ['--version']]) {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const value = JSON.parse(result.stdout);
    if (args.includes('--version')) assert.equal(typeof value.version, 'string');
    else {
      assert.ok(value.commands.length);
      assert.ok(value.globalFlags.includes('json'));
      if (args.includes('join')) assert.deepEqual(value.commands[0].flags, ['read-only']);
    }
  }
  const literal = spawnSync(process.execPath, [cli, '--', '--json'], { encoding: 'utf8' });
  assert.match(literal.stderr, /^SuperWiki · /);
});
