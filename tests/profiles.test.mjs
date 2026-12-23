import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createProfiles } from '../public/scripts/extensions/third-party/agy-local/profiles.js';
import { address } from '../public/scripts/extensions/third-party/agy-local/transport.js';

function fixture(t, { main = 'openai', source = 'custom', url = 'https://old.invalid/v1', saved = true } = {}) {
    const events = [], changes = [], reads = [], listeners = new Map();
    const old = { id: 'old', name: '原档案', mode: 'cc', api: 'custom', model: 'old-model',
        'api-url': url, 'secret-id': 'key-id', preset: '原预设', proxy: '原代理' };
    const manager = { profiles: [old], selectedProfile: saved ? old.id : '' };
    const settings = { chat_completion_source: source, custom_url: url, custom_model: 'old-model',
        custom_prompt_post_processing: 'strict', reverse_proxy: '代理密码不进入档案' };
    let saves = 0, accepted = true, key = 'key-id';
    const ctx = {
        mainApi: main, chatCompletionSettings: settings, extensionSettings: {
            connectionManager: manager, agy_local: { kokMode: 'text', maxRounds: 55 },
        },
        CONNECT_API_MAP: { custom: { selected: 'openai', source: 'custom' }, claude: { selected: 'openai', source: 'claude' } },
        saveSettingsDebounced() { saves++; },
        eventTypes: new Proxy({}, { get: (_, key) => key }),
        eventSource: {
            on(name, fn) { listeners.set(name, [...(listeners.get(name) ?? []), fn]); },
            async emit(name, ...args) {
                events.push(structuredClone([name, ...args]));
                for (const listener of listeners.get(name) ?? []) listener(...args);
            },
        },
        SlashCommandParser: { commands: { 'secret-id': { callback(args, value) {
            reads.push([args.key, value]);
            return key;
        } } } },
    };
    function control(name, value, change, options = []) {
        return { value, options: options.map(value => ({ value })),
            dispatchEvent(event) {
                change(this.value);
                changes.push([name, event.type, settings.custom_url]);
            } };
    }
    const fields = {
        connection_profiles: { value: manager.selectedProfile, options: [{ value: '' }, { value: old.id, textContent: old.name }],
            appendChild(o) { this.options.push(o); },
            dispatchEvent() { assert.fail('不能通过宿主回放密钥、代理和预设'); } },
        api_key_custom: { value: '' },
        custom_api_url_text: control('url', url, value => settings.custom_url = value),
        custom_model_id: control('model', settings.custom_model, value => settings.custom_model = value),
        main_api: control('api', main, value => ctx.mainApi = value, ['openai', 'textgenerationwebui']),
        chat_completion_source: control('source', source, value => settings.chat_completion_source = value, ['custom', 'claude']),
    };
    const document = { getElementById: id => fields[id], createElement: () => ({}), querySelectorAll: () => [] };
    const window = { confirm: () => accepted };
    for (const [k, v] of Object.entries({ document, window })) {
        const before = Object.getOwnPropertyDescriptor(globalThis, k);
        t.after(() => before ? Object.defineProperty(globalThis, k, before) : delete globalThis[k]);
        Object.defineProperty(globalThis, k, { value: v, configurable: true });
    }
    const reload = () => createProfiles(() => ctx);
    return { old, manager, settings, fields, ctx, events, changes, reads, reload, profiles: reload(),
        accept: v => accepted = v, setKey: v => key = v, saves: () => saves };
}

test('新建和改名都只操作同一专属 ID，原有档案、设置、密钥、模型选择互不污染', async t => {
    const { ctx, profiles, manager, fields, old, events, settings, reads } = fixture(t);
    const before = structuredClone(old);
    await profiles.bind('  本机测试  ', 'gemini-a');
    const item = manager.profiles[1];
    assert.equal(manager.selectedProfile, item.id);
    assert.equal(fields.connection_profiles.value, item.id);
    assert.equal(settings.custom_url, address);
    assert.equal(settings.custom_model, 'gemini-a');
    assert.deepEqual(profiles.info(), { bound: true, name: '本机测试', model: 'gemini-a', active: true, canRestore: true, previousName: old.name });
    assert.equal(item.api, 'custom');
    assert.equal(item.mode, 'cc');
    assert.equal(item['api-url'], address);
    for (const key of ['secret-id', 'preset', 'proxy', 'prompt-post-processing']) {
        assert.equal(Object.hasOwn(item, key), false);
        assert.ok(item.exclude.includes(key));
    }
    assert.equal(ctx.extensionSettings.agy_local.kokMode, 'text');
    assert.equal(ctx.extensionSettings.agy_local.maxRounds, 55);
    assert.doesNotMatch(JSON.stringify([item, ctx.extensionSettings.agy_local]), /old\.invalid|key-id|原预设|原代理|代理密码/);
    assert.deepEqual(events.map(row => row[0]), ['CONNECTION_PROFILE_CREATED', 'CONNECTION_PROFILE_LOADED']);
    await profiles.bind('新名称', 'gemini-b');
    assert.equal(manager.profiles.length, 2);
    assert.equal(manager.profiles[1].id, item.id);
    assert.equal(fields.connection_profiles.options.length, 3);
    assert.equal(fields.connection_profiles.options[2].textContent, '新名称');
    assert.equal(events[2][0], 'CONNECTION_PROFILE_UPDATED');
    assert.equal(events[2][1].name, '本机测试');
    assert.equal(events[2][2].name, '新名称');
    settings.custom_model = 'chosen';
    await profiles.updateModel('chosen');
    assert.equal(item.model, 'chosen');
    manager.selectedProfile = old.id;
    await profiles.updateModel('unrelated');
    assert.equal(item.model, 'chosen');
    assert.deepEqual(old, before);
    assert.deepEqual(reads, []);
});

test('回切按原档案 ID 查找，即使重命名和刷新也不得误选同名条目', async t => {
    const { profiles, reload, manager, settings, fields, old, reads } = fixture(t);
    await profiles.bind('专用', 'agy-default');
    manager.profiles.push({ id: 'another', name: old.name, api: 'custom', 'api-url': 'https://another.invalid' });
    old.name = '改过的原档案';
    const restored = reload();
    assert.equal(restored.info().previousName, old.name);
    await restored.restore();
    assert.equal(manager.selectedProfile, old.id);
    assert.equal(fields.connection_profiles.value, old.id);
    assert.equal(settings.custom_url, old['api-url']);
    assert.equal(settings.custom_model, 'old-model');
    assert.equal(restored.info().canRestore, false);
    assert.deepEqual(reads, [['api_key_custom', '']]);
    await restored.bind('专用', 'gemini-a');
    assert.equal(manager.profiles.length, 3);
    assert.equal(restored.info().active, true);
});

test('自定义密钥变动、原档案删除或同名替代时均拒绝回切，不发送错误的凭据', async t => {
    const { profiles, manager, settings, setKey, old } = fixture(t);
    await profiles.bind('专用', 'agy-default');
    setKey('different-id');
    await assert.rejects(profiles.restore(), /密钥/);
    manager.profiles[0] = { ...old, id: 'replacement' };
    assert.equal(profiles.info().canRestore, false);
    await assert.rejects(profiles.restore(), /连接档案/);
    assert.equal(settings.custom_url, address);
});

test('未保存的地址需确认，只在本页恢复，密钥发生更改后停止回切', async t => {
    const { ctx, profiles, settings, reload, manager, accept, changes } = fixture(t, { saved: false });
    accept(false);
    await assert.rejects(profiles.bind('专用', 'agy-default'), /取消/);
    assert.deepEqual(changes, []);
    accept(true);
    await profiles.bind('专用', 'agy-default');
    assert.equal(reload().info().canRestore, false);
    assert.equal(profiles.info().canRestore, true);
    assert.doesNotMatch(JSON.stringify(ctx.extensionSettings.agy_local), /old\.invalid|old-model/);
    await profiles.restore();
    assert.equal(manager.selectedProfile, '');
    assert.equal(settings.custom_url, 'https://old.invalid/v1');
    await profiles.bind('专用', 'agy-default');
    await ctx.eventSource.emit('SECRET_ROTATED', 'api_key_custom');
    await assert.rejects(profiles.restore(), /密钥/);
    assert.equal(settings.custom_url, address);
});

test('优先填写本机地址再切聊天补全，主 API 与来源可在本页恢复', async t => {
    const { profiles, ctx, settings, changes } = fixture(t, { main: 'textgenerationwebui', source: 'claude', saved: false });
    await profiles.bind('专用', 'agy-default');
    assert.deepEqual(changes.filter(c => c[1] === 'change'), [['source', 'change', address], ['api', 'change', address]]);
    assert.equal(ctx.mainApi, 'openai');
    assert.equal(settings.chat_completion_source, 'custom');
    await profiles.restore();
    assert.equal(ctx.mainApi, 'textgenerationwebui');
    assert.equal(settings.chat_completion_source, 'claude');
    assert.equal(settings.custom_url, 'https://old.invalid/v1');
});

test('档案冲突、未保存密钥和缺失宿主控件均在改动前拦截，档案管理器关闭也能读取面板', async t => {
    const { profiles, fields, manager, ctx, changes, saves } = fixture(t);
    for (const bad of [' ', '<None>', '<img>', '原档案', '名\n称']) {
        await assert.rejects(profiles.bind(bad, 'agy-default'));
    }
    fields.api_key_custom.value = 'unsaved';
    await assert.rejects(profiles.bind('专用', 'agy-default'), /密钥/);
    fields.api_key_custom.value = '';
    delete fields.custom_model_id;
    await assert.rejects(profiles.bind('专用', 'agy-default'), /API/);
    delete ctx.extensionSettings.connectionManager;
    assert.deepEqual(profiles.info(), { bound: false, model: '', name: '', active: false, canRestore: false, previousName: '' });
    await assert.rejects(profiles.bind('专用', 'agy-default'), /档案管理器/);
    assert.equal(manager.profiles.length, 1);
    assert.deepEqual(changes, []);
    assert.equal(saves(), 0);
});

test('用户的同地址档案或已改为其他用途的 AGY 档案不得被认领', async t => {
    const { ctx, manager, old, profiles } = fixture(t, { url: address });
    ctx.extensionSettings.agy_local.profileId = old.id;
    assert.equal(profiles.info().bound, false);
    await profiles.bind('专用', 'agy-default');
    const item = manager.profiles[1];
    item['api-url'] = 'https://elsewhere.invalid';
    await profiles.updateModel('do-not-change');
    assert.equal(item.model, 'agy-default');
    await assert.rejects(profiles.bind(item.name, 'agy-default'), /同名/);
    assert.equal(manager.profiles.length, 2);
});

const tasks = ['table', 'theater', 'summary', 'other'];
const entries = tasks.map(task => ({ task, model: 'gemini-' + task }));

test('四个辅助档案分别按 ID 保存，保持主连接、选择、未保存密钥和原设置不变', async t => {
    const { profiles, ctx, manager, fields, settings, changes, reads, saves, events } = fixture(t);
    await profiles.bind('主聊天', 'agy-default');
    const original = structuredClone({ selected: manager.selectedProfile, settings, profiles: manager.profiles, info: profiles.info() });
    const saved = structuredClone(ctx.extensionSettings.agy_local);
    fields.api_key_custom.value = 'unsaved-key';
    changes.length = events.length = 0;
    const result = await profiles.syncAux(entries);
    const ids = ctx.extensionSettings.agy_local.auxProfileIds;
    assert.deepEqual(Object.keys(ids), tasks);
    assert.equal(new Set(Object.values(ids)).size, 4);
    assert.deepEqual(ctx.extensionSettings.agy_local, { ...saved, auxProfileIds: ids });
    assert.deepEqual(result.map(p => p.name), ['AGY · 填表', 'AGY · 小剧场', 'AGY · 总结', 'AGY · 其他']);
    for (const { task, id, name, model } of result) {
        const item = manager.profiles.find(p => p.id === id);
        assert.equal(id, ids[task]);
        assert.equal(item.model, 'gemini-' + task);
        assert.equal(item.model, model);
        assert.equal(item.name, name);
        assert.equal(item.mode, 'cc');
        assert.equal(item.api, 'custom');
        assert.equal(item['api-url'], 'agy-local://aux/' + task);
        assert.deepEqual(Object.keys(item).sort(), ['api', 'api-url', 'exclude', 'id', 'mode', 'model', 'name']);
        for (const key of ['preset', 'proxy', 'secret-id', 'prompt-post-processing']) assert.ok(item.exclude.includes(key));
        assert.equal(fields.connection_profiles.options.find(o => o.value === id).textContent, name);
    }
    assert.deepEqual(events.map(e => e[0]), tasks.map(() => 'CONNECTION_PROFILE_CREATED'));
    assert.deepEqual({ selected: manager.selectedProfile, settings, profiles: manager.profiles.slice(0, 2), info: profiles.info() }, original);
    assert.equal(fields.connection_profiles.value, original.selected);
    assert.equal(fields.api_key_custom.value, 'unsaved-key');
    assert.deepEqual(changes, []);
    assert.deepEqual(reads, []);
    assert.equal(saves(), 2);
});

test('辅助同步幂等，刷新后按 ID 保留改名，只更新指定任务。删除后安全重建', async t => {
    const { profiles, ctx, manager, fields, events, reload, saves } = fixture(t, { saved: false });
    const first = await profiles.syncAux(entries.slice(0, 2));
    const [old, table, theater] = manager.profiles;
    const untouched = structuredClone([old, theater]);
    assert.deepEqual(await reload().syncAux(entries.slice(0, 2)), first);
    assert.equal(saves(), 1);
    table.name = '自定表格';
    const [updated] = await reload().syncAux([{ task: 'table', model: 'gemini-new' }]);
    assert.deepEqual(updated, { ...first[0], name: '自定表格', model: 'gemini-new' });
    assert.deepEqual([old, theater], untouched);
    assert.equal(ctx.extensionSettings.agy_local.auxProfileIds.theater, theater.id);
    assert.equal(manager.profiles.length, 3);
    assert.equal(fields.connection_profiles.options.length, 4);
    assert.deepEqual(events.at(-1), ['CONNECTION_PROFILE_UPDATED', { ...table, model: 'gemini-table' }, table]);
    manager.profiles.splice(1, 1);
    const [replacement] = await reload().syncAux([entries[0]]);
    assert.notEqual(replacement.id, first[0].id);
    assert.equal(replacement.name, 'AGY · 填表');
    assert.equal(manager.selectedProfile, '');
    assert.equal(fields.connection_profiles.value, '');
    assert.equal(saves(), 3);
});

test('辅助档案按整批验证，非法任务、同名及已改作他用的档案不覆盖、不部分写入', async t => {
    const { profiles, manager, ctx, fields, saves, events } = fixture(t);
    await profiles.syncAux([entries[0]]);
    const table = manager.profiles[1];
    const update = { task: 'table', model: 'gemini-new' };
    manager.profiles.push({ ...table, id: 'unrelated', name: 'ＡＧＹ · 总结', 'api-url': 'agy-local://aux/summary' });
    const original = structuredClone(ctx.extensionSettings);
    for (const item of [null, { task: '__proto__' }, { task: 'constructor', model: 'x' }, { task: 'other', model: '' }, update, entries[2]]) {
        await assert.rejects(profiles.syncAux([update, entries[1], item]));
        assert.deepEqual(ctx.extensionSettings, original);
    }
    await assert.rejects(profiles.syncAux([update, , entries[1]]), /任务/);
    manager.profiles.push({ ...table, name: '重复 ID' });
    await assert.rejects(profiles.syncAux([update]), /重复 ID/);
    manager.profiles.pop();
    assert.deepEqual(ctx.extensionSettings, original);
    table['api-url'] = 'https://elsewhere.invalid';
    await assert.rejects(profiles.syncAux([entries[1], update]), /档案/);
    table['api-url'] = 'agy-local://aux/table';
    table['secret-id'] = 'different-key';
    await assert.rejects(profiles.syncAux([update]), /档案/);
    ctx.extensionSettings.disabledExtensions = ['connection-manager'];
    await assert.rejects(profiles.syncAux([entries[1]]), /档案管理器/);
    assert.equal(saves(), 1);
    assert.equal(events.length, 1);
    assert.equal(fields.connection_profiles.options.length, 3);
    assert.equal(table.model, 'gemini-table');
});

// Exercise the installed host's two service classes with a mock fetch. Never load user data or bootstrap ST.
const scripts = new URL('../../../../SillyTavern/public/scripts/', import.meta.url);
const serviceFiles = ['extensions/shared.js', 'custom-request.js'].map(path => new URL(path, scripts));
test('宿主 ConnectionManagerRequestService 实际请求保留辅助地址与模型，无需选择主档案', {
    skip: serviceFiles.every(file => existsSync(file)) ? false : '缺少相邻的 SillyTavern 前端源码',
}, async t => {
    const { ctx, profiles, manager, changes } = fixture(t, { main: 'textgenerationwebui', source: 'claude' });
    ctx.extensionSettings.disabledExtensions = [];
    const calls = [];
    const env = {
        SillyTavern: { getContext: () => ctx }, CONNECT_API_MAP: ctx.CONNECT_API_MAP, proxies: [],
        t: String.raw, getRequestHeaders: () => ({}), AbortController,
        fetch: async (url, options) => {
            calls.push({ url, body: JSON.parse(options.body) });
            return Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' } }] });
        },
    };
    function load(file, name) {
        const source = readFileSync(file, 'utf8');
        const start = source.indexOf('export class ' + name + ' {');
        assert.notEqual(start, -1);
        const end = source.indexOf('\n}', start);
        assert.notEqual(end, -1);
        return runInNewContext('(' + source.slice(start + 'export '.length, end + 2) + ')', env);
    }
    ctx.ChatCompletionService = load(serviceFiles[1], 'ChatCompletionService');
    const service = load(serviceFiles[0], 'ConnectionManagerRequestService');
    const results = await profiles.syncAux(entries);
    for (const { task, id, model } of results) {
        assert.ok(service.isProfileSupported(service.getProfile(id)));
        const answer = await service.sendRequest(id, '离线测试', 123, { extractData: false });
        assert.equal(answer.choices[0].message.content, 'ok');
        const { url, body } = calls.at(-1);
        assert.equal(url, '/api/backends/chat-completions/generate');
        assert.equal(body.custom_url, 'agy-local://aux/' + task);
        assert.equal(body.chat_completion_source, 'custom');
        assert.equal(body.model, model);
        assert.equal(body.max_tokens, 123);
        assert.deepEqual(body.messages, [{ role: 'user', content: '离线测试' }]);
        for (const key of ['secret_id', 'reverse_proxy', 'proxy_password', 'type']) assert.ok(!Object.hasOwn(body, key));
    }
    assert.equal(calls.length, 4);
    assert.equal(ctx.mainApi, 'textgenerationwebui');
    assert.equal(manager.selectedProfile, 'old');
    assert.deepEqual(changes, []);
});
