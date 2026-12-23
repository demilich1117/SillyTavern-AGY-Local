import * as windows from './runtime.mjs';

// Keep the installation plan separate from the process snapshot. A port is not
// an identity, and a process can change while the user is signing in.
export async function update({ folder, plan, check, ask, select, prepare, log, runtime = windows }) {
    const probe = () => runtime.inspect(folder, plan.port);
    const original = await probe();
    const changed = plan.changed > 0 || plan.configChanged;
    const candidate = original.state === 'running';
    const cancelled = () => log('已取消，未写入插件文件。');
    const abort = '酒馆状态已变化。为避免操作其他实例，已停止，请重新运行安装器。';
    if (candidate) {
        log('运行状态    检测到本机酒馆进程 ' + original.pid + '，端口 ' + original.port + '。');
    } else if (original.state === 'off') {
        log('运行状态    未检测到运行中的酒馆。安装后不会自动启动。');
    } else {
        log('运行状态    无法唯一确认酒馆进程。若使用自定义端口，请一并核对。');
    }
    if (!changed) log('插件文件及配置无需更新，不会关闭或重启酒馆。');
    if (check) return log('只读检查结束。未下载、登录、关闭酒馆或写入文件。');

    let action;
    if (changed && candidate) {
        log('请保存操作，等聊天和辅助任务结束。关闭前会用临时文件核对目录。');
        log('A  由安装器关闭，更新后自动重启');
        log('M  稍后按提示自行关闭，更新后自动重启');
        action = await select('输入 A 或 M 同意以上操作，直接回车取消。 ');
        if (!['A','M'].includes(action)) return cancelled();
    } else if (changed && original.state !== 'off') {
        if (await select('请先自行关闭酒馆。确认已关闭并同意安装后输入 C，直接回车取消。 ') !== 'C') return cancelled();
    } else if (!await ask()) return cancelled();

    await prepare();
    if (!changed) return 'unchanged';
    const offline = async () => {
        const current = await probe();
        return current.state === 'off' || (current.state === 'unknown' && original.state === 'unknown'
            && plan.port && !await runtime.listening(plan.port));
    };
    if (!candidate) {
        if (!await offline()) throw new Error('仍有服务占用酒馆端口或无法确认已关闭。请检查启动窗口及端口，再重新安装。');
        plan.apply();
        return 'installed';
    }

    async function verify() {
        if (!windows.sameServer(original, await probe()) || !plan.canRestart()) throw new Error(abort);
        if (!await runtime.proveFolder(folder, original)) {
            throw new Error('端口上的服务与所选酒馆目录无法匹配，未关闭任何进程。请检查选择的目录或自行关闭后重试。');
        }
    }

    log('正在核对酒馆目录及进程，请稍候…');
    await verify();
    let status = 'manual';
    if (action === 'A') {
        log('正在尝试让酒馆正常退出…');
        status = await runtime.stop(original, false);
    }
    while (status !== 'closed') {
        if (status === 'busy') log('检测到活动连接，请等生成完成，关闭酒馆网页。输入 R 可重新尝试自动关闭。');
        const allowForce = action === 'A' && status === 'manual';
        if (allowForce) {
            log('普通退出没有完成。建议自行关闭酒馆启动窗口。');
            log('仅在确认空闲时可输入 F 直接停止此酒馆进程。未保存的统计可能丢失。');
        }
        const response = await select('自行关闭酒馆后输入 C 继续，直接回车取消。 ');
        if (response === 'R' && status === 'busy') {
            await verify();
            status = await runtime.stop(original, false);
            continue;
        } else if (response === 'F' && allowForce) {
            await verify();
            if (await runtime.stop(original, true) !== 'closed') throw new Error('仍有活动连接，未直接停止。请自行关闭酒馆。');
        } else if (response !== 'C') return cancelled();
        break;
    }

    // Restart only the verified instance, including after a successful rollback.
    if (!await offline()) throw new Error('未能确认酒馆已关闭。未写入文件，请核对端口和酒馆状态。');
    let failure;
    try { plan.apply(); } catch (error) { failure = error; }
    if (failure?.incomplete) throw failure;
    const result = failure ? '更新失败。' + failure.message : '插件文件已更新。';
    try {
        if (!plan.canRestart() || await runtime.listening(original.port)) throw new Error(abort);
        log('正在用原启动参数重启酒馆，端口 ' + original.port + '…');
        await runtime.start(folder, original);
    } catch {
        const message = result + '未能确认酒馆已重新启动。请先检查原端口，若未运行再双击 Start.bat。';
        throw Object.assign(new Error(message), { installed: !failure });
    }
    log('已确认酒馆恢复运行。');
    if (failure) throw failure;
    return 'restarted';
}
