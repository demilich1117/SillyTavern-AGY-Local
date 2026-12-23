import { address, isLocal } from './transport.js';

// ST 1.19.1's /profile-create records the active secret, preset and proxy too.
// Use the native profile format, excluding those fields from subsequent updates.
const excluded = ['preset', 'proxy', 'stop-strings', 'start-reply-with', 'reasoning-template',
    'prompt-post-processing', 'secret-id', 'regex-preset'];
const auxNames = { table: 'AGY · 填表', theater: 'AGY · 小剧场', summary: 'AGY · 总结', other: 'AGY · 其他' };
const normalizeName = s => String(s).trim().normalize('NFKC').toLowerCase();
const field = id => document.getElementById(id);
const local = ctx => ctx.mainApi === 'openai' && isLocal(ctx.chatCompletionSettings);
const localUrl = url => isLocal({ chat_completion_source: 'custom', custom_url: url });
const requireThat = (ok, message) => { if (!ok) throw new Error(message); };

function byId(manager, id) {
    if (!id || !Array.isArray(manager?.profiles)) return;
    const matches = manager.profiles.filter(p => p?.id === id);
    return matches.length === 1 ? matches[0] : undefined;
}

function owned(item, url, prefix) {
    return item?.id?.startsWith?.(prefix) && item.mode === 'cc' && item.api === 'custom' &&
        item['api-url'] === url && !excluded.some(key => Object.hasOwn(item, key));
}

function binding(ctx) {
    const manager = ctx.extensionSettings?.connectionManager;
    const settings = ctx.extensionSettings?.agy_local ?? {};
    const item = byId(manager, settings.profileId);
    const profile = owned(item, address, 'agy-local-') ? item : undefined;
    const active = !!profile && manager.selectedProfile === profile.id && local(ctx);
    return { manager, settings, profile, active };
}

function checkModel(model) {
    requireThat(typeof model === 'string' && model.trim() && model.length <= 200 &&
        !/[\u0000-\u001f]/.test(model), '请选择可用的 AGY 模型。');
    return model.trim();
}

function profileSelect(ctx, manager) {
    const select = field('connection_profiles');
    requireThat(Array.isArray(manager?.profiles) && select && !ctx.extensionSettings.disabledExtensions?.includes('connection-manager'),
        '请先启用酒馆的连接档案管理器。');
    const spinner = field('connection_profile_spinner');
    requireThat(!spinner || spinner.classList.contains('hidden'), '酒馆正在切换档案，请稍后再试。');
    return select;
}

function controls(ctx, manager) {
    const select = profileSelect(ctx, manager);
    requireThat(!field('api_key_custom')?.value?.trim(), '自定义密钥输入框还有未保存的内容，请先处理后再切换。');
    return select;
}

function snapshot(ctx) {
    const s = ctx.chatCompletionSettings;
    return { main: ctx.mainApi, source: s.chat_completion_source, url: s.custom_url || '', model: s.custom_model || '' };
}

function switchTo(context, target) {
    const main = field('main_api'), source = field('chat_completion_source');
    const url = field('custom_api_url_text'), model = field('custom_model_id');
    const supports = (select, value) => select && Array.from(select.options).some(o => o.value === value);
    requireThat(url && model && supports(main, target.main) && supports(source, target.source),
        '未找到对应的酒馆 API 选项，请检查版本和连接设置。');
    if (target.main === 'openai' && target.source !== 'custom') {
        const inputs = document.querySelectorAll('#openai_api input[id^="api_key_"]');
        requireThat(!Array.from(inputs).some(input => input.value.trim()), '还有未保存的 API 密钥，请先处理后再切回。');
    }
    function set(node, value, event) {
        if (node.value === value) return;
        node.value = value;
        node.dispatchEvent(new Event(event, { bubbles: true }));
    }
    // Changing the source can trigger a status probe. Set the endpoint first,
    // and switch source while the chat-completion backend is inactive if possible.
    set(url, target.url, 'input');
    requireThat(context().chatCompletionSettings.custom_url === target.url, '酒馆未接受自定义地址，已停止切换。');
    set(model, target.model, 'input');
    if (target.main !== 'openai') set(main, target.main, 'change');
    set(source, target.source, 'change');
    if (target.main === 'openai') set(main, target.main, 'change');
    // The source handler may restore a stale model from the old provider's list.
    set(model, target.model, 'input');
    const actual = snapshot(context());
    requireThat(Object.keys(actual).every(key => actual[key] === target[key]), '酒馆连接设置已变化，请重新检查。');
}

function addOption(select, profile) {
    let option = Array.from(select.options).find(o => o.value === profile.id);
    if (!option) {
        const empty = select.selectedIndex === -1;
        option = document.createElement('option');
        option.value = profile.id;
        select.appendChild(option);
        if (empty) select.selectedIndex = -1;
    }
    option.textContent = profile.name;
}

function selectProfile(manager, select, profile) {
    if (profile) addOption(select, profile);
    // Dispatching "change" would replay the entire profile, including /secret-id.
    manager.selectedProfile = profile?.id ?? '';
    select.value = manager.selectedProfile;
    for (const id of ['update_connection_profile', 'reload_connection_profile', 'delete_connection_profile']) {
        field(id)?.classList.toggle('disabled', !profile);
    }
    const details = field('connection_profile_details_content');
    if (details && !details.classList.contains('hidden')) field('view_connection_profile')?.click();
}

function emit(ctx, event, ...args) {
    if (ctx.eventTypes?.[event]) return ctx.eventSource.emit(ctx.eventTypes[event], ...args);
}

export function createProfiles(context) {
    // Only an existing profile ID can survive reload. Unsaved URLs stay in this page.
    let previous, keyRevision = 0;
    const host = context();
    for (const name of ['SECRET_WRITTEN', 'SECRET_DELETED', 'SECRET_ROTATED', 'SECRET_EDITED']) {
        if (host.eventTypes?.[name]) host.eventSource.on(host.eventTypes[name], key => {
            if (key === 'api_key_custom') keyRevision++;
        });
    }

    function info() {
        const { manager, settings, profile, active } = binding(context());
        const old = byId(manager, settings.previousProfileId);
        const available = settings.previousProfileId ? !!old : !!previous && previous.owner === profile?.id;
        return { name: profile?.name || '', model: profile?.model || '', bound: !!profile, active,
            canRestore: active && available, previousName: old?.name || '' };
    }

    async function bind(name, model) {
        const ctx = context();
        const { manager, settings, profile } = binding(ctx);
        const select = controls(ctx, manager);
        name = typeof name === 'string' ? name.trim() : '';
        requireThat(name && name.length <= 64 && !/[<>\u0000-\u001f]/.test(name), '请输入 1 到 64 个字符的纯文本档案名称。');
        requireThat(!manager.profiles.some(p => p !== profile && normalizeName(p.name) === normalizeName(name)),
            '已有同名连接档案，请换一个名称。原档案未改动。');
        model = checkModel(model);
        const before = profile && structuredClone(profile);
        const item = profile ?? { id: 'agy-local-' + crypto.randomUUID(), mode: 'cc', api: 'custom',
            'api-url': address, exclude: [...excluded] };
        const old = byId(manager, manager.selectedProfile);
        const current = snapshot(ctx);
        const saved = old && old !== item && !localUrl(old['api-url']) &&
            (old.api === 'custom' ? old['api-url'] === current.url && current.main === 'openai' && current.source === 'custom'
                : ctx.CONNECT_API_MAP?.[old.api]?.selected === current.main && current.main !== 'openai' ||
                  current.main === 'openai' && ctx.CONNECT_API_MAP?.[old.api]?.source === current.source);
        if (current.url && !localUrl(current.url) && !(saved && old.api === 'custom')) {
            requireThat(window.confirm('当前自定义地址未保存在所选档案中。切换后仅本页可切回，刷新或关闭后将丢失该地址。继续吗？'),
                '已取消，原连接未改动。');
        }
        const remember = !local(ctx);
        switchTo(context, { main: 'openai', source: 'custom', url: address, model });
        if (remember) previous = { ...current, owner: item.id, keyRevision };
        Object.assign(item, { name, model });
        if (!profile) manager.profiles.push(item);
        ctx.extensionSettings.agy_local = { ...settings, profileId: item.id,
            previousProfileId: remember ? (saved ? old.id : null) : settings.previousProfileId ?? null };
        selectProfile(manager, select, item);
        ctx.saveSettingsDebounced();
        if (!profile) await emit(ctx, 'CONNECTION_PROFILE_CREATED', item);
        else if (before.name !== name || before.model !== model) await emit(ctx, 'CONNECTION_PROFILE_UPDATED', before, item);
        if (binding(context()).active) await emit(ctx, 'CONNECTION_PROFILE_LOADED', item.name);
    }

    async function restore() {
        const ctx = context();
        const { manager, settings, profile, active } = binding(ctx);
        const select = controls(ctx, manager);
        requireThat(active && info().canRestore, '上次连接档案不存在或已切换，请在酒馆中选择档案。');
        const old = byId(manager, settings.previousProfileId);
        const memory = previous?.owner === profile.id ? previous : null;
        const target = memory ? { ...memory } : { main: '', source: 'custom', url: '', model: '' };
        if (old?.api === 'custom') {
            requireThat(old.mode === 'cc' && old['api-url'] && !localUrl(old['api-url']), '原档案缺少可恢复的自定义地址。');
            Object.assign(target, { main: 'openai', source: 'custom', url: old['api-url'], model: old.model ?? memory?.model ?? '' });
            if (old['secret-id']) {
                const read = ctx.SlashCommandParser?.commands?.['secret-id']?.callback;
                const id = await read?.({ quiet: 'true', key: 'api_key_custom' }, '');
                requireThat(id === old['secret-id'], '当前自定义密钥与原档案不一致，请在酒馆中手动确认。');
            }
        } else if (old) {
            const api = ctx.CONNECT_API_MAP?.[old.api];
            requireThat(api?.selected, '原档案的 API 已不可用。');
            target.main = api.selected;
            if (api.source) target.source = api.source;
        }
        if (memory && memory.keyRevision !== keyRevision && !old?.['secret-id']) {
            throw new Error('自定义密钥选择已变化，请在酒馆中手动确认。');
        }
        const now = binding(context());
        requireThat(now.active && now.manager === manager && now.profile === profile &&
            now.settings.previousProfileId === settings.previousProfileId && byId(manager, settings.previousProfileId) === old,
            '连接档案已变化，已取消切换。');
        controls(context(), manager);
        switchTo(context, target);
        previous = undefined;
        delete now.settings.previousProfileId;
        selectProfile(manager, select, old);
        ctx.saveSettingsDebounced();
        await emit(ctx, 'CONNECTION_PROFILE_LOADED', old?.name ?? '<None>');
    }

    async function updateModel(value) {
        const ctx = context();
        const { profile, active } = binding(ctx);
        if (!active) return;
        const model = checkModel(value);
        if (model === profile.model) return;
        const before = structuredClone(profile);
        profile.model = model;
        ctx.saveSettingsDebounced();
        await emit(ctx, 'CONNECTION_PROFILE_UPDATED', before, profile);
    }

    async function syncAux(entries) {
        requireThat(Array.isArray(entries), '请选择辅助任务。');
        if (!entries.length) return [];
        const ctx = context();
        const { manager, settings } = binding(ctx);
        const select = profileSelect(ctx, manager);
        const ids = { ...settings.auxProfileIds };
        const seen = new Set();
        // Validate the entire batch before editing profiles or notifying other extensions.
        const plan = Array.from(entries, entry => {
            const task = entry?.task;
            requireThat(typeof task === 'string' && Object.hasOwn(auxNames, task) && !seen.has(task), '辅助任务无效或重复。');
            seen.add(task);
            const model = checkModel(entry.model);
            const url = 'agy-local://aux/' + task;
            const prefix = 'agy-local-aux-' + task + '-';
            const old = byId(manager, ids[task]);
            if (old) {
                requireThat(owned(old, url, prefix), auxNames[task] + ' 档案已改作其他用途，请先在酒馆中检查。');
                return { task, model, item: old, before: structuredClone(old) };
            }
            const name = auxNames[task];
            requireThat(!manager.profiles.some(p => (ids[task] && p.id === ids[task]) || normalizeName(p.name) === normalizeName(name)),
                name + ' 已有同名或重复 ID 的档案，请在酒馆中改名或检查后重试。');
            ids[task] = prefix + crypto.randomUUID();
            const item = { id: ids[task], name, mode: 'cc', api: 'custom', 'api-url': url, exclude: [...excluded] };
            return { task, model, item };
        });
        const events = [];
        for (const { model, item, before } of plan) {
            if (before?.model === model) continue;
            item.model = model;
            if (before) events.push(['CONNECTION_PROFILE_UPDATED', before, item]);
            else {
                manager.profiles.push(item);
                events.push(['CONNECTION_PROFILE_CREATED', item]);
            }
            addOption(select, item);
        }
        if (events.length) {
            ctx.extensionSettings.agy_local = { ...settings, auxProfileIds: ids };
            ctx.saveSettingsDebounced();
            for (const event of events) await emit(ctx, ...event);
        }
        return plan.map(({ task, item }) => ({ task, id: item.id, name: item.name, model: item.model }));
    }

    return { info, bind, restore, updateModel, syncAux };
}
