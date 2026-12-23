import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpDriver } from '../plugins/agy-local/driver.mjs';

const fake = fileURLToPath(new URL('./fixtures/acp-stub.mjs', import.meta.url));
function fixture(t, scenario = '', options = {}) {
    const calls = [];
    const driver = new AcpDriver({
        executable: process.execPath, promptTimeoutMs: 3000, requestTimeoutMs: 3000,
        spawn(exe, args, opts) {
            const child = spawn(exe, [fake, scenario], opts);
            calls.push({ exe, args, opts, child });
            return child;
        }, ...options,
    });
    t.after(async () => {
        await driver.dispose();
        for (const { child, opts } of calls) {
            assert.ok(child.exitCode != null || child.signalCode != null);
            assert.ok(!existsSync(opts.cwd));
        }
    });
    return { driver, calls };
}

test('isolated processes, workspace guards, models, visible deltas and reuse', async t => {
    const { driver, calls } = fixture(t);
    const first = await driver.open({ model: 'b' });
    assert.equal(first.currentModel, 'b');
    assert.deepEqual(first.models, [{ id: 'a', name: 'First' }, { id: 'b', name: 'b' }]);
    const { args, opts } = calls[0];
    assert.deepEqual(args.slice(0, 7), ['acp', '--stdio', '--sandbox', '--agent', 'agy-local-text', '--app-data-dir', 'agy-local-acp']);
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.equal(opts.shell, false);
    assert.equal(opts.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.equal(opts.env.NODE_OPTIONS, undefined);
    assert.equal(opts.env.GEMINI_API_KEY, undefined);
    const read = name => readFileSync(join(opts.cwd, '.agents', name), 'utf8');
    assert.match(read('agents/agy-local-text.md'), /tools: \[\]/);
    const guard = JSON.parse(read('hooks.json'))['agy-local'].PreToolUse[0];
    assert.equal(guard.matcher, '.*');
    assert.equal(guard.hooks[0].command, 'node ' + JSON.stringify(join(opts.cwd, '.agents', 'deny.mjs')));
    const hook = spawnSync(process.execPath, [JSON.parse(guard.hooks[0].command.slice(5))], {
        env: opts.env, cwd: join(opts.cwd, '.agents'), shell: false, windowsHide: true, timeout: 2500,
        encoding: 'utf8', input: '{"tool_name":"read_file"}',
    });
    assert.equal(hook.status, 0);
    assert.equal(JSON.parse(hook.stdout).decision, 'deny');
    const second = await driver.open();
    assert.notEqual(first.id, second.id);
    assert.notEqual(calls[1].opts.cwd, opts.cwd);
    const deltas = [];
    const prompt = '你好\n🌷';
    const result = await driver.send(first.id, prompt, { onText: part => deltas.push(part) });
    assert.deepEqual(result, { text: '回复1-' + prompt, stopReason: 'end_turn', usage: { inputTokens: 22 } });
    assert.deepEqual(deltas, ['回复', '1-' + prompt]);
    assert.equal((await driver.send(first.id, 'again')).text, '回复2-again');
    assert.equal((await driver.send(second.id, 'permission')).text, 'denied');
    await driver.close(first.id);
    assert.equal(driver.isAlive(first.id), false);
    assert.ok(!existsSync(opts.cwd));
    await assert.rejects(driver.send(first.id, 'test'), { code: 'ACP_SESSION_LOST' });
    assert.equal(calls.length, 2);
});

test('空闲进程退出后旧会话立即失效，不影响另一条连接或自动重发', async t => {
    const { driver, calls } = fixture(t);
    const first = await driver.open(), second = await driver.open();
    assert.equal(driver.isAlive(first.id), true);
    assert.equal(driver.isAlive('unknown'), false);
    const child = calls[0].child;
    const exited = once(child, 'exit');
    child.stdin.end();
    await exited;
    assert.equal(driver.isAlive(first.id), false);
    await assert.rejects(driver.send(first.id, 'test'), { code:'ACP_SESSION_LOST' });
    assert.equal(driver.isAlive(second.id), true);
    assert.equal((await driver.send(second.id, 'test')).text, '回复1-test');
    assert.equal(calls.length, 2);
    const closing = driver.close(second.id);
    assert.equal(driver.isAlive(second.id), false);
    await closing;
});

test('未正常结束的回复保留合法用量，过滤未知字段和无效计数', async t => {
    const { driver } = fixture(t);
    const { id } = await driver.open();
    await assert.rejects(driver.send(id, 'stop:max_tokens'), error => {
        assert.equal(error.code, 'ACP_MAX_TOKENS');
        assert.deepEqual(error.usage, { inputTokens:22 });
        return true;
    });
});

test('aborted operations, overlapping requests, cleanup and disposal', async t => {
    const { driver, calls } = fixture(t);
    const controller = new AbortController();
    await assert.rejects(driver.open({ signal: AbortSignal.abort() }), { code: 'ACP_CANCELLED' });
    assert.equal(calls.length, 0);
    const { id } = await driver.open();
    const pending = driver.send(id, 'wait', { signal: controller.signal, onText: () => controller.abort() });
    await assert.rejects(driver.send(id, 'other'), { code: 'ACP_BUSY' });
    await assert.rejects(pending, { code: 'ACP_CANCELLED' });
    assert.ok(!existsSync(calls[0].opts.cwd));
    const fresh = await driver.open();
    const interrupted = assert.rejects(driver.send(fresh.id, 'wait'), { code: 'ACP_CANCELLED' });
    await driver.dispose();
    await interrupted;
    await assert.rejects(driver.open(), { code: 'ACP_DISPOSED' });
});

test('invalid executable and model, failed authentication and timeouts', async t => {
    assert.throws(() => new AcpDriver({ executable: 'agy' }), { code: 'ACP_EXECUTABLE' });
    let temp;
    const failed = fixture(t, '', { spawn: (_exe, _args, opts) => {
        temp = opts.cwd;
        throw new Error('SECRET');
    } }).driver;
    await assert.rejects(failed.open(), { code: 'ACP_SPAWN', message: 'ACP_SPAWN' });
    assert.ok(temp && !existsSync(temp));
    const { driver } = fixture(t);
    await assert.rejects(driver.open({ model: 'unknown' }), { code: 'ACP_MODEL' });
    await assert.rejects(fixture(t, 'auth').driver.open(), { code: 'ACP_AUTH_REQUIRED' });
    await assert.rejects(fixture(t, 'hang', { requestTimeoutMs: 100 }).driver.open(), { code: 'ACP_TIMEOUT' });
    const timed = fixture(t, '', { promptTimeoutMs: 100 }).driver;
    const { id } = await timed.open();
    await assert.rejects(timed.send(id, 'wait'), { code: 'ACP_TIMEOUT' });
});

test('only end_turn can commit, errors redact details and never replay', async t => {
    const { driver, calls } = fixture(t);
    const cases = [
        ['stop:cancelled', 'ACP_CANCELLED'], ['stop:refusal', 'ACP_REFUSAL'],
        ['stop:max_tokens', 'ACP_MAX_TOKENS'], ['stop:other', 'ACP_INCOMPLETE'],
        ['empty', 'ACP_EMPTY'], ['fail', 'ACP_RPC'], ['exit', 'ACP_EXIT'], ['malformed', 'ACP_PROTOCOL'],
    ];
    for (const [text, code] of cases) {
        const { id } = await driver.open();
        await assert.rejects(driver.send(id, text), { code, message: code });
        await assert.rejects(driver.send(id, 'test'), { code: 'ACP_SESSION_LOST' });
    }
    assert.equal(calls.length, cases.length);
});
