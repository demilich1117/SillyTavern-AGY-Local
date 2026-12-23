import { taskMarkup } from './task-panel.js';

const policies = {
    stop: '超限时停止，保留全部内容。单次上限为 188,000 个 UTF-8 字节。',
    compact: '只在重建超限时省略最早可核对的完整问答，保留设定和当前输入。酒馆历史不变。',
    split: '超限时最多调用 6 次 ACP，额外消耗额度。仅支持普通文字。回执异常会立即停止。',
};
const integer = (x,max,fallback) => Number.isInteger(x) && x>0 && x<=max ? x : fallback;
export function sessionSettings(ctx) {
    const raw=ctx.extensionSettings?.agy_local ?? {};
    return {
        maxRounds:integer(raw.maxRounds,200,48),
        idleMinutes:integer(raw.idleMinutes,240,30),
        overflow:Object.hasOwn(policies,raw.overflow) ? raw.overflow : 'stop',
        trimSpaces:ctx.powerUserSettings?.trim_spaces === true,
    };
}

export const panelMarkup = `
    <section class="agy-meter" data-meter hidden aria-label="最近一轮">
        <div class="agy-heading"><strong data-round></strong><span data-volume></span></div>
        <div class="agy-capacity">
            <div>
                <span class="agy-label" data-space-label>上下文重建余量</span>
                <div class="agy-space"><strong data-space></strong> kB</div>
                <p data-size class="agy-hint"></p>
            </div>
            <div class="agy-dial" aria-hidden="true">
                <svg viewBox="0 0 96 96" fill="none">
                    <circle cx="48" cy="48" r="45" stroke="currentColor" stroke-width="3" stroke-dasharray="1 5.283" opacity=".34" />
                    <circle cx="48" cy="48" r="36" class="agy-track" stroke-width="7"/>
                    <circle cx="48" cy="48" r="36" data-arc pathLength="100" stroke="currentColor" stroke-width="7" stroke-linecap="round" transform="rotate(-90 48 48)"/>
                </svg>
                <b data-percent></b>
            </div>
        </div>
        <p data-warning role="status" hidden></p>
        <p data-reason class="agy-hint"></p>
        <div class="agy-numbers">
            <div><span>本轮 Token</span><b data-tokens>—</b></div>
            <div><span>缓存读取</span><b data-cached>—</b></div>
            <div><span>总耗时</span><b data-latency>—</b></div>
        </div>
    </section>
    <details class="agy-more agy-cache">
        <summary><i class="fa-solid fa-layer-group" aria-hidden="true"></i>主聊天缓存<span data-cache-badge>等待首轮</span></summary>
        <div class="agy-cache-bars">
            <div><div class="agy-heading"><span>增量复用率</span><b data-reuse-text>—</b></div>
                <progress max="100" value="0" data-reuse-bar aria-label="增量复用率"></progress></div>
            <div><div class="agy-heading"><span>缓存读取占比 · 估算</span><b data-read-text>—</b></div>
                <progress max="100" value="0" data-read-bar aria-label="缓存读取占比估算"></progress></div>
        </div>
        <p class="agy-hint" data-cache-detail></p>
        <p data-cache-reason class="agy-hint"></p>
        <p class="agy-hint">统计最近 20 轮中成功的主聊天。读取占比 ≈ 缓存读取 ÷（输入 + 缓存读取），缺项不计。实际扣额以官方为准。</p>
    </details>
    <details class="agy-more agy-log" data-log>
        <summary><i class="fa-solid fa-chart-column" aria-hidden="true"></i>主聊天用量<span data-log-count>暂无记录</span></summary>
        <p class="agy-hint" data-empty>发送后可查看每轮用量。统计只保留在当前页面。</p>
        <section data-charts hidden>
            <div class="agy-heading"><strong data-total></strong><span data-selected></span></div>
            <div class="agy-plot">
                <ol data-recent aria-hidden="true"></ol>
                <input type="range" aria-label="查看历史轮次" data-seek min="0" max="19" step="1">
            </div>
            <div class="agy-axis"><span>较早</span><span>拖动查看每轮</span><span>最新</span></div>
            <div data-inspect></div>
            <dl data-totals></dl>
            <p class="agy-hint" data-time></p>
            <p data-models></p>
            <p class="agy-hint">仅统计 CLI 报告的 Token，缺失值显示为 —。刷新页面会清空记录。</p>
            <button type="button" class="menu_button" data-clear>清空统计</button>
        </section>
    </details>
    ${taskMarkup}
    <details class="agy-more agy-settings">
        <summary><i class="fa-solid fa-sliders" aria-hidden="true"></i>会话与超限处理<span data-policy-badge></span></summary>
        <div class="agy-options">
            <label>空闲关闭（分钟）<input class="text_pole" type="number" min="1" max="240" step="1" data-idleMinutes></label>
            <label>会话轮数上限<input class="text_pole" type="number" min="1" max="200" step="1" data-maxRounds></label>
        </div>
        <label for="agy-overflow">单次提示超限时</label>
        <select id="agy-overflow" class="text_pole" aria-describedby="agy-overflow-note" data-overflow>
            <option value="stop">停止并提醒（默认）</option>
            <option value="compact">精简最早的历史问答</option>
            <option value="split">分片发送（额外调用）</option>
        </select>
        <p id="agy-overflow-note" data-policy class="agy-hint"></p>
        <p class="agy-hint">默认保留 48 轮，空闲 30 分钟后关闭。按账号保存，下轮生效。更换超限策略会重建会话。</p>
        <button type="button" class="menu_button" data-reset><i class="fa-solid fa-rotate-left" aria-hidden="true"></i>重置会话</button>
    </details>`;

const number = n => Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—';
const seconds = n => Number.isFinite(n) ? (n/1000).toFixed(1)+' 秒' : '—';
const bytes = n => Number.isFinite(n) ? (n/1000).toFixed(1)+' kB' : '—';
const history=[];
let root, current, lastReason;
const field = name => root.querySelector('[data-'+name+']');
function node(tag, text) {
    const el=document.createElement(tag);
    el.textContent=text;
    return el;
}

export function summarize(rows) {
    const models=new Map();
    for (const {model,usage} of rows) {
        const stats=models.get(model) ?? {count:0,known:0,total:0};
        stats.count++;
        if (Number.isFinite(usage?.totalTokens)) {
            stats.known++;
            stats.total+=usage.totalTokens;
        }
        models.set(model,stats);
    }
    return Array.from(models,([model,s])=>model+' · '+s.count+' 轮 · '+number(s.known?s.total:null)+' tokens'+
        (s.known<s.count?'（'+(s.count-s.known)+' 轮未报告）':''));
}

function showTurn(index) {
    const row=history.at(-1-index);
    if (!row) return;
    const m=row.metrics, usage=row.usage??{};
    const label=row.time+' · '+row.status;
    field('total').textContent=number(usage.totalTokens)+' tokens';
    field('selected').textContent=label;
    field('seek').setAttribute('aria-valuetext',label+' · '+number(usage.totalTokens)+' tokens');
    Array.from(field('recent').children).forEach((el,i)=>el.setAttribute('data-current',String(i===index)));
    field('inspect').textContent=[row.model,m.reason,m.stage&&row.failed?m.stage+'失败':'',m.parts>1?m.calls+' 次调用':''].filter(Boolean).join(' · ');
    const counts=[['输入','inputTokens'],['输出','outputTokens'],['缓存读取','cachedReadTokens'],
        ['缓存写入','cachedWriteTokens'],['思考','thoughtTokens'],['总计','totalTokens']];
    field('totals').replaceChildren(...counts.flatMap(([label,key])=>[node('dt',label),node('dd',number(usage[key]))]));
    field('time').textContent='首个文本块 '+seconds(m.firstMs)+' · 总耗时 '+seconds(m.totalMs);
}
export function cacheStats(rows) {
    let turns=0, reused=0, reported=0, read=0, input=0;
    for (const row of rows) {
        if (row.failed || row.blocked || !row.metrics?.limit) continue;
        turns++;
        if (row.reuse) reused++;
        const {inputTokens:a,cachedReadTokens:b}=row.usage??{};
        if (row.metrics.partialUsage || ![a,b].every(n=>Number.isSafeInteger(n) && n>=0)) continue;
        reported++;
        read+=b;
        input+=a;
    }
    return {turns,reused,reported,read,input,
        reusePercent:turns?100*reused/turns:null,readPercent:read+input?100*read/(read+input):null};
}
function drawCache() {
    const stats=cacheStats(history);
    const percent=n=>n===null?'—':number(Math.round(n*10)/10)+'%';
    field('cache-badge').textContent=stats.turns?percent(stats.reusePercent)+' 复用':'等待首轮';
    field('reuse-text').textContent=percent(stats.reusePercent);
    field('read-text').textContent=percent(stats.readPercent);
    field('reuse-bar').value=stats.reusePercent??0;
    field('read-bar').value=stats.readPercent??0;
    field('cache-detail').textContent=stats.turns?
        stats.reused+' / '+stats.turns+' 轮增量 · '+stats.reported+' 轮报告缓存用量':'发送后可查看复用记录。';
    field('cache-reason').textContent=lastReason?'上次全量发送 · '+lastReason:'';
}
function drawHistory() {
    drawCache();
    field('models').textContent=summarize(history).join('\n');
    field('log-count').textContent=history.length?'最近 '+history.length+' 轮':'暂无记录';
    field('empty').hidden=history.length>0;
    field('charts').hidden=!history.length;
    const peak=Math.max(1,...history.map(r=>r.usage?.totalTokens ?? 0));
    field('recent').replaceChildren(...history.slice().reverse().map(r=>{
        const li=node('li','');
        li.setAttribute('data-error',String(r.failed));
        const bar=node('span','');
        bar.setAttribute('style','height:'+Math.max(4,Math.min(100,(r.usage?.totalTokens ?? 0)*100/peak))+'%');
        li.append(bar);
        return li;
    }));
    const slider=field('seek');
    slider.disabled=history.length<2;
    slider.max=Math.max(1,history.length-1);
    slider.value=history.length-1;
    slider.setAttribute('style','width:'+((history.length-1)*100/Math.max(history.length,1))+'%');
    if (history.length) showTurn(history.length-1);
}

function drawLatest(r) {
    const m=r.metrics, usage=r.usage ?? {};
    field('meter').hidden=!m.limit;
    if (!m.limit) return;
    const left=m.limit-m.fullBytes;
    const space=Math.max(0,left/m.limit*100);
    field('meter').setAttribute('data-level',left<0?'over':space<=15?'low':'ok');
    field('round').textContent=(r.reuse?'增量':'全量')+' · 第 '+m.round+' / '+m.maxRounds+' 轮';
    field('volume').textContent=(r.finished?'本轮 ':'预计 ')+bytes(m.sentBytes);
    field('space-label').textContent=left<0?'上下文重建超出上限':'上下文重建余量';
    field('space').textContent=(Math.abs(left)/1000).toFixed(1);
    field('size').textContent='全量 '+bytes(m.fullBytes)+' / '+bytes(m.limit);
    field('arc').setAttribute('stroke-dasharray',space+' 100');
    field('percent').textContent=left<0?'超限':space>0&&space<1?'<1%':Math.floor(space)+'%';
    const warnings=[];
    if (left<0) warnings.push('完整重建已超限');
    else if (space<=15) warnings.push('全量容量不足 15%');
    if (m.round>=m.maxRounds) warnings.push('下轮将重建');
    if (m.dropped) warnings.push('会话已省略 '+m.dropped+' 条旧消息');
    if (m.parts>1) warnings.push('分片调用 '+(r.finished?m.calls:m.parts)+' 次');
    if (m.partialUsage) warnings.push('仅部分分片报告了用量');
    field('warning').hidden=!warnings.length;
    field('warning').textContent=warnings.join(' · ');
    field('reason').textContent=[m.reason,m.tail?'尾部提示 '+m.tail+' 条':'',r.failed?(m.stage||'提交')+'失败':''].filter(Boolean).join(' · ');
    field('reason').title=r.reuse && lastReason ? '上次重建原因为'+lastReason : '';
    field('tokens').textContent=number(usage.totalTokens);
    field('cached').textContent=number(usage.cachedReadTokens);
    field('latency').textContent=seconds(m.totalMs);
}

export function drawQuota(container, {rows,at}) {
    const items=rows.map(row=>{
        const group=node('div','');
        group.className='agy-pool';
        const header=node('div','');
        header.className='agy-heading';
        header.append(node('span',row.pool+' · '+row.window),node('b',row.pct));
        const line=document.createElement('progress');
        line.max=100;
        line.value=parseFloat(row.pct);
        line.setAttribute('aria-label',row.pool+' '+row.window+'剩余');
        group.setAttribute('data-level',line.value<=15?'low':'ok');
        group.append(header,line);
        if(row.reset) group.append(node('small',new Date(row.reset).toLocaleString('zh-CN',{
            month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false,
        })+' 重置'));
        return group;
    });
    if(at) items.push(node('small',new Date(at).toLocaleTimeString('zh-CN',{hour12:false})+' 更新 · 缓存 30 秒'));
    container.replaceChildren(...items);
}

export function observe(part, request) {
    if (!root) return;
    if (part.event==='start' || !current || current.id!==request.turn) {
        current={id:request.turn,model:part.model || request.model,metrics:{},start:performance.now(),
            reuse:Boolean(part.reuse),time:new Date().toLocaleTimeString('zh-CN',{hour12:false})};
    }
    const r=current;
    if (part.event==='start') setIndicator('生成中','busy');
    if (part.event==='done') setIndicator(part.blocked?'未完成':r.reuse?'增量复用':'全量发送',part.blocked?'warn':'ok');
    if (part.event==='error') setIndicator(part.cancelled?'已停止':'未完成','warn');
    Object.assign(r.metrics,part.metrics);
    if (part.event==='start' && !part.reuse) lastReason=r.metrics.reason;
    if (part.event==='text') r.metrics.firstMs ??= performance.now()-r.start;
    if (part.event==='done' || part.event==='error') {
        r.finished=true;
        r.blocked=Boolean(part.blocked);
        r.failed=part.event==='error';
        r.status=part.cancelled ? '取消' : r.failed ? '失败' : part.blocked ? '未完成' : r.reuse ? '增量' : '全量';
        r.metrics.totalMs ??= performance.now()-r.start;
        r.usage=part.usage;
        history.unshift(r);
        if (history.length>20) history.pop();
        current=undefined;
        drawHistory();
    }
    drawLatest(r);
}

export function setIndicator(text,level) {
    if (!root) return;
    field('state').textContent=text;
    field('state').setAttribute('data-level',level);
}

export function installPanel(panel,context,notify) {
    root=panel;
    const refresh=()=>{
        const settings=sessionSettings(context());
        for (const key of ['maxRounds','idleMinutes','overflow']) field(key).value=String(settings[key]);
        field('policy').textContent=policies[settings.overflow];
        field('policy-badge').textContent=settings.maxRounds+' 轮 · '+settings.idleMinutes+' 分钟';
    };
    for (const key of ['maxRounds','idleMinutes','overflow']) {
        const input=field(key);
        input.addEventListener('change',e=>{
            if (!e.isTrusted) return refresh();
            const ctx=context();
            let value=input.value;
            if (key==='overflow') {
                if (!Object.hasOwn(policies,value) || (value!=='stop' && !window.confirm(policies[value]+' 确认保存此设置？'))) return refresh();
            } else {
                value=integer(Number(value),key==='maxRounds'?200:240,null);
                if (!value) {
                    notify(key==='maxRounds'?'会话轮数应为 1 到 200 的整数。':'空闲时间应为 1 到 240 的整数。');
                    return refresh();
                }
            }
            ctx.extensionSettings.agy_local={...ctx.extensionSettings.agy_local,[key]:value};
            ctx.saveSettingsDebounced();
            refresh();
            notify('会话设置已保存，下一轮生效。');
        });
    }
    field('seek').addEventListener('input',e=>showTurn(Number(e.target.value)));
    field('clear').addEventListener('click',()=>{
        history.length=0;
        lastReason=undefined;
        drawHistory();
        if (!current) field('meter').hidden=true;
    });
    refresh();
}
