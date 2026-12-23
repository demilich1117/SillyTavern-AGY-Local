import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { planInstall, isTavern } from '../installer/files.mjs';
import { payload } from '../installer/payload.mjs';

const source = join(import.meta.dirname, '..');
const server = 'plugins/agy-local/index.mjs';
const manifest = 'public/scripts/extensions/third-party/agy-local/manifest.json';
const bytes = file => fs.readFileSync(file);
const config = 'port: 8000\r\nenableServerPlugins: false  # 注释\r\n';
const enabled = config.replace('false', 'true');
const list = root => fs.readdirSync(root, {recursive: true}).sort();
function save(file, value) {
    fs.mkdirSync(dirname(file), {recursive: true});
    fs.writeFileSync(file, value);
}

function fixture(t) {
    const temp = fs.realpathSync.native(tmpdir());
    const root = fs.mkdtempSync(join(temp, 'agy-test-'));
    t.after(() => {
        assert.equal(dirname(root), temp);
        assert.equal(fs.realpathSync.native(root), root);
        fs.rmSync(root, {recursive: true, force: true});
    });
    const target = join(root, '本地酒馆 (A & B)');
    const pack = join(root, '解压 目录');
    const yaml = join(target, 'config.yaml');
    save(yaml, config);
    save(join(target, 'package.json'), '{"name":"sillytavern"}');
    save(join(target, 'server.js'), '// 宿主');
    save(join(target, 'public/scripts/example.js'), '// 前端');
    for (const path of payload) save(join(pack, path), bytes(join(source, path)));
    return {root, pack, target, yaml};
}

test('预检不落盘，只安装清单中的前后端文件，重复安装零写入', t => {
    const {pack, target, yaml} = fixture(t);
    const extra = 'plugins/agy-local/unknown.mjs';
    save(join(pack, extra), '不要安装');
    const before = list(target);
    assert.ok(isTavern(target));
    const plan = planInstall(pack, target);
    assert.equal(plan.version, JSON.parse(bytes(join(source, manifest))).version);
    assert.deepEqual([plan.changed, plan.configChanged], [payload.length, true]);
    assert.deepEqual(list(target), before);
    assert.equal(bytes(yaml).toString(), config);
    plan.apply();
    for (const path of payload) assert.deepEqual(bytes(join(target, path)), bytes(join(pack, path)));
    assert.equal(bytes(yaml).toString(), enabled);
    assert.equal(fs.existsSync(join(target, extra)), false);
    assert.equal(list(target).some(path => /\.(?:tmp|bak)$/.test(path)), false);
    const installed = planInstall(pack, target);
    assert.deepEqual([installed.changed, installed.configChanged], [0, false]);
    const spy = t.mock.method(fs, 'renameSync');
    installed.apply();
    assert.equal(spy.mock.callCount(), 0);
});

test('识别已有 AGY，升级只改动差异项，原目录内其他文件保持原样', t => {
    const {pack, target, yaml} = fixture(t);
    planInstall(pack, target).apply();
    save(join(target, server), "export const info = { id: 'agy-local' };");
    const old = JSON.parse(bytes(join(pack, manifest)));
    save(join(target, manifest), JSON.stringify({...old, version: '1.0.0', author: 'Local'}));
    const extra = join(target, 'plugins/agy-local/other.txt');
    save(extra, '保留');
    const plan = planInstall(pack, target);
    assert.deepEqual([plan.changed, plan.configChanged], [2, false]);
    plan.apply();
    assert.equal(bytes(extra).toString(), '保留');
    assert.equal(bytes(yaml).toString(), enabled);
    assert.equal(planInstall(pack, target).changed, 0);
});

test('拒绝误选目录、解压不完整、未知插件或未初次启动的酒馆', t => {
    const {pack, target, yaml} = fixture(t);
    assert.equal(isTavern(pack), false);
    assert.equal(isTavern('.'), false);
    assert.throws(() => planInstall(target, target), /独立文件夹/);
    save(join(target, server), 'export const info = {id: "unrelated"};');
    assert.throws(() => planInstall(pack, target), /停止覆盖/);
    fs.unlinkSync(join(target, server));
    save(join(target, manifest), '{"display_name":"other"}');
    assert.throws(() => planInstall(pack, target), /停止覆盖/);
    fs.unlinkSync(join(target, manifest));
    save(join(pack, manifest), 'invalid JSON');
    assert.throws(() => planInstall(pack, target), /无法识别/);
    fs.unlinkSync(join(pack, server));
    assert.throws(() => planInstall(pack, target), /完整解压/);
    fs.unlinkSync(yaml);
    assert.equal(isTavern(target), true);
    assert.throws(() => planInstall(pack, target), /启动一次/);
    save(join(target, 'package.json'), '{"name":"other"}');
    assert.equal(isTavern(target), false);
});

test('安装期间修改过的配置不会被改回，未完成的安装可再次执行', t => {
    const {pack, target, yaml} = fixture(t);
    const plan = planInstall(pack, target);
    const files = list(target);
    save(yaml, config.replace('8000', '9000'));
    const spy = t.mock.method(fs, 'renameSync');
    assert.throws(() => plan.apply(), /已变化/);
    assert.equal(spy.mock.callCount(), 0);
    assert.deepEqual(list(target), files);
    assert.equal(bytes(yaml).toString(), config.replace('8000', '9000'));
    planInstall(pack, target).apply();
    assert.equal(bytes(yaml).toString(), enabled.replace('8000', '9000'));
});

test('模拟配置被锁定，撤销新文件并恢复旧文件，不留临时文件', t => {
    const {pack, target, yaml} = fixture(t);
    const old = "export const info = { id: 'agy-local' };";
    save(join(target, server), old);
    const files = list(target);
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === yaml) throw Object.assign(new Error('locked'), { code: 'EPERM' });
        return rename(from, to);
    });
    assert.throws(() => planInstall(pack, target).apply(), /已撤销/);
    assert.deepEqual(list(target), files);
    assert.equal(bytes(yaml).toString(), config);
    assert.equal(bytes(join(target, server)).toString(), old);
});

test('拒绝硬链接、目录联接和预检后换入的链接，链接所指目录保持不变', t => {
    const {root, pack, target, yaml} = fixture(t);
    const alias = join(root, 'alias');
    const lstat = fs.lstatSync;
    // Some CI sandboxes forbid creating hard links and junctions. In that case
    // still exercise the checks with the corresponding filesystem metadata.
    function withLink(create, path, metadata) {
        try { create(); } catch (error) {
            if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
            t.diagnostic('当前文件系统不允许创建链接，模拟 lstat 返回值');
            t.mock.method(fs, 'lstatSync', (file, options) => file === path ? metadata : lstat(file, options));
        }
    }
    withLink(() => fs.linkSync(yaml, alias), yaml, {isFile: () => true, nlink: 2});
    assert.throws(() => planInstall(pack, target), /链接/);
    t.mock.restoreAll();
    if (fs.existsSync(alias)) fs.unlinkSync(alias);
    const plan = planInstall(pack, target);
    const external = join(root, '另一目录');
    fs.mkdirSync(external);
    const plugins = join(target, 'plugins');
    withLink(() => fs.symlinkSync(external, plugins, 'junction'), plugins, {isDirectory: () => false});
    assert.throws(() => planInstall(pack, target), /链接/);
    assert.throws(() => plan.apply(), /链接/);
    assert.deepEqual(list(external), []);
    assert.equal(bytes(yaml).toString(), config);
});
