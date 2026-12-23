import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setup } from '../installer/setup.mjs';
import { inspect } from '../installer/runtime.mjs';

const source = dirname(import.meta.dirname);
const runtime = {inspect: () => ({state:'off'})};
function fixture(t) {
    const parent = realpathSync.native(tmpdir());
    const root = mkdtempSync(join(parent,'agy-setup-test-'));
    t.after(() => {
        assert.equal(dirname(root), parent);
        assert.equal(realpathSync.native(root),root);
        rmSync(root, {recursive:true, force:true});
    });
    const target = join(root, '酒馆 & test （双击）');
    mkdirSync(join(target,'public/scripts'), {recursive:true});
    writeFileSync(join(target,'server.js'),'');
    writeFileSync(join(target,'package.json'),'{"name":"sillytavern"}');
    const config = join(target,'config.yaml');
    writeFileSync(config,'enableServerPlugins: false\n');
    return {root, target, config, server:join(target,'plugins/agy-local/index.mjs')};
}

test('取消选择、预检、取消确认和登录失败都不会写入酒馆', async t => {
    const {target, config, server} = fixture(t);
    const options = { runtime, log:()=>{}, detect:()=>null, prepare:assert.fail, ask:assert.fail };
    await setup({...options, choose:()=>null});
    await setup({...options, target, check:true});
    await setup({...options, target, ask:async()=>false});
    await assert.rejects(setup({...options, target, ask:async()=>true, prepare:async()=>{throw new Error('取消登录');}}),/取消登录/);
    assert.equal(readFileSync(config,'utf8'),'enableServerPlugins: false\n');
    assert.equal(existsSync(server),false);
});

test('确认范围后才准备 CLI，校验登录通过后才部署，最后引导用户绑定', async t => {
    const {target, config, server} = fixture(t);
    const messages = [];
    await setup({runtime, choose:()=>target, log:line=>messages.push(line), detect:()=>'custom.exe',
        ask:async()=>{
            assert.match(messages.join(' '),/custom\.exe/);
            assert.match(messages.join(' '),/所有服务端插件/);
            return true;
        },
        prepare:async exe=>{
            assert.equal(exe,'custom.exe');
            assert.equal(existsSync(server),false);
        }});
    assert.equal(readFileSync(config,'utf8'),'enableServerPlugins: true\n');
    assert.ok(existsSync(server));
    assert.match(messages.join(' '),/一键创建并绑定/);
});

test('Windows 双击入口可处理中文与空格，拒绝时零写入，成功时接受模拟 CLI', {
    skip: process.platform !== 'win32',
}, t => {
    const {root, target, config, server} = fixture(t);
    const port = 48713;
    writeFileSync(config, 'port: ' + port + '\nenableServerPlugins: false\n');
    // Run Node as an offline CLI stand-in. No browser, real credentials or network.
    writeFileSync(join(root,'help'),"console.error('--stdio --app-data-dir')");
    writeFileSync(join(root,'login'),"process.exit(process.argv[2] === '--status' ? 0 : 2)");
    const run = input => spawnSync(process.env.ComSpec, ['/d','/c','一键安装.cmd "%TEST_ST_FOLDER%"'], {
        cwd:source, encoding:'utf8', windowsHide:true, windowsVerbatimArguments:true, timeout:45000, input,
        env:{...process.env, TEMP:root, TMP:root, TMPDIR:root, TEST_ST_FOLDER:target,
            PATH:dirname(process.execPath)+';'+process.env.PATH, AGY_LOCAL_EXECUTABLE:process.execPath},
    });
    const cancel = run('N\r\n');
    assert.match(cancel.stdout,/已取消/,cancel.stderr);
    assert.equal(existsSync(server),false);
    const state = inspect(target,port).state;
    assert.ok(['off','unknown'].includes(state), '测试端口被其他服务占用');
    const ok = run(state === 'unknown' ? 'C\r\n' : '\r\n');
    assert.equal(ok.status,0,ok.stdout+ok.stderr);
    assert.match(ok.stdout,/安装完成/);
    assert.equal(readFileSync(config,'utf8'),'port: ' + port + '\nenableServerPlugins: true\n');
    assert.ok(existsSync(server));
});
