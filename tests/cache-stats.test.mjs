import assert from 'node:assert/strict';
import test from 'node:test';
import { cacheStats, sessionSettings } from '../public/scripts/extensions/third-party/agy-local/panel.js';

const row=(reuse,inputTokens,cachedReadTokens,extra={})=>({
    reuse,usage:{inputTokens,cachedReadTokens},metrics:{limit:188000},...extra,
});

test('增量复用按成功主轮次计算，CLI 缓存估算按 Token 加权，缺失与失败不伪造成零',()=>{
    const stats=cacheStats([
        row(true,20,60),row(false,20,0),row(true,undefined,120),
        row(true,100,500,{failed:true}),row(false,100,500,{blocked:true}),
        row(true,0,500,{metrics:{limit:188000,partialUsage:true}}),
        row(true,11,33,{metrics:{}}),
    ]);
    assert.deepEqual(stats,{turns:4,reused:3,reported:2,input:40,read:60,readPercent:60,reusePercent:75});
    assert.equal(cacheStats([]).reusePercent,null);
    assert.equal(cacheStats([row(false,1,0)]).readPercent,0);
    for (const item of [row(true,0,0),row(true,-1,2),row(true,'1',3),row(false,4,undefined)]) {
        assert.equal(cacheStats([item]).readPercent,null);
    }
});

test('升级保留显式会话偏好，未设置的账号使用 48 轮和 30 分钟',()=>{
    assert.deepEqual(sessionSettings({}),{maxRounds:48,idleMinutes:30,overflow:'stop',trimSpaces:false});
    assert.deepEqual(sessionSettings({extensionSettings:{agy_local:{maxRounds:24,idleMinutes:15,overflow:'compact'}}}),
        {maxRounds:24,idleMinutes:15,overflow:'compact',trimSpaces:false});
});
