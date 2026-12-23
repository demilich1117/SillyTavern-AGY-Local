import { dirname, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { detectCli, powershell, prepareCli } from './cli.mjs';
import { isTavern, planInstall } from './files.mjs';
import { update } from './update.mjs';

const root = dirname(import.meta.dirname);

function chooseTavern() {
    if (isTavern(dirname(root))) return dirname(root);
    console.log('请在弹窗中选择酒馆里的 Start.bat 文件，用它定位要更新的酒馆文件夹。');
    const result = powershell(`
        $ErrorActionPreference = 'Stop'
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        Add-Type -AssemblyName System.Windows.Forms
        $pick = New-Object System.Windows.Forms.OpenFileDialog
        $pick.Title = '选择平时启动酒馆的 Start.bat'
        $pick.Filter = '酒馆启动文件 (Start.bat 或 server.js)|Start.bat;server.js'
        $pick.DereferenceLinks = $false
        if ($pick.ShowDialog() -eq 'OK') { [Console]::Write($pick.FileName) }
        $pick.Dispose()
    `);
    if (result.status !== 0) throw new Error('无法打开选择窗口。请将酒馆文件夹拖到「一键安装.cmd」上。');
    return result.stdout ? dirname(result.stdout.trim()) : null;
}

function questions() {
    let rl, lines;
    async function select(prompt) {
        if (!rl) {
            rl = createInterface({input: process.stdin, crlfDelay:Infinity});
            lines = rl[Symbol.asyncIterator]();
        }
        process.stdout.write('\n' + prompt);
        const answer = await lines.next();
        return answer.done ? null : answer.value.trim().toUpperCase();
    }
    return {
        select,
        ask:async () => ['', 'Y', 'YES'].includes(await select('确认以上操作请按回车，输入 N 再回车取消。 ')),
        close:() => rl?.close(),
    };
}

export async function setup({source = root, target, check = false, choose = chooseTavern, ask, select, runtime,
    detect = detectCli, prepare = prepareCli, log = console.log} = {}) {
    log('AGY Local  ·  Windows 一键安装与更新\n');
    if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('请先安装 Node.js 22 或更高版本。');
    const location = target || choose();
    if (!location) return log('已取消，未改动酒馆。');
    const folder = resolve(location);
    const plan = planInstall(source, folder);
    const exe = detect();
    log('酒馆目录    ' + folder);
    log('运行环境    Node.js ' + process.versions.node);
    log('插件版本    ' + plan.version + (plan.changed ? '  ·  将安装或更新 ' + plan.changed + ' 个文件' : '  ·  文件已是当前版本'));
    log('AGY CLI     ' + (exe || '将从 Google 下载到当前用户目录，校验后安装并配置用户 PATH'));
    if (plan.configChanged) {
        log('酒馆配置    将开启 enableServerPlugins。酒馆会加载 plugins 文件夹中所有服务端插件，请确认都可信。');
    } else log('酒馆配置    服务端插件已开启');
    log('登录检查    如果尚未登录，会由官方 AGY 打开浏览器。不会发送聊天或测试消息。');
    const prompts = questions();
    let result;
    try {
        result = await update({ folder, plan, check, runtime, log, ask:ask ?? prompts.ask, select:select ?? prompts.select,
            prepare:() => prepare(exe, {log}) });
    } finally { prompts.close(); }
    if (!result) return;
    if (result === 'installed') log('\n安装完成！双击酒馆的 Start.bat，打开本机酒馆，按 Ctrl+F5 刷新。');
    else if (result === 'restarted') log('\n安装完成！酒馆已重启，回到原页面按 Ctrl+F5 刷新。');
    else log('\n已是当前版本。如酒馆尚未启动，请双击 Start.bat。');
    log('进入「扩展 → AGY 本机对话 · ACP」，点击「一键创建并绑定」或「重新连接」。');
    log('打开角色聊天，手动发一句话即可。正式聊天会消耗 AGY 额度。');
}

if (process.argv[1] && !relative(process.argv[1], fileURLToPath(import.meta.url))) {
    try {
        const args = process.argv.slice(2);
        const check = args[0] === '--check';
        if (args.length && (!check || !args[1] || args.length !== 2)) {
            throw new Error('只读检查用法为 node installer/setup.mjs --check "酒馆文件夹"');
        }
        if (!check && process.platform !== 'win32') throw new Error('自动安装仅适用于 Windows。');
        await setup({check, target: check ? args[1] : process.env.AGY_SELECTED_FOLDER});
    } catch (error) {
        const detail = error.code ? '请检查网络、目录权限和剩余空间，再重试。错误代码 ' + error.code : error.message;
        console.error('\n' + (error.installed ? '' : '安装未完成。') + detail);
        process.exitCode = 1;
    }
}
