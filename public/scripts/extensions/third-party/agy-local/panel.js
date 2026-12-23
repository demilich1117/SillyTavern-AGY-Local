import { taskMarkup } from './task-panel.js';

const policies = {
    stop: '超限时停止，保留全部内容。单次上限为 188,000 个 UTF-8 字节。',
    compact: '只在重建超限时省略最早可核对的完整问答，保留设定和当前输入。酒馆历史不变。',
    split: '超限时最多调用 6 次 ACP，额外消耗额度。仅支持普通文字。回执异常会立即停止。',
};
const longModes = ['memory','dynamic'];
function reuseNote(mode, rounds) {
    if (!mode) return '仅在已发送的设定和历史完全一致时复用会话。';
    const dynamic = mode==='dynamic' ? '支持按条件触发的世界书和 EJS 模板。重发已识别的动态系统提示和本轮注入，要求模型以新内容为准。' : '';
    return '最多连续 '+rounds+' 轮，之后按酒馆最新摘要重建。会话内已发送的原文仍会保留。'+dynamic+'编辑原聊天或预设仍会重建。';
}
const integer = (x,max,fallback) => Number.isInteger(x) && x>0 && x<=max ? x : fallback;
export function sessionSettings(ctx) {
    const raw=ctx.extensionSettings?.agy_local ?? {};
    const dynamic=raw.reuseMode==='dynamic';
    return {
        maxRounds:integer(raw.maxRounds,200,48),
        idleMinutes:integer(raw.idleMinutes,240,30),
        overflow:Object.hasOwn(policies,raw.overflow) ? raw.overflow : 'stop',
        ...(longModes.includes(raw.reuseMode) ? {reuseMode:raw.reuseMode} : {}),
        ...(dynamic && raw.fixedReuse===true ? {fixedReuse:true} : {}),
        ...(dynamic && raw.adaptiveReuse===true ? {adaptiveReuse:true} : {}),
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
        <div data-transfer hidden>
            <div class="agy-heading"><span data-transfer-current></span><b data-transfer-difference></b></div>
            <div class="agy-heading"><span data-transfer-total></span><b data-transfer-rate></b></div>
        </div>
        <div class="agy-cache-bars">
            <div><div class="agy-heading"><span>本地增量复用率</span><b data-reuse-text>—</b></div>
                <progress max="100" value="0" data-reuse-bar aria-label="增量复用率"></progress></div>
            <div><div class="agy-heading"><span>CLI 缓存读取占比 · 估算</span><b data-read-text>—</b></div>
                <progress max="100" value="0" data-read-bar aria-label="CLI 缓存读取占比估算"></progress></div>
        </div>
        <p class="agy-hint" data-cache-detail></p>
        <p data-cache-reason class="agy-hint"></p>
        <div data-diagnostics hidden>
            <div class="agy-heading">
                <span>最近一轮诊断</span>
                <button type="button" class="menu_button" data-copy-diagnostics aria-describedby="agy-log-note"><i class="fa-regular fa-copy" aria-hidden="true"></i>复制诊断</button>
            </div>
            <p data-cache-usage class="agy-hint"></p>
            <p data-cache-diagnostic class="agy-hint"></p>
            <p id="agy-log-note" data-log-note class="agy-hint" role="status"></p>
            <textarea data-log-text class="text_pole" aria-label="手动复制脱敏诊断" rows="5" readonly hidden></textarea>
        </div>
        <p class="agy-hint">合计取最近 20 轮中成功的主聊天。本地提交按字节比较，无法推算 Token 或扣费。CLI 读取占比 ≈ 缓存读取 ÷（输入 + 缓存读取）。缺项或分片报告不全时显示「—」，该轮不计入读取占比。</p>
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
            <p class="agy-hint" data-turn-diagnostic hidden></p>
            <dl data-totals></dl>
            <p class="agy-hint" data-turn-read></p>
            <p class="agy-hint" data-time></p>
            <p data-models></p>
            <p class="agy-hint">仅统计 CLI 报告的 Token，缺失值显示为 —。刷新页面会清空记录。</p>
            <button type="button" class="menu_button" data-clear>清空统计</button>
        </section>
    </details>
    ${taskMarkup}
    <details class="agy-more agy-settings" data-session-settings>
        <summary><i class="fa-solid fa-sliders" aria-hidden="true"></i>会话与超限处理<span data-policy-badge></span></summary>
        <label for="agy-reuse-mode">会话复用方式</label>
        <select id="agy-reuse-mode" class="text_pole" aria-describedby="agy-reuse-note" data-reuseMode>
            <option value="strict">严格核对（默认）</option>
            <option value="memory">长线摘要</option>
            <option value="dynamic">长线摘要 + 动态提示</option>
        </select>
        <p id="agy-reuse-note" data-reuse-note class="agy-hint"></p>
        <div class="agy-dynamic-options" data-dynamic-options hidden>
            <div>
                <label><input type="checkbox" data-fixedReuse aria-describedby="agy-fixed-note">固定提示复用</label>
                <p class="agy-hint" id="agy-fixed-note">按角色卡和预设分别识别稳定的长条目。首次发全文，核实后在原位置引用。条目变动会重新观察。若模型漏掉要求，请关闭此项。</p>
                <div class="agy-heading agy-learning">
                    <span role="status" data-learning-status>学习记录 · —</span>
                    <button type="button" class="menu_button" data-learning-refresh aria-label="刷新学习记录组数"><i class="fa-solid fa-rotate" aria-hidden="true"></i>刷新</button>
                    <button type="button" class="menu_button" data-forget>清空学习记录</button>
                </div>
                <p class="agy-hint">本地只保存匹配指纹和稳定性计数。重启酒馆或重置会话会保留记录，首轮仍发送全文。</p>
            </div>
            <div>
                <label><input type="checkbox" data-adaptiveReuse aria-describedby="agy-adaptive-note">自适应重建</label>
                <p class="agy-hint" id="agy-adaptive-note">满 8 轮后逐轮评估，最多 16 轮，仍受下方轮数上限限制。上下文增长过快、摘要变化较多或用量缺失时可能提前重建。</p>
            </div>
        </div>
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
        <p class="agy-hint">严格核对默认最多 48 轮，空闲 30 分钟后关闭。按账号保存，下轮生效。更换复用方式或超限策略会重建会话。</p>
        <button type="button" class="menu_button" data-reset><i class="fa-solid fa-rotate-left" aria-hidden="true"></i>重置会话</button>
    </details>`;

const number = n => Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—';
function percent(n) {
    if (!Number.isFinite(n)) return '—';
    if (n>0 && n<0.05) return '<0.1%';
    if (n<100 && n>=99.95) return '>99.9%';
    return number(Math.round(n*10)/10)+'%';
}
const validCount = value => Number.isSafeInteger(value) && value>=0;
const count = value => validCount(value) ? String(value) : '—';
const seconds = n => Number.isFinite(n) ? (n/1000).toFixed(1)+' 秒' : '—';
const bytes = n => Number.isFinite(n) ? (n/1000).toFixed(1)+' kB' : '—';
const history=[];
let root, current, lastReason, updateLearning;
const field = name => root.querySelector('[data-'+name+']');
function node(tag, text) {
    const el=document.createElement(tag);
    el.textContent=text;
    return el;
}

// Only export the server's descriptive labels and the listed counters. Neither
// the complete event nor the DOM is a safe source for a shareable diagnostic.
function diagnosticLabel(value) {
    return typeof value==='string' ? value.replace(/[\da-f]{32,}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/gi,'[已隐藏]').trim() : '';
}
const readEstimate = row => 'CLI 缓存读取占比（估算）'+percent(cacheStats([row]).readPercent);
function turnUsage(row, format=number) {
    const input=row.usage?.inputTokens;
    return '本轮输入 '+(validCount(input)?format(input):'—')+' Token · '+readEstimate(row);
}
function diagnosticLog() {
    return history.slice().reverse().map(row=>{
        const {time,reuse,metrics:m,usage}=row;
        const type=m.round ? (reuse?'增量':'全量') : '—';
        const round='第 '+count(m.round)+' / '+count(m.maxRounds)+' 轮';
        return [
            [time,type,round,diagnosticLabel(m.reason)].filter(Boolean).join(' · '),
            diagnosticLabel(m.diagnostic),
            '发送 '+count(m.sentBytes)+' B · 全量 '+count(m.fullBytes)+' B · 缓存读取 '+count(usage?.cachedReadTokens)+' · 写入 '+count(usage?.cachedWriteTokens),
            turnUsage(row,count),
        ].filter(Boolean).join('\n');
    }).join('\n\n');
}
async function copyDiagnostics(event) {
    if (!event.isTrusted || !history.length) return;
    const latest=history[0], log=diagnosticLog();
    const note=field('log-note'), area=field('log-text');
    try {
        await navigator.clipboard.writeText(log);
        if (history[0]!==latest) return;
        area.hidden=true;
        area.value='';
        note.textContent='已复制本页最近 '+history.length+' 轮诊断，不含聊天正文。';
    } catch {
        if (history[0]!==latest) return;
        note.textContent='无法写入剪贴板，请手动复制下方诊断。';
        area.value=log;
        area.hidden=false;
        area.focus();
        area.select();
    }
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
    field('turn-diagnostic').textContent=diagnosticLabel(m.diagnostic);
    field('turn-diagnostic').hidden=!field('turn-diagnostic').textContent;
    const counts=[['输入','inputTokens'],['输出','outputTokens'],['缓存读取','cachedReadTokens'],
        ['缓存写入','cachedWriteTokens'],['思考','thoughtTokens'],['总计','totalTokens']];
    field('totals').replaceChildren(...counts.flatMap(([label,key])=>[node('dt',label),node('dd',number(usage[key]))]));
    field('turn-read').textContent=readEstimate(row);
    field('time').textContent='首个文本块 '+seconds(m.firstMs)+' · 总耗时 '+seconds(m.totalMs);
}
const successful = row => !row.failed && !row.blocked && row.metrics?.limit;
export function cacheStats(rows) {
    let turns=0, reused=0, reported=0, read=0, input=0;
    for (const row of rows) {
        if (!successful(row)) continue;
        turns++;
        if (row.reuse) reused++;
        const {inputTokens:a,cachedReadTokens:b}=row.usage??{};
        if (row.metrics.partialUsage || ![a,b].every(validCount)) continue;
        reported++;
        read+=b;
        input+=a;
    }
    return {turns,reused,reported,read,input,
        reusePercent:turns?100*reused/turns:null,readPercent:read+input?100*read/(read+input):null};
}
function drawTransfer(rows) {
    const measured=rows.filter(({metrics:m})=>Number.isSafeInteger(m.fullBytes) && m.fullBytes>0 &&
        Number.isSafeInteger(m.sentBytes) && m.sentBytes>=0);
    const size=n=>n<1000 ? number(n)+' B' : bytes(n);
    const volume=(sent,full)=>'实发 '+size(sent)+' / 全量 '+size(full);
    const difference=(sent,full)=>{
        const delta=Math.abs(full-sent), rate=100*delta/full;
        return (sent>full?'多发 ':'少发 ')+number(delta)+' B（'+percent(rate)+'）';
    };
    const latest=measured[0] && measured[0]===history[0] ? measured[0].metrics : null;
    field('transfer').hidden=!measured.length;
    field('transfer-current').textContent=latest?'本轮'+volume(latest.sentBytes,latest.fullBytes):'本轮未计入统计';
    field('transfer-difference').textContent=latest?difference(latest.sentBytes,latest.fullBytes):'';
    let sent=0, full=0;
    for (const {metrics} of measured) {
        sent+=metrics.sentBytes;
        full+=metrics.fullBytes;
    }
    field('transfer-total').textContent=full?measured.length+' 轮合计 · '+volume(sent,full):'';
    field('transfer-rate').textContent=full?difference(sent,full):'';
}
function rebuildSummary(rows) {
    const full=rows.filter(row=>!row.reuse && row.metrics.reason);
    if (!full.length) return '';
    const reasons=new Map();
    for (const {metrics} of full) {
        const reason=diagnosticLabel(metrics.reason);
        reasons.set(reason,(reasons.get(reason)??0)+1);
    }
    const [reason,times]=[...reasons].sort((a,b)=>b[1]-a[1])[0];
    if (times>1) return '常见全量原因 · '+reason+'（'+times+' 次）';
    const latest='上次全量发送 · '+reason;
    if (full.length<2) return latest;
    if (reason==='设定或历史内容变化' && /系统|世界书|EJS/.test(full[0].metrics.diagnostic)) {
        return latest+'。可检查世界书触发条件和 EJS 模板。';
    }
    if (reason==='上次回复与酒馆记录不同') return latest+'。可检查回复正则和摘要插件。';
    if (reason==='重生成' || reason==='滑动候选') return latest+'。直接发送新消息可尝试复用。';
    return latest;
}
function drawCache() {
    const stats=cacheStats(history);
    const rows=history.filter(successful);
    drawTransfer(rows);
    field('cache-badge').textContent=stats.turns?percent(stats.reusePercent)+' 复用':'等待首轮';
    field('reuse-text').textContent=percent(stats.reusePercent);
    field('read-text').textContent=percent(stats.readPercent);
    field('reuse-bar').value=stats.reusePercent??0;
    field('read-bar').value=stats.readPercent??0;
    field('cache-detail').textContent=stats.turns?
        stats.reused+' / '+stats.turns+' 轮增量 · '+stats.reported+' 轮报告缓存用量':'发送后可查看复用记录。';
    field('cache-reason').textContent=rebuildSummary(rows);
    field('diagnostics').hidden=!history.length;
    field('cache-usage').textContent=history.length?turnUsage(history[0]):'';
    field('cache-diagnostic').textContent=diagnosticLabel(history[0]?.metrics.diagnostic) || diagnosticLabel(history[0]?.metrics.reason);
    field('log-note').textContent=history.length?'复制本页最近 '+history.length+' 轮诊断，不含聊天正文。':'';
    field('log-text').hidden=true;
    field('log-text').value='';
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
    else {
        field('turn-diagnostic').textContent='';
        field('turn-read').textContent='';
    }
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
        if (!r.failed && !r.blocked && part.metrics?.learning) updateLearning(part.metrics.learning);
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

function installLearning(manage) {
    const settings=field('session-settings'), status=field('learning-status');
    const button=field('learning-refresh'), forget=field('forget');
    let busy=false, latest;
    function show(data) {
        if (!validCount(data?.count) || typeof data.available!=='boolean') return false;
        latest=data;
        status.textContent='学习记录 · '+data.count+' 组'+(data.available?'':'（本地存储不可用）');
        return true;
    }
    async function request(clear=false) {
        if (!manage || busy) return;
        if (clear && !window.confirm('确定清空本机当前账号下所有角色卡和预设的学习记录？此操作无法撤销。聊天、会话和设置会保留，开启固定提示复用后会重新学习。')) return;
        const before=latest;
        busy=button.disabled=forget.disabled=true;
        status.textContent=clear?'正在清空学习记录…':'正在查询学习记录…';
        try {
            const data=await manage(clear?'forget':'learning');
            // A completed turn may report a newer count while a read is pending.
            if (!clear && before!==latest) return;
            if ((clear && (data?.ok!==true || data.count!==0)) || !show(data)) throw new Error();
        } catch (error) {
            if (clear || before===latest) status.textContent=error?.status===409?'请等待本轮结束后重试。':
                clear?'清空失败，请刷新核对。':'暂时无法读取学习记录，请重试。';
        } finally { busy=button.disabled=forget.disabled=false; }
    }
    button.addEventListener('click',e=>e.isTrusted && request());
    forget.addEventListener('click',e=>e.isTrusted && request(true));
    const check=()=>{
        if (settings.open && !field('dynamic-options').hidden && !latest) return request();
    };
    settings.addEventListener('toggle',check);
    return {show,check};
}

export function installPanel(panel,context,notify,manage) {
    root=panel;
    const learning=installLearning(manage);
    updateLearning=learning.show;
    const keys=['maxRounds','idleMinutes','overflow','reuseMode'];
    const switches=['fixedReuse','adaptiveReuse'];
    const refresh=()=>{
        const settings=sessionSettings(context());
        for (const key of keys) field(key).value=String(settings[key]??'strict');
        const dynamic=settings.reuseMode==='dynamic';
        field('dynamic-options').hidden=!dynamic;
        learning.check();
        for (const key of switches) {
            field(key).disabled=!dynamic;
            field(key).checked=settings[key]===true;
        }
        const rounds=settings.reuseMode?Math.min(settings.maxRounds,settings.adaptiveReuse?16:8):settings.maxRounds;
        field('reuse-note').textContent=reuseNote(settings.reuseMode,rounds);
        field('policy').textContent=policies[settings.overflow];
        field('policy-badge').textContent=rounds+' 轮 · '+settings.idleMinutes+' 分钟';
    };
    for (const key of [...keys,...switches]) {
        const input=field(key);
        input.addEventListener('change',e=>{
            if (!e.isTrusted) return refresh();
            const ctx=context();
            let value=input.value;
            if (switches.includes(key)) {
                if (ctx.extensionSettings.agy_local?.reuseMode!=='dynamic') return refresh();
                value=input.checked===true;
            } else if (key==='overflow') {
                if (!Object.hasOwn(policies,value) || (value!=='stop' && !window.confirm(policies[value]+' 确认保存此设置？'))) return refresh();
            } else if (key==='reuseMode') {
                if (value!=='strict' && !longModes.includes(value)) return refresh();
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
    field('copy-diagnostics').addEventListener('click',copyDiagnostics);
    field('seek').addEventListener('input',e=>showTurn(Number(e.target.value)));
    field('clear').addEventListener('click',()=>{
        history.length=0;
        lastReason=undefined;
        drawHistory();
        if (!current) field('meter').hidden=true;
    });
    refresh();
}
