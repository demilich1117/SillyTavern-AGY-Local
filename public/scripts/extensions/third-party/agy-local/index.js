import { address, connect, isLocal, types } from './transport.js';
import { historyBounds, historyRevision, longHistory, savedReply, loreRevision, renderedHistory } from './history.js';
import { fixedHints } from './fixed.js';
import { createTasks, taskOf, wrapTasks } from './tasks.js';
import { installTasks, drawTasks } from './task-panel.js';
import { createProfiles } from './profiles.js';
import { installPanel, observe, panelMarkup, sessionSettings, drawQuota, setIndicator } from './panel.js';

const context = () => SillyTavern.getContext();
const isCustom = () => context().mainApi === 'openai' && context().chatCompletionSettings?.chat_completion_source === 'custom';
const active = () => isCustom() && isLocal(context().chatCompletionSettings);
const kokMode = () => context().extensionSettings?.agy_local?.kokMode === 'text' ? 'text' : 'native';
const { eventTypes: events, eventSource: bus } = context();
let panel, gesture, pending, approval, controller, openAI, tasks;
let forwardedRetry, posted, cardStart;
let receipt, completed, tracked, awaitingRender;
const modelId = value => value?.trim() || 'agy-default';
const binding = () => {
    const ctx=context();
    return {model:modelId(ctx.chatCompletionSettings.custom_model),
        chat:ctx.getCurrentChatId?.(), actor:ctx.characterId, group:ctx.groupId};
};
function sameBinding(saved, body) {
    if (!active() || !isLocal(body)) return false;
    const current=binding();
    return current.chat===saved.chat && current.group===saved.group && (current.actor===saved.actor || current.group!=null) &&
        current.model===saved.model && modelId(body.model)===saved.model;
}
let scope = crypto.randomUUID();
let status = '尚未连接';
function notify(message) {
    status = message;
    if (panel) panel.querySelector('[data-status]').textContent = status;
    if (message.startsWith('已连接 ·')) setIndicator('已连接','ok');
    else if (message.startsWith('正在')) setIndicator('准备中','busy');
    else if (message.startsWith('已停止')) setIndicator('已停止','warn');
}
function discard() { gesture = forwardedRetry = posted = cardStart = pending = approval = undefined; }
const fresh = item => item?.scope === scope && item.expires >= Date.now();
function latestPlayer(row) {
    return row?.is_user === true && !row.is_system && typeof row.mes === 'string' && row.mes.trim() &&
        context().chat?.at(-1) === row;
}
function stop() {
    discard();
    completed=tracked=awaitingRender=undefined;
    controller?.abort();
    controller = undefined;
}
function consume(body) {
    const permit = approval;
    if (!permit || permit.turn !== body.__agyLocal || permit.type !== body.type) return null;
    approval = undefined;
    if (!fresh(permit) || (permit.player !== undefined && !latestPlayer(permit.player))) return null;
    if (!sameBinding(permit.binding,body)) throw new Error('聊天、连接或模型已变化，已取消。请确认后重新发送。');
    const options = context().extensionSettings?.keep_on_keeping_on;
    // Never let KOK's strict or immersion checks silently disappear on a loading-order conflict.
    if (document.getElementById('kok-envelope-settings')) {
        if (options?.input && body.type !== 'impersonate' && !body.tools?.some(t=>t.function?.name==='kok_read_input')) {
            throw new Error('KOK 未能封装玩家输入，本轮未发送。请检查玩家发言，避免使用「单条消息」后处理。');
        }
        if (options?.output && !body.tools?.some(t => t.function?.name === 'kok_emit_answer')) {
            notify('KOK 输出封装没有生效，请刷新并检查工具或预设兼容性。');
            throw new Error(status);
        }
        if (options?.immersion && !body.messages?.some(m => m.role === 'system' &&
            JSON.stringify(m.content)?.includes('[本轮创作与交付]'))) {
            throw new Error('KOK 沉浸创作没有生效，请检查扩展顺序和预设。');
        }
    }
    tracked=permit.settings.reuseMode ? {turn:permit.turn,stream:permit.clientStream,lore:permit.lore} : undefined;
    completed=awaitingRender=undefined;
    return {turn:permit.turn, scope, kokMode:permit.kokMode, settings:permit.settings, historyHint:permit.historyHint};
}

// Inspect the final array after EJS handlers. A KOK envelope must only
// use the verified history hint captured before its input transformation.
function usesEnvelope(ctx) {
    const mode=ctx.extensionSettings?.keep_on_keeping_on;
    return mode?.input || mode?.output || ['pinyin','mars','base64'].includes(mode?.obfuscation);
}
async function afterTemplates(request) {
    const ctx=context(), manager=openAI?.promptManager;
    if (request.tools?.length || usesEnvelope(ctx)) return;
    try {
        const lore=tracked?.turn===request.turn ? tracked.lore : undefined;
        const prepared=await renderedHistory(ctx,request,manager,receipt,lore);
        if (request.settings.fixedReuse && prepared.historyHint?.long) {
            try {
                prepared.historyHint.long.fixed=await fixedHints(ctx,request,manager,prepared.historyHint);
            } catch { /* Unverified tails always travel in full. */ }
        }
        Object.assign(request,prepared);
    } catch { request.historyHint=undefined; }
}

const {manage, intercept, auxiliary, respond} = connect({next:window.fetch.bind(window), origin:location.origin,
    getTasks:()=>tasks, afterTemplates,
    headers:() => context().getRequestHeaders(), notify, consume,
    observe(part,request) {
        if (part.event==='done' && !part.blocked && tracked?.turn===request.turn) completed=tracked;
        observe(part,request);
    },
    track:ctrl => {
        controller = ctrl;
        ctrl.signal.addEventListener('abort', () => {
            if (controller === ctrl) {
                controller = undefined;
                notify('已停止，未重试。');
            }
        }, {once:true});
    }});
window.fetch = intercept;

// The Codex / ChatGPT theme forwards a row click synchronously unless it
// opens a confirmation dialog. A failed precheck or cancellation must not
// arm an unrelated script click on the hidden ST menu item.
function expectRetry() {
    const ctx = context(), reply = ctx.chat?.at(-1);
    if (!reply || reply.is_user || reply.is_system) return;
    const popups = ctx.Popup?.util?.popups;
    const previous = popups?.at(-1);
    const retry = forwardedRetry = {scope, binding:binding(), reply, expires:Date.now()+120000};
    setTimeout(() => {
        if (forwardedRetry !== retry) return;
        const dialog = popups?.at(-1);
        if (!dialog || dialog === previous || dialog.type !== ctx.POPUP_TYPE.CONFIRM) {
            forwardedRetry = undefined;
            return;
        }
        retry.dialog = dialog;
        dialog.dlg.addEventListener('close', () => {
            if (forwardedRetry === retry) forwardedRetry = undefined;
        }, {once:true});
    }, 0);
}
function arm(e) {
    const target = e.target;
    if (e.type === 'click' && forwardedRetry && target?.closest?.('#option_regenerate')) {
        const retry = forwardedRetry;
        forwardedRetry = undefined;
        if (!e.isTrusted && fresh(retry) && active() && context().chat?.at(-1) === retry.reply &&
            (!retry.dialog || retry.dialog.result === context().POPUP_RESULT.AFFIRMATIVE)) {
            gesture = {scope, binding:retry.binding, expires:Date.now()+5000,
                type:retry.binding.group == null ? 'regenerate' : 'normal'};
        }
    }
    if (!e.isTrusted || !active()) return;
    if (e.type === 'click' && target?.closest?.('#chat .last_mes .cg-regenerate')) return expectRetry();
    if (e.type === 'keydown') {
        if (e.isComposing || e.repeat || e.shiftKey) return;
        const send = e.key === 'Enter' && (target?.id === 'send_textarea' || target?.closest?.('#send_but,#option_regenerate,#mes_continue,#mes_impersonate'));
        const swipe = e.key === 'ArrowRight' && (target === document.body || target?.closest?.('#chat') || (target?.id === 'send_textarea' && !target.value));
        if (!send && !swipe) return;
    } else if (!target?.closest?.('#send_but,#option_regenerate,#option_continue,#mes_continue,#option_impersonate,#mes_impersonate,.swipe_right')) return;
    // Sending on ST's welcome page creates an Assistant chat before Generate().
    const ctx = context();
    const welcomeText = ctx.characterId == null && !ctx.groupId &&
        (target?.id === 'send_textarea' || target?.closest?.('#send_but'))
        ? document.getElementById('send_textarea')?.value : null;
    gesture = {scope, expires:Date.now()+5000, welcomeText, binding:binding()};
}
document.addEventListener('click', arm, true);
document.addEventListener('keydown', arm, true);

// /send and TavernHelper createChatMessages append before /trigger. A filled
// textarea appends after GENERATION_AFTER_COMMANDS, once ST has applied macros
// and regexes. Only a new user row can complete either kind of normal turn.
if (events.MESSAGE_SENT && events.GENERATION_STARTED) {
    bus.on(events.MESSAGE_SENT, index => {
        if (!active()) return;
        const chat = context().chat;
        if (!chat || index !== chat.length - 1 || !latestPlayer(chat[index])) return;
        if (pending?.player === null && index === pending.nextIndex) {
            pending.player = chat[index];
        } else if (!pending && !approval && !controller) {
            posted = {scope, binding:binding(), player:chat[index], expires:Date.now()+15000};
        }
    });
    bus.on(events.GENERATION_STARTED, (type, options, dry) => {
        if (dry) return;
        cardStart = undefined;
        if (type !== 'normal' || options?.quiet_prompt || options?.automatic_trigger || !active()) return;
        const current = binding();
        if (current.actor == null && current.group == null) return;
        const input = document.getElementById('send_textarea')?.value?.trim();
        if (input && !input.startsWith('/')) {
            cardStart = {scope, binding:current, player:null, nextIndex:context().chat.length, expires:Date.now()+15000};
        } else if (!input && fresh(posted) && latestPlayer(posted.player)) {
            cardStart = posted;
        }
    });
}
bus.on(events.GENERATION_AFTER_COMMANDS, (type, options, dry) => {
    if (dry || !types.has(type)) return;
    // Two overlapping requests of the same type cannot be distinguished at
    // SETTINGS_READY. ST groups deliberately re-enter Generate for a member.
    if (pending?.type === type && pending.binding.group == null) pending = undefined;
    if (options?.quiet_prompt || options?.automatic_trigger) return;
    const source = fresh(gesture) && (!gesture.type || gesture.type === type) ? gesture :
        type === 'normal' && fresh(cardStart) ? cardStart : undefined;
    gesture = forwardedRetry = posted = cardStart = undefined;
    if (!source) return;
    // Freeze account preferences for this turn, including slow prompt preparation.
    pending = {type, scope, kokMode:kokMode(), binding:source.binding, settings:sessionSettings(context()),
        player:source.player, nextIndex:source.nextIndex,
        turn:crypto.randomUUID(), expires:Date.now()+120000};
});
// Observe the source before ST-Prompt-Template filters or expands entries.
// Do not modify the event payload or pass book contents into the request.
if (events.WORLDINFO_ENTRIES_LOADED && typeof bus.makeFirst==='function') {
    bus.makeFirst(events.WORLDINFO_ENTRIES_LOADED,async data=>{
        const turn=pending;
        if (turn?.settings.reuseMode!=='dynamic' || turn.lore || turn.scope!==scope) return;
        try { turn.lore=await loreRevision(data); } catch { /* Fall back to exact template checks. */ }
    });
}
bus.on(events.CHAT_COMPLETION_SETTINGS_READY, async data => {
    if (taskOf(data)) return;
    if (!pending || data.type !== pending.type) return;
    approval = pending;
    pending = undefined;
    if (!sameBinding(approval.binding,data)) {
        approval=undefined;
        data.__agyLocalCancelled=true;
        return;
    }
    if (approval.player !== undefined && !latestPlayer(approval.player)) {
        approval=undefined;
        return;
    }
    data.__agyLocal = approval.turn;
    approval.clientStream=Boolean(data.stream);
    // Host 1.19.1 preserves identifiers on the prompt manager but not in getChat().
    // Compare history values and the surrounding structure. Other hosts can omit this hint.
    const permit=approval, ctx=context();
    try {
        const hint=historyBounds(openAI?.promptManager?.messages,data.messages,ctx.chat,data.type);
        if (hint) data.__agyPlayerIndex=hint.end-1;
        if (permit.settings.reuseMode && usesEnvelope(ctx)) {
            permit.historyHint=await longHistory(ctx,data.messages,data.type,permit.settings.reuseMode,openAI?.promptManager,receipt,hint,permit.lore);
        } else if (hint && !permit.settings.reuseMode) {
            permit.historyHint={...hint,...await historyRevision(ctx,data.messages,hint,openAI?.promptManager)};
        }
    } catch { /* Missing host metadata only disables the boundary optimization. */ }
});
bus.on(events.GENERATION_STOPPED, stop);
bus.on(events.GENERATION_ENDED, () => {
    if (completed) {
        const chat=context().chat;
        receipt=savedReply(chat,completed.turn);
        // In streaming mode ST unlocks the UI before MESSAGE_RECEIVED. The
        // same message can still be processed by save-time extensions.
        if (completed.stream && receipt) {
            awaitingRender={turn:completed.turn,reply:new WeakRef(chat.findLast(m=>m && !m.is_system))};
        }
    }
    completed=tracked=undefined;
    discard();
    controller = undefined;
});
bus.on(events.CHARACTER_MESSAGE_RENDERED, index=>{
    const pending=awaitingRender;
    if (!pending || pending.turn!==receipt?.turn) return;
    const chat=context().chat;
    if (!chat[index] || chat[index]!==pending.reply.deref() || chat[index]!==chat.findLast(m=>m && !m.is_system)) return;
    awaitingRender=undefined;
    receipt=savedReply(chat,pending.turn);
});
bus.on(events.CHAT_CHANGED, () => {
    tasks?.cancelAll();
    const first = gesture;
    stop();
    receipt=undefined;
    scope = crypto.randomUUID();
    if (first?.welcomeText && first.expires > Date.now() &&
        first.welcomeText === document.getElementById('send_textarea')?.value) {
        gesture = {...first,scope,binding:{...binding(),model:first.binding.model}};
    }
});
window.addEventListener('pagehide', () => {stop();tasks?.cancelAll();});

function updateInput(id, value) {
    const field = document.getElementById(id);
    if (!field) throw new Error('未找到自定义聊天补全设置。');
    field.value = value;
    field.dispatchEvent(new Event('input',{bubbles:true}));
}

function mount() {
    const root = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!root || document.getElementById('agy-local')) return;
    panel = document.createElement('details');
    panel.id = 'agy-local';
    panel.innerHTML = `<summary class="inline-drawer-header"><b>AGY 本机对话 · ACP</b><small>1.6.2</small></summary>
        <div class="agy-panel">
            <div class="agy-connection">
                <div class="agy-heading">
                    <svg class="agy-mark" width="30" height="30" viewBox="0 0 32 32" fill="none" aria-hidden="true">
                        <path d="M3 22C9 22 11 6 16 6S23 22 29 22" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/>
                        <path d="M5 27C11 27 13 16 16 16S21 27 27 27" stroke="currentColor" opacity=".58" stroke-width="3.5" stroke-linecap="round"/>
                    </svg>
                    <strong>API 连接档案</strong>
                    <span class="agy-led" data-state>待连接</span>
                </div>
                <label class="agy-name"><i class="fa-solid fa-pen" aria-hidden="true"></i>
                    <input type="text" class="text_pole" data-name aria-label="AGY 连接档案名称" maxlength="64" autocomplete="off" placeholder="AGY 本机">
                </label>
                <select class="text_pole" aria-label="AGY 模型" data-model disabled><option value="agy-default">AGY 默认模型</option></select>
                <div class="agy-line">
                    <button type="button" class="menu_button" data-bind>一键创建并绑定</button>
                    <button type="button" class="menu_button" data-connect>仅连接</button>
                </div>
                <button type="button" class="menu_button" data-restore hidden></button>
                <p class="agy-state" data-status role="status"></p>
            </div>
            <div class="agy-quota">
                <div class="agy-heading"><strong>剩余额度</strong><button type="button" class="menu_button" data-usage><i class="fa-solid fa-arrows-rotate" aria-hidden="true"></i>查询</button></div>
                <div data-quota hidden></div>
            </div>
            ${panelMarkup}
            <details class="agy-more agy-mode">
                <summary><i class="fa-solid fa-puzzle-piece" aria-hidden="true"></i>KOK 工具<span data-mode-badge></span></summary>
                <label for="agy-local-mode">KOK 调用方式</label>
                <select id="agy-local-mode" class="text_pole" data-mode aria-describedby="agy-local-mode-hint">
                    <option value="native">原生工具白名单（默认）</option>
                    <option value="text">文字兼容</option>
                </select>
                <p class="agy-hint" id="agy-local-mode-hint" data-mode-hint></p>
                <p class="agy-hint">输入、输出和沉浸创作在 KOK 1.5.1 面板设置。</p>
            </details>
            <p class="agy-hint">主档案支持手动对话和角色卡发出的玩家消息。后台任务请用辅助档案。</p>
        </div>`;
    root.append(panel);
    installPanel(panel, context, notify, manage);
    const profiles=createProfiles(context);
    tasks=createTasks({context,execute:auxiliary,changed:state=>drawTasks(panel,tasks,state)});
    const taskPanel=installTasks(panel,{context,profiles,tasks,manage});
    window.AGYLocal=Object.freeze({
        version:'1.6.2',
        route:tasks.route,
        run:async (task,messages,options)=>(await tasks.run(task,messages,options)).content,
    });
    // APP_READY subscribers may install their own main-chat transforms after us.
    window.setTimeout?.(()=>{
        if (window.fetch!==intercept && document.getElementById('agy-local')===panel) {
            window.fetch=wrapTasks(window.fetch.bind(window),location.origin,respond);
        }
    },0);
    const profileName=panel.querySelector('[data-name]');
    const bind=panel.querySelector('[data-bind]');
    const restore=panel.querySelector('[data-restore]');
    const model = panel.querySelector('[data-model]');
    const quota = panel.querySelector('[data-quota]');
    const mode = panel.querySelector('[data-mode]');
    function showBinding(resetName=false) {
        const info=profiles.info();
        if (resetName) {
            profileName.value=info.name||'AGY 本机';
            const id=active()?modelId(context().chatCompletionSettings.custom_model):info.model||'agy-default';
            if (!Array.from(model.options).some(option=>option.value===id)) model.add(new Option(id,id));
            model.value=id;
            if (!active()) model.disabled=true;
        }
        bind.textContent=!info.bound?'一键创建并绑定':profileName.value.trim()!==info.name?'重命名并绑定':info.active?'重新连接':'切换到 AGY';
        restore.hidden=!info.canRestore;
        restore.textContent='切回 '+(info.previousName||'上次连接');
        panel.querySelector('[data-connect]').hidden=info.active;
    }
    showBinding(true);
    profileName.addEventListener('input',()=>showBinding());
    if (events.CONNECTION_PROFILE_LOADED) bus.on(events.CONNECTION_PROFILE_LOADED,()=>showBinding(true));
    function showMode() {
        mode.value = kokMode();
        panel.querySelector('[data-mode-badge]').textContent=mode.value==='native'?'原生白名单':'文字兼容';
        panel.querySelector('[data-mode-hint]').textContent = mode.value === 'native'
            ? '仅按 KOK 设置开放「读取本轮输入」和「提交回复」。工具调用可能增加用量。严格输出须实际提交。'
            : '不调用原生工具。由本机转换文本，严格输出须包含完整交付标记。';
    }
    showMode();
    mode.addEventListener('change', e => {
        if (!e.isTrusted || !['native','text'].includes(mode.value)) return showMode();
        const ctx = context();
        ctx.extensionSettings.agy_local = { ...ctx.extensionSettings.agy_local, kokMode:mode.value };
        ctx.saveSettingsDebounced();
        showMode();
        notify('下轮使用' + (mode.value === 'native' ? '原生工具白名单' : '文字兼容模式') + '。');
    });
    notify(status);
    let changing=false, chooseReplacement=false;
    function action(key, run) {
        const button = panel.querySelector('[data-'+key+']');
        const execute = async e => {
            const modifies=key!=='usage';
            if (!e.isTrusted || button.disabled || (modifies && changing)) return;
            if (modifies) changing=true;
            button.disabled = true;
            try { await run(); }
            catch (err) {
                if (key==='connect') setIndicator('连接失败','warn');
                notify(err instanceof TypeError ? '无法连接本机服务，请检查插件和酒馆端口。' : err.message);
            }
            finally {button.disabled = false; if (modifies) changing=false;}
        };
        button.addEventListener('click',execute);
        if (key==='bind') profileName.addEventListener('keydown',e=>{
            if (e.key!=='Enter' || e.isComposing || e.repeat || e.keyCode===229) return;
            e.preventDefault();
            void execute(e);
        });
    }
    function populate(list,selected) {
        taskPanel.populate(list);
        model.replaceChildren(...list.map(m=>new Option(m.name||m.id,m.id)));
        model.value=selected;
        model.disabled=false;
    }
    action('bind', async () => {
        const name=profileName.value.trim();
        if (!name) return notify('请输入连接档案名称。');
        if (pending || approval || controller) return notify('请等待本轮结束再切换档案。');
        const snapshot=()=>{
            const ctx=context(), settings=ctx.chatCompletionSettings;
            return JSON.stringify([ctx.mainApi,settings.chat_completion_source,settings.custom_url,settings.custom_model,
                ctx.extensionSettings.connectionManager?.selectedProfile,scope]);
        };
        const previous=snapshot();
        notify('正在与官方 AGY 握手…');
        try {
            const list=await manage('models');
            const {setOnlineStatus,resultCheckStatus}=await import('/script.js');
            if (snapshot()!==previous || pending || approval || controller || profileName.value.trim()!==name) throw new Error('档案、连接或聊天已变化，未切换档案。');
            const saved=profiles.info().model;
            const selected=(chooseReplacement?model.value:active()?context().chatCompletionSettings.custom_model:saved)||'agy-default';
            if (!list.some(m=>m.id===selected)) {
                populate(list,'agy-default');
                chooseReplacement=true;
                throw new Error('原模型已不可用，请在列表中选好模型再绑定。');
            }
            await profiles.bind(name,selected);
            if (!active()) throw new Error('酒馆未切换到本机连接。');
            populate(list,selected);
            chooseReplacement=false;
            setOnlineStatus('AGY · ACP');
            resultCheckStatus();
            showBinding(true);
            notify('已连接 · '+name+' · '+(list.length-1)+' 个模型');
            void refreshQuota();
        } catch (error) {setIndicator('未绑定','warn'); throw error;}
    });
    action('restore',async()=>{
        if (pending || approval || controller) return notify('请等待本轮结束再切换档案。');
        const {setOnlineStatus,resultCheckStatus}=await import('/script.js');
        await profiles.restore();
        setOnlineStatus('no_connection');
        resultCheckStatus();
        discard();
        scope=crypto.randomUUID();
        model.disabled=true;
        showBinding(true);
        setIndicator('已切回','idle');
        notify('已切回上次的 API 设置。需要时请在酒馆中点连接。');
    });
    action('connect', async () => {
        if (pending || approval || controller) return notify('请等待本轮结束再切换连接。');
        if (!isCustom()) return notify('请先切到聊天补全的「自定义」连接。');
        const current = context().chatCompletionSettings;
        const previousModel=current.custom_model;
        const old = current.custom_url;
        if (!active() && old && !window.confirm('将覆盖当前自定义地址和模型。请先保存原连接档案。继续连接本机 AGY？')) return;
        if (document.querySelector('#api_key_custom')?.value?.trim()) return notify('请先清空尚未保存的密钥输入框，无需删除已存密钥。');
        notify('正在与官方 AGY 握手…');
        const list = await manage('models');
        if (!isCustom() || context().chatCompletionSettings.custom_url !== old ||
            context().chatCompletionSettings.custom_model !== previousModel) return notify('连接已变化，本次未写入。');
        const selected = active() && list.some(m=>m.id === current.custom_model) ? current.custom_model : 'agy-default';
        populate(list,selected);
        updateInput('custom_api_url_text',address);
        updateInput('custom_model_id',selected);
        // Use ST's status probe without the Connect button's secret writer.
        const {setOnlineStatus, resultCheckStatus} = await import('/script.js');
        if (!active()) return notify('当前连接已改变。');
        setOnlineStatus('AGY · ACP');
        resultCheckStatus();
        notify('已连接 · ' + (list.length-1) + ' 个模型');
        void refreshQuota();
    });
    model.addEventListener('change', async e => {
        if (!e.isTrusted || pending || approval || controller || changing) {
            model.value=modelId(context().chatCompletionSettings.custom_model);
            return notify('请等待当前操作结束再切换模型。');
        }
        if (chooseReplacement) return notify('已选择替代模型，请点击绑定。');
        if (!active()) return notify('当前为其他连接，未更改模型。');
        updateInput('custom_model_id',model.value);
        try { await profiles.updateModel(model.value); }
        catch (error) {return notify(error.message);}
        notify('下轮使用 ' + model.selectedOptions[0].textContent);
    });
    action('reset', async () => {
        await manage('reset');
        scope = crypto.randomUUID();
        discard();
        setIndicator('已重置','idle');
        notify('本机会话已关闭，已保留学习记录。下轮将按酒馆上下文重建。');
    });
    let checking=false, quotaTime=0;
    async function refreshQuota() {
        if (checking) return;
        checking=true;
        quota.hidden = false;
        quota.textContent = '查询中…';
        try {
            const result=await manage('quota');
            drawQuota(quota,result);
            quotaTime=result.at;
        } catch (err) { quota.textContent = err.message; }
        finally {checking=false;}
    }
    action('usage',refreshQuota);
    panel.addEventListener('toggle',()=>{
        if (panel.open && active() && Date.now()-quotaTime>=30_000) void refreshQuota();
    });
}
bus.on(events.APP_READY, async () => {
    try { openAI=await import('/scripts/openai.js'); } catch { /* Fall back to exact history only. */ }
    mount();
});
