import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { downloadCli, prepareCli } from '../installer/cli.mjs';

const data = Buffer.from('Synthetic binary. Never executed.');
const manifest = {
    version: '1.6.2',
    url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-123/windows-x64/cli_windows_x64.exe',
    sha512: createHash('sha512').update(data).digest('hex'),
};
const log = () => {};
const verify = file => readFileSync(file).equals(data);
function fixture(t) {
    const temp = realpathSync.native(tmpdir());
    const base = mkdtempSync(join(temp, 'agy-cli-test-'));
    t.after(() => {
        assert.equal(dirname(realpathSync.native(base)), temp);
        assert.equal(realpathSync.native(base), base);
        rmSync(base, {force: true, recursive: true});
    });
    function request(url, options) {
        assert.equal(options.redirect, 'error');
        if (url.endsWith('windows_amd64.json')) return Response.json(manifest);
        assert.equal(url, manifest.url);
        return new Response(data);
    }
    return { base, arch: 'amd64', request, verify, log };
}

test('校验清单、摘要和签名后才安装，已有程序不覆盖', async t => {
    const options = fixture(t);
    const file = await downloadCli(options);
    assert.equal(file, join(options.base, 'agy', 'bin', 'agy.exe'));
    assert.deepEqual(readFileSync(file), data);
    assert.deepEqual(readdirSync(dirname(file)), ['agy.exe']);
    await assert.rejects(downloadCli(options), /停止以免覆盖/);
    assert.deepEqual(readFileSync(file), data);
});

test('错误地址、架构、摘要、签名或网络失败均不安装可执行文件', async t => {
    const options = fixture(t);
    for (const url of [
        'https://example.org/agy.exe', manifest.url.replace('https:', 'http:'),
        manifest.url.replace('antigravity-public/', 'other/'), manifest.url + '?x=1',
    ]) {
        await assert.rejects(downloadCli({...options, request: () => Response.json({...manifest, url})}), /版本信息/);
    }
    await assert.rejects(downloadCli({...options, request: () => new Response('', {status: 404})}), /网络/);
    await assert.rejects(downloadCli({...options, request: url => url.endsWith('.json')
        ? Response.json(manifest) : new Response('truncated'), verify: () => assert.fail()}), /校验失败/);
    await assert.rejects(downloadCli({...options, verify: () => false}), /数字签名/);
    assert.deepEqual(readdirSync(join(options.base, 'agy', 'bin')), []);
});

test('ARM64 只接收对应的 Google 安装文件', async t => {
    const options = fixture(t);
    const arm = manifest.url.replace('windows-x64/cli_windows_x64', 'windows-arm/cli_windows_arm64');
    const request = url => {
        if (url.endsWith('windows_arm64.json')) return Response.json({...manifest, url: arm});
        assert.equal(url, arm);
        return new Response(data);
    };
    assert.ok(existsSync(await downloadCli({...options, arch:'arm64', request})));
});

function stub(statuses, flags = '--stdio --app-data-dir') {
    const calls = [];
    return {calls, log, async download() { calls.push('download'); return 'agy'; },
        run(exe, args, interactive) {
            assert.equal(exe, 'agy');
            const cmd = args.join(' ');
            calls.push(cmd);
            if (cmd === 'login') assert.equal(interactive, true);
            if (cmd === 'login --status') return {status: statuses.shift(), stdout:'private login details'};
            if (cmd === 'help acp') return {status:0, stderr:flags};
            return {status:0, stdout:'1.6.2'};
        }};
}

test('已安装且已登录的 CLI 不重复安装或登录，首次安装会在浏览器登录后复核状态', async () => {
    const ready = stub([0]);
    await prepareCli('agy', ready);
    assert.deepEqual(ready.calls, ['--version','help acp','login --status']);
    const fresh = stub([1,0]);
    await prepareCli(null, fresh);
    assert.deepEqual(fresh.calls, ['download','--version','help acp','install --skip-aliases','login --status','login','login --status']);
});

test('不兼容的 CLI、无法判断的状态和登录取消均不会误报成功', async () => {
    const old = stub([], 'no ACP');
    await assert.rejects(prepareCli('agy',old),/ACP/);
    assert.deepEqual(old.calls, ['--version','help acp']);
    const failed = stub([null]);
    await assert.rejects(prepareCli('agy',failed),/登录状态/);
    assert.ok(!failed.calls.includes('login'));
    await assert.rejects(prepareCli('agy',stub([1,1])),/登录尚未完成/);
});
