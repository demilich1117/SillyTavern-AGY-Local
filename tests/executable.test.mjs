import test from 'node:test';
import assert from 'node:assert/strict';
import { AcpDriver, findExecutable } from '../plugins/agy-local/driver.mjs';
import { mount } from '../plugins/agy-local/index.mjs';
import { EventEmitter } from 'node:events';

const home = 'C:\\Users\\Example';
const local = home + '\\.local\\bin\\agy.exe';
const pathExe = 'D:\\CLI Tools\\agy.exe';
const options = { windows: true, home, env: { Path: '"D:\\CLI Tools";E:\\CLI' } };

test('显式路径优先，其次为用户安装位置，再按 PATH 顺序查找，支持含空格的路径', () => {
    const env = { ...options.env, AGY_LOCAL_EXECUTABLE: 'E:\\自定义\\agy.exe' };
    assert.equal(findExecutable({ ...options, env, isFile: () => true }), env.AGY_LOCAL_EXECUTABLE);
    assert.equal(findExecutable({ ...options, isFile: () => true }), local);
    assert.equal(findExecutable({ ...options, isFile: file => file !== local }), pathExe);
});

test('Windows 没有刷新 PATH 也可以使用官方安装位置，原有自定义位置优先', () => {
    const env = { LOCALAPPDATA: home + '\\AppData\\Local' };
    const exe = env.LOCALAPPDATA + '\\agy\\bin\\agy.exe';
    const isFile = file => file === exe || file === pathExe;
    assert.equal(findExecutable({ ...options, env, isFile }), exe);
    assert.equal(findExecutable({ ...options, env: {...env, Path: options.env.Path}, isFile }), pathExe);
});

test('不会搜索相对目录、裸盘符、网络路径和当前目录，不可读的目录不影响后续查找', () => {
    const probed = [];
    const env = { PATH: ';.;bin;C:;C:bin;\\\\server\\share;\\folder;D:\\denied;D:\\CLI Tools' };
    const isFile = file => {
        probed.push(file);
        if (file.includes('denied')) throw new Error('denied');
        return file === pathExe;
    };
    assert.equal(findExecutable({ ...options, env, isFile }), pathExe);
    assert.deepEqual(probed, [local, 'D:\\denied\\agy.exe', pathExe]);
    assert.throws(() => findExecutable({ ...options, isFile: () => false }), { code: 'ACP_SPAWN' });
});

test('指定文件无效时不自动改用 PATH 里的其他程序', () => {
    for (const configured of ['agy.exe', 'C:\\a.cmd', '\\\\remote\\share\\agy.exe', 'D:\\missing.exe']) {
        const env = { ...options.env, AGY_LOCAL_EXECUTABLE: configured };
        const isFile = file => file !== 'D:\\missing.exe';
        assert.throws(() => findExecutable({ ...options, env, isFile }), { code: 'ACP_EXECUTABLE' });
    }
});

test('无效路径不会阻止插件加载，聊天和额度查询均返回明确提示且不泄漏原路径', async t => {
    const previous = process.env.AGY_LOCAL_EXECUTABLE;
    t.after(() => {
        if (previous === undefined) delete process.env.AGY_LOCAL_EXECUTABLE;
        else process.env.AGY_LOCAL_EXECUTABLE = previous;
    });
    process.env.AGY_LOCAL_EXECUTABLE = 'private-location/agy.exe';
    const driver = new AcpDriver();
    t.after(() => driver.dispose());
    await assert.rejects(driver.open(), { code: 'ACP_EXECUTABLE' });
    const endpoints = new Map();
    mount({post: (route, handler) => endpoints.set(route, handler)}, {});
    const req = {
        headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json', 'x-agy-local': '1' },
        socket: {remoteAddress: '127.0.0.1'}, user: {profile: {handle: 'default-user'}}, body: {},
    };
    const res = Object.assign(new EventEmitter(), {
        setHeader() {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; },
    });
    await endpoints.get('/quota')(req, res);
    assert.equal(res.code, 502);
    assert.match(res.body.error, /AGY_LOCAL_EXECUTABLE/);
    assert.doesNotMatch(res.body.error, /private-location/);
});
