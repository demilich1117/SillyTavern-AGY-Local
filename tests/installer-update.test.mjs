import test from 'node:test';
import assert from 'node:assert/strict';
import { update } from '../installer/update.mjs';

const folder = 'C:\\本机 酒馆';
const live = {
    state:'running', pid:1234, stamp:'456', host:'127.0.0.1', port:8123,
    args:['server.js', '--port=8123', '--browserLaunchEnabled=false'],
};
const off = {state:'off'};

// Every operation, including prompts and port checks, is simulated. Keep the
// configured port different from the launch override to check restart fidelity.
function scenario({ snapshots = [live,live,off], answers = ['A'], stops = ['closed'],
    proofs = [true], changed = 1, configChanged = false, occupied = false, check = false,
    applyError, prepareError, startError, restartable = () => true } = {}) {
    const calls = [], messages = [];
    const run = () => update({
        folder, check, log(line) { messages.push(line); },
        ask() { calls.push('ask'); return true; },
        select() { calls.push('select'); return answers.shift(); },
        prepare() { calls.push('prepare'); if (prepareError) throw prepareError; },
        plan: {
            port:8000, changed, configChanged, canRestart:restartable,
            apply() { calls.push('apply'); if (applyError) throw applyError; },
        },
        runtime: {
            inspect(path, port) {
                assert.equal(path, folder);
                assert.equal(port, 8000);
                calls.push('inspect');
                assert.ok(snapshots.length, 'unexpected additional probe');
                return snapshots.shift();
            },
            proveFolder(path, server) {
                assert.equal(path, folder);
                assert.deepEqual(server, live);
                calls.push('prove');
                return proofs.shift();
            },
            stop(server, force) {
                assert.deepEqual(server, live);
                calls.push(force ? 'force' : 'stop');
                assert.ok(stops.length, 'unexpected stop');
                return stops.shift();
            },
            listening(port) {
                calls.push('listening:' + port);
                return occupied;
            },
            start(path, server) {
                calls.push('start');
                assert.equal(path, folder);
                assert.deepEqual(server, live);
                if (startError) throw startError;
            },
        },
    });
    const effects = () => calls.filter(c => ['stop','force','apply','start'].includes(c));
    return {run, calls, effects, messages};
}

test('未运行时只安装，准备期间出现新服务则停止写入', async () => {
    const idle = scenario({snapshots:[off,off]});
    assert.equal(await idle.run(), 'installed');
    assert.deepEqual(idle.calls, ['inspect','ask','prepare','inspect','apply']);
    const raced = scenario({snapshots:[off,live]});
    await assert.rejects(raced.run(), /端口/);
    assert.deepEqual(raced.effects(), []);
});

test('进程归属不明时只接受手动确认，端口仍占用则拒绝写入', async () => {
    const unknown = {state:'unknown'};
    const skip = scenario({snapshots:[unknown], answers:['A']});
    await skip.run();
    assert.deepEqual(skip.calls, ['inspect','select']);
    for (const occupied of [true,false]) {
        const manual = scenario({snapshots:[unknown,unknown], answers:['C'], occupied});
        if (occupied) await assert.rejects(manual.run(), /端口/);
        else assert.equal(await manual.run(), 'installed');
        assert.ok(manual.calls.includes('listening:8000'));
        assert.deepEqual(manual.effects(), occupied ? [] : ['apply']);
    }
});

test('只读预检、取消、无改动和登录失败均不触发目录证明、关闭或写入', async () => {
    const check = scenario({check:true});
    await check.run();
    assert.deepEqual(check.calls, ['inspect']);
    for (const answer of ['', null, 'F']) {
        const cancelled = scenario({answers:[answer]});
        await cancelled.run();
        assert.deepEqual(cancelled.calls, ['inspect','select']);
    }
    const current = scenario({changed:0});
    assert.equal(await current.run(), 'unchanged');
    assert.deepEqual(current.calls, ['inspect','ask','prepare']);
    const failed = scenario({prepareError:new Error('登录失败')});
    await assert.rejects(failed.run(), /登录失败/);
    assert.deepEqual(failed.calls, ['inspect','select','prepare']);
});

test('仅配置有改动也先确认、准备并证明目录，退出后复查，按原参数和实际端口重启一次', async () => {
    const flow = scenario({changed:0, configChanged:true});
    assert.equal(await flow.run(), 'restarted');
    assert.deepEqual(flow.calls, [
        'inspect','select','prepare','inspect','prove','stop','inspect','apply','listening:8123','start',
    ]);
});

test('手动关闭须显式确认并通过复查，不允许在手动分支强停', async () => {
    const manual = scenario({answers:['M','C']});
    assert.equal(await manual.run(), 'restarted');
    assert.deepEqual(manual.effects(), ['apply','start']);
    const stillOpen = scenario({answers:['M','C'], snapshots:[live,live,live]});
    await assert.rejects(stillOpen.run(), /已关闭/);
    assert.deepEqual(stillOpen.effects(), []);
    const force = scenario({answers:['M','F']});
    await force.run();
    assert.deepEqual(force.effects(), []);
});

test('有活动连接时拒绝强停，用户自行关闭后可继续更新', async () => {
    const busy = scenario({stops:['busy'], answers:['A','F']});
    await busy.run();
    assert.deepEqual(busy.effects(), ['stop']);
    assert.match(busy.messages.join(' '), /活动连接/);
    const manual = scenario({stops:['busy'], answers:['A','C']});
    assert.equal(await manual.run(), 'restarted');
    assert.deepEqual(manual.effects(), ['stop','apply','start']);
    const retry = scenario({stops:['busy','closed'], answers:['A','R'], proofs:[true,true], snapshots:[live,live,live,off]});
    assert.equal(await retry.run(),'restarted');
    assert.deepEqual(retry.effects(),['stop','stop','apply','start']);
});

test('普通退出未完成时只有明确输入 F 才尝试直接停止，并再次核对进程和目录', async () => {
    for (const answer of ['',null,'Y']) {
        const cancelled = scenario({stops:['manual'], answers:['A',answer]});
        await cancelled.run();
        assert.deepEqual(cancelled.effects(), ['stop']);
    }
    const options = () => ({answers:['A','F'], proofs:[true,true], snapshots:[live,live,live,off]});
    const force = scenario({...options(), stops:['manual','closed']});
    assert.equal(await force.run(), 'restarted');
    assert.deepEqual(force.calls, [
        'inspect','select','prepare','inspect','prove','stop','select','inspect','prove','force',
        'inspect','apply','listening:8123','start',
    ]);
    const busy = scenario({...options(), stops:['manual','busy']});
    await assert.rejects(busy.run(), /活动连接/);
    assert.deepEqual(busy.effects(), ['stop','force']);
});

test('PID、启动时间、参数、目录或文件变化时不关闭，强停前也不能沿用旧证明', async () => {
    for (const next of [off, {...live,pid:9876}, {...live,stamp:'457'}, {...live,args:['server.js']}]) {
        const flow = scenario({snapshots:[live,next]});
        await assert.rejects(flow.run(), /状态已变化/);
        assert.deepEqual(flow.effects(), []);
    }
    for (const options of [{proofs:[false]}, {restartable:()=>false}]) {
        const flow = scenario(options);
        await assert.rejects(flow.run(), /无法匹配|状态已变化/);
        assert.deepEqual(flow.effects(), []);
    }
    for (const next of [live,{...live,stamp:'457'}]) {
        const flow = scenario({answers:['A','F'], stops:['manual'], snapshots:[live,live,next], proofs:[true,false]});
        await assert.rejects(flow.run(), /无法匹配|状态已变化/);
        assert.deepEqual(flow.effects(), ['stop']);
    }
});

test('部署失败回滚成功后恢复原酒馆，回滚不完整则禁止启动', async () => {
    for (const incomplete of [false,true]) {
        const error = Object.assign(new Error('写入失败'), {incomplete});
        const flow = scenario({applyError:error});
        await assert.rejects(flow.run(), e => e === error);
        assert.deepEqual(flow.effects(), incomplete ? ['stop','apply'] : ['stop','apply','start']);
    }
});

test('重启失败时区分已更新与已回滚，端口被抢占时不再启动', async () => {
    for (const installed of [true,false]) {
        const flow = scenario({applyError:installed ? null : new Error('锁定'), startError:new Error('超时')});
        await assert.rejects(flow.run(), error => {
            assert.equal(error.installed, installed);
            assert.match(error.message, installed ? /插件文件已更新/ : /更新失败.*锁定/);
            assert.match(error.message, /Start\.bat/);
            return true;
        });
        assert.deepEqual(flow.effects(), ['stop','apply','start']);
    }
    const raced = scenario({occupied:true});
    await assert.rejects(raced.run(), {installed:true});
    assert.deepEqual(raced.effects(), ['stop','apply']);
    const replaced = scenario({restartable:()=>!replaced.calls.includes('apply')});
    await assert.rejects(replaced.run(), {installed:true});
    assert.deepEqual(replaced.effects(), ['stop','apply']);
});
