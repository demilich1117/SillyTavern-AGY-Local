// Opt-in verification using a synthetic one-time input. No ST data or CLI logs.
import { randomBytes, randomUUID } from 'node:crypto';
import { AcpDriver } from '../plugins/agy-local/driver.mjs';
import { Conversation } from '../plugins/agy-local/conversation.mjs';

if (process.argv[2] !== '--live' || !process.argv[3]) {
    console.log('Live test consumes AGY quota. Explicitly run node scripts/check-native.mjs --live MODEL_ID');
    process.exit(0);
}
const {prepare} = await import('../../../SillyTavern-Keep-on-Keeping-on/envelope.js');
const {unwrapResponse} = await import('../../../SillyTavern-Keep-on-Keeping-on/response.js');
const model = process.argv[3];
const word = 'KOK-' + randomBytes(5).toString('hex');
const prepared = prepare({
    type:'normal', scope:randomUUID(), turn:randomUUID(), model, kokMode:'native',
    chat_completion_source:'custom', messages:[
        { role:'system', content:'你是工具协议测试助手。只提交用户要求的短字符串。' },
        { role:'user', content:'请原样交付这个短字符串，不加标点或空格。' + word },
    ],
}, { input:true, output:true, immersion:true, strictOutput:true });
const driver = new AcpDriver({promptTimeoutMs:75000});
const chat = new Conversation(driver);
let delivery;
try {
    await chat.run(prepared.request, AbortSignal.timeout(120000), frame => {
        if (frame.event === 'start') console.log('Native tools registered:', frame.native);
        if (frame.event === 'done') delivery = frame;
    });
    const {read, submitted, answer} = delivery;
    console.log('Read:',read,'Submitted:',submitted);
    const response = Response.json({choices:[{index:0,finish_reason:'tool_calls',message:{role:'assistant',...answer}}]});
    const checked = await unwrapResponse(response,prepared);
    const match = (await checked.response.json()).choices[0].message.content === word;
    console.log('KOK exact match:',match);
    if (!read || !submitted || !match) process.exitCode = 1;
} catch (e) {
    console.error('Test failed:',e.code ?? e.name);
    process.exitCode = 1;
} finally {
    await chat.reset();
    await driver.dispose();
}
