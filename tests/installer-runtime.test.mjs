import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import fs from 'node:fs';
import { classify, listening, proveFolder, restartArgs, start } from '../installer/runtime.mjs';

const folder = 'D:\\酒馆 安装';
const command = '"C:\\Program Files\\nodejs\\node.exe" server.js --browserLaunchEnabled=false';
const socket = {ip:'127.0.0.1',port:8000};
const row = {pid:4321,stamp:'1234567',command,listeners:[socket]};

test('仅重放选定目录的 server.js 及已核实的端口和启动选项', () => {
    assert.deepEqual(restartArgs(command,folder,8000), ['server.js','--browserLaunchEnabled=false']);
    assert.deepEqual(restartArgs('node ".\\server.js" --port 8500',folder,8500), ['server.js','--port','8500']);
    assert.deepEqual(restartArgs('node "' + folder + '\\server.js" --port=8000',folder,8000), ['server.js','--port=8000']);
    for (const args of ['-e "server.js"', '"D:\\Other\\server.js"', 'server.js --configPath different.yaml',
        'server.js --port=8001','server.js --port 8000 --port=8000','server.js --port','server.js 8000',
        'server.js --listen','server.js --browserLaunchEnabled=true & x','other-server.js']) {
        assert.equal(restartArgs('node ' + args,folder,8000),null);
    }
});

test('识别目标端口而非所有 Node 进程，拒绝共享端口和无法确认的启动方式', () => {
    const check = (rows, occupied = true) => classify({rows,occupied},folder,8000);
    const other = {...row,pid:7890,listeners:[{ip:'::1',port:8200}]};
    assert.equal(check([other],false).state,'off');
    assert.equal(check([other,row]).pid,row.pid);
    assert.equal(check([{...other,command:'node server.js --port=8200'}],false).port,8200);
    assert.equal(check([{...row,listeners:[socket,{ip:'::1',port:8000}]}]).host,'127.0.0.1');
    for (const rows of [[], [row,{...row,pid:1234}], [{...row,command:''}], [{...row,listeners:[]}],
        [{...row,listeners:[socket,{ip:'127.0.0.1',port:1234}]}],
        [{...row,listeners:[{ip:'0.0.0.0',port:8000}]}]]) {
        assert.equal(check(rows).state,'manual');
    }
    assert.equal(check([{...other,command:'',customPort:true}],false).state,'manual');
});

test('重启时保留可见的独立酒馆控制台，原端口和启动参数不变',async t=>{
    const parent=fs.realpathSync.native(tmpdir());
    const root=fs.mkdtempSync(join(parent,'agy-console-'));
    t.after(()=>{
        assert.equal(dirname(root),parent);
        assert.equal(fs.realpathSync.native(root),root);
        fs.rmSync(root,{recursive:true,force:true});
    });
    fs.mkdirSync(join(root,'public/scripts'),{recursive:true});
    fs.writeFileSync(join(root,'package.json'),'{"name":"sillytavern"}');
    fs.writeFileSync(join(root,'server.js'),'');
    let launch;
    const server={args:['server.js','--port=8100','--browserLaunchEnabled=false'],port:8100};
    await assert.rejects(start(root,server,(script,env)=>{
        launch={script,env};
        return {status:1,stdout:''};
    }),/启动酒馆失败/);
    assert.match(launch.script,/Start-Process -FilePath \$exe .*?-WindowStyle Normal -PassThru/);
    assert.doesNotMatch(launch.script,/Hidden|NoNewWindow|RedirectStandard/i);
    assert.equal(launch.env.AGY_SETUP_NODE,process.execPath);
    assert.equal(launch.env.AGY_SETUP_DIR,root);
    assert.equal(launch.env.AGY_SETUP_ARGS,server.args.join(' '));
});

test('临时目录核对只用本机，拒绝相同版本的其他副本、重定向与回显，始终清除临时文件',async t=>{
    const parent = fs.realpathSync.native(tmpdir());
    const root = fs.mkdtempSync(join(parent,'agy-runtime-'));
    t.after(()=>{
        assert.equal(dirname(root),parent);
        assert.equal(fs.realpathSync.native(root),root);
        fs.rmSync(root,{recursive:true,force:true});
    });
    for (const name of ['first','second']) {
        const dir = join(root,name);
        fs.mkdirSync(join(dir,'public/scripts'),{recursive:true});
        fs.writeFileSync(join(dir,'package.json'),'{"name":"sillytavern"}');
        fs.writeFileSync(join(dir,'server.js'),'');
    }
    const selected = join(root,'first');
    let mode = 'normal', requests = 0;
    const http = createServer((req,res)=>{
        requests++;
        if (mode==='redirect') {res.writeHead(302,{Location:'/other'});return res.end();}
        if (mode==='echo') return res.end(req.url);
        if (!/^\/agy-check-[a-f0-9]+\.txt$/.test(req.url)) return res.end();
        const path = join(selected,'public',req.url.slice(1));
        if (!fs.existsSync(path)) { res.writeHead(404); return res.end(); }
        res.end(fs.readFileSync(path));
    });
    http.listen(0,'127.0.0.1');
    await once(http,'listening');
    t.after(()=>http.close());
    const server = {host:'127.0.0.1',port:http.address().port};
    assert.equal(await listening(server.port),true);
    assert.equal(await proveFolder(selected,server),true);
    assert.equal(await proveFolder(join(root,'second'),server),false);
    for (mode of ['redirect','echo']) assert.equal(await proveFolder(selected,server),false);
    assert.equal(await proveFolder(selected,{...server,host:'example.invalid'}),false);
    assert.equal(requests,4);
    for (const dir of ['first','second']) assert.deepEqual(fs.readdirSync(join(root,dir,'public')),['scripts']);
});
