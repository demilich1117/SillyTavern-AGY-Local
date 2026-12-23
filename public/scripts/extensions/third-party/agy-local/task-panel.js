import {kinds,taskUrl} from './tasks.js';

const entries=Object.entries(kinds);
const count=n=>n.toLocaleString('zh-CN');
const make=(tag,text)=>{
    const node=document.createElement(tag);
    node.textContent=text;
    return node;
};
export const taskMarkup=`
    <details class="agy-more agy-tasks" data-aux>
        <summary><i class="fa-solid fa-code-branch" aria-hidden="true"></i>辅助模型<span data-aux-badge>未启用</span></summary>
        <p class="agy-hint">每项单独选模型，使用独立会话。主聊天优先，共用账号额度。</p>
        <div class="agy-task-grid">
        ${entries.map(([task,{label}])=>`<div class="agy-task-row">
            <label for="agy-task-${task}">${label}</label>
            <select class="text_pole" id="agy-task-${task}" data-picker-${task}><option value="">关闭</option></select>
            <button type="button" data-copy-${task} aria-label="复制${label}的酒馆任务地址" title="复制 ${taskUrl(task)}"><i class="fa-regular fa-copy" aria-hidden="true"></i></button>
        </div>`).join('')}
        </div>
        <div class="agy-line">
            <button type="button" data-sync>启用推荐模型并建档</button>
            <button type="button" data-refresh-models title="刷新辅助模型" aria-label="刷新辅助模型"><i class="fa-solid fa-arrows-rotate" aria-hidden="true"></i></button>
        </div>
        <p class="agy-hint" data-aux-note role="status"></p>
        <button type="button" data-meow hidden>接入喵喵大总结</button>
        <p class="agy-hint">在对应插件中选择「AGY · 填表」等档案。复制的地址仅供酒馆聊天补全使用。关闭任务会停用对应线路，保留档案。</p>
    </details>
    <details class="agy-more agy-jobs" data-jobs>
        <summary><i class="fa-solid fa-list-check" aria-hidden="true"></i>辅助任务<span data-jobs-badge>空闲</span></summary>
        <div data-job-list></div>
        <div data-task-usage></div>
        <p class="agy-hint" data-job-note>本页暂无记录。辅助任务不计入主聊天的统计。</p>
        <button type="button" data-job-clear hidden>清空辅助统计</button>
    </details>`;

// No message text, chat data or assistant answers in the task manager.
export function drawTasks(root,tasks,{jobs,recent}) {
    const field=name=>root.querySelector('[data-'+name+']');
    field('jobs-badge').setAttribute('data-active',String(jobs.length>0));
    field('jobs-badge').textContent=jobs.length?jobs.length+' 项未完成':recent.length?'最近 '+recent.length+' 项':'空闲';
    field('job-list').replaceChildren(...jobs.map(job=>{
        const row=make('div','');
        row.className='agy-job';
        const meta=make('div',kinds[job.task].label+' · '+job.state);
        meta.append(make('small',job.model));
        const cancel=make('button','取消');
        cancel.type='button';
        cancel.addEventListener('click',()=>tasks.cancel(job.turn));
        row.append(meta,cancel);
        return row;
    }));
    const totals=[];
    for (const [task,{label}] of entries) {
        const rows=recent.filter(job=>job.task===task);
        if (!rows.length) continue;
        const values=rows.map(x=>x.tokens).filter(Number.isFinite);
        const row=make('div','');
        row.className='agy-job';
        const info=make('div',label+' · '+rows.length+' 次');
        info.append(make('small',rows[0].state+' · '+(rows[0].elapsed/1000).toFixed(1)+' 秒 · '+rows[0].model));
        const total=make('b',values.length?count(values.reduce((a,b)=>a+b,0)):'—');
        total.append(make('small','tokens'));
        row.append(info,total);
        totals.push(row);
    }
    field('task-usage').replaceChildren(...totals);
    field('job-clear').hidden=!recent.length;
    field('job-note').textContent=recent.length?'按本页最近 20 项汇总已报告的 Token。每类显示最近一次状态，刷新后清空。':
        jobs.length?'主聊天优先，其余辅助任务按顺序执行。':'本页暂无记录。辅助任务不计入主聊天的统计。';
}

export function installTasks(root,{context,profiles,tasks,manage}) {
    const field=name=>root.querySelector('[data-'+name+']');
    const picker=task=>field('picker-'+task);
    const say=text=>{field('aux-note').textContent=text;};
    const saved=()=>context().extensionSettings.agy_local??{};
    const write=patch=>{
        const ctx=context();
        ctx.extensionSettings.agy_local={...saved(),...patch};
        ctx.saveSettingsDebounced();
    };
    const enabled=()=>entries.flatMap(([task])=>{
        const row=saved().aux?.[task];
        return row?.enabled && row.model ? [{task,model:row.model}] : [];
    });
    let options=[],loading,updating=false;
    const sync=field('sync');
    const meow=field('meow');
    const meowLabel='AGY · 总结';
    function meowState() {return window.MeowLargeSummary?.getState?.()?.externalRoute;}
    function showMeow() {
        const state=meowState();
        meow.hidden=!state || !saved().aux?.summary?.enabled;
        meow.textContent=saved().meow && state?.label===meowLabel?'断开喵喵大总结':'接入喵喵大总结';
    }
    function connectMeow(on) {
        const api=window.MeowLargeSummary;
        const state=meowState();
        if (!state || !api?.setExternalRoute) return false;
        if (!on) {
            if (saved().meow && state.label===meowLabel) api.setExternalRoute(null);
            return true;
        }
        if (state.registered) return Boolean(saved().meow && state.label===meowLabel);
        api.setExternalRoute({id:'agy-local-summary',label:meowLabel,resolve:()=>tasks.route('summary')});
        return true;
    }
    function paint() {
        const active=enabled();
        field('aux-badge').textContent=active.length?active.length+' / '+entries.length+' 已启用':'未启用';
        sync.textContent=active.length?'创建或同步辅助档案':'启用推荐模型并建档';
        sync.disabled=updating;
        for (const [task,{preferred}] of entries) {
            const input=picker(task);
            const value=active.find(item=>item.task===task)?.model??'';
            const list=options.map(m=>new Option((m.name||m.id)+(m.id===preferred?' · 推荐':''),m.id));
            if (value && !options.some(m=>m.id===value)) list.push(new Option(value+(options.length?' · 不可用':''),value));
            input.replaceChildren(new Option('关闭',''),...list);
            input.value=value;
            input.disabled=updating || (!options.length && !value);
        }
        showMeow();
    }
    function populate(list) {
        options=list.filter(row=>row.id && row.id!=='agy-default');
        paint();
    }
    async function refresh() {
        if (loading) return loading;
        say('正在读取本机可用模型…');
        loading=manage('models').then(list=>{
            populate(list);
            say(options.length?'选择模型即启用。已建档的任务会同步更新模型。':'没有可选模型，请检查 CLI 登录。');
        }).catch(err=>say(err.message)).finally(()=>{loading=undefined;});
        return loading;
    }
    async function apply(next,saveAll) {
        if (updating) return;
        updating=true;
        paint();
        try {
            const ids=saved().auxProfileIds??{};
            const toSync=next.filter(({task})=>saveAll || ids[task]);
            if (!next.length || next.some(x=>!options.some(m=>m.id===x.model))) throw new Error('当前账号缺少对应模型，请先手动选择可用型号。');
            const profilesSynced=toSync.length ? await profiles.syncAux(toSync) : [];
            const aux={...saved().aux};
            for (const {task,model} of next) aux[task]={enabled:true,model};
            write({aux});
            say(profilesSynced.length?'已同步 '+profilesSynced.map(row=>row.name).join('、')+'。':'模型已保存。需要酒馆档案时点上方按钮。');
        } catch (error) {say(error.message);}
        finally {updating=false;paint();}
    }
    for (const [task,{label}] of entries) {
        picker(task).addEventListener('change',async e=>{
            if (!e.isTrusted || updating) return paint();
            const model=e.target.value;
            if (model) return apply([{task,model}],false);
            if (task==='summary' && saved().meow) connectMeow(false);
            write({aux:{...saved().aux,[task]:{enabled:false}},...(task==='summary'?{meow:false}:{})});
            tasks.cancelAll(task);
            say(label+'已关闭，已取消该类未完成的请求。');
            paint();
        });
        field('copy-'+task).addEventListener('click',async e=>{
            if (!e.isTrusted) return;
            try {await navigator.clipboard.writeText(taskUrl(task)); say('已复制 '+taskUrl(task));}
            catch {say(taskUrl(task));}
        });
    }
    sync.addEventListener('click',async e=>{
        if (!e.isTrusted || updating) return;
        if (!options.length || loading) await refresh();
        if (!options.length) return;
        const active=enabled();
        const recommended=entries.filter(([key])=>key!=='other').map(([task,{preferred}])=>({task,model:preferred}));
        await apply(active.length?active:recommended,true);
    });
    meow.addEventListener('click',e=>{
        if (!e.isTrusted) return;
        const on=!(saved().meow && meowState()?.label===meowLabel);
        if (!connectMeow(on)) return say('大总结正在使用其他外部线路，未覆盖。');
        write({meow:on});
        showMeow();
        say(on?'请在喵喵大总结中选择「外部线路」。':'已断开 AGY 总结线路。');
    });
    field('aux').addEventListener('toggle',()=>{
        if (field('aux').open && !options.length) void refresh();
        showMeow();
    });
    field('refresh-models').addEventListener('click',e=>{if (e.isTrusted && !updating) void refresh();});
    field('job-clear').addEventListener('click',()=>tasks.clear());
    let restored=false;
    function restoreMeow() {
        if (!restored && meowState()) {
            restored=true;
            if (saved().meow && saved().aux?.summary?.enabled) connectMeow(true);
        }
        showMeow();
    }
    window.addEventListener('meow-large-summary-state',restoreMeow);
    restoreMeow();
    paint();
    say('推荐填表用 Helium Low，小剧场用 Hydrogen Medium，总结用 Helium Medium。');
    return {populate};
}
