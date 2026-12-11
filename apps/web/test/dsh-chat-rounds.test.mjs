import assert from 'node:assert/strict'
import test from 'node:test'
import {
  dshProgress, groupDshRounds, formatTokens, formatUsage, sumUsage, slashMenuMatches, slashCommandTarget,
} from '../src/dsh-chat-rounds.ts'

test('the visible reply includes the four options even when their message also calls a tool', () => {
  const messages=[
    {seq:2,role:'user',text:'Find the result'},
    {seq:4,role:'assistant',turn:1,text:'四个方案\n\nA. 方案一\nB. 方案二\nC. 方案三\nD. 方案四',tools:true},
    {seq:5,role:'assistant',turn:1,text:'The final result'},
    {seq:6,role:'assistant',turn:1,text:''},
  ]
  const [round]=groupDshRounds(messages,[{seq:1,type:'turn/start',turn:1},{seq:7,type:'turn/end',turn:1}],false)
  assert.equal(round.answer.text,'The final result')
  assert.equal(round.text,messages[1].text+'\n\nThe final result')
  assert.equal(round.position,6)
})

test('a mid-turn steering message splits the turn into a new bubble group', () => {
  const messages=[
    {seq:2,role:'user',text:'Find the result'},
    {seq:4,role:'assistant',turn:1,text:'Checking the file',tools:true},
    {seq:7,role:'user',text:'Use the revised file'},
    {seq:9,role:'assistant',turn:1,text:'The final result'},
    {seq:10,role:'assistant',turn:1,text:''},
  ]
  const [first,steered]=groupDshRounds(messages,[{seq:1,type:'turn/start',turn:1},{seq:11,type:'turn/end',turn:1}],true)
  assert.equal(first.answer,undefined)
  assert.equal(first.text,'Checking the file')
  assert.equal(first.after,2)
  assert.equal(first.active,false)
  assert.equal(first.position,4)
  assert.equal(steered.after,7)
  assert.equal(steered.answer.text,'The final result')
  assert.equal(steered.active,true)
  assert.equal(steered.position,Infinity)
})

test('a steering message with no replies yet still opens an active round for the new input', () => {
  const messages=[
    {seq:2,role:'user',text:'Start'},
    {seq:3,role:'assistant',turn:1,text:'Working on it'},
    {seq:6,role:'user',text:'Steer now'},
  ]
  const [first,steered]=groupDshRounds(messages,[{seq:1,type:'turn/start',turn:1}],true)
  assert.equal(first.answer.text,'Working on it')
  assert.equal(first.active,false)
  assert.equal(steered.after,6)
  assert.equal(steered.active,true)
  assert.equal(steered.replies.length,0)
})

test('a new active round keeps the previous answer and does not promote tool narration', () => {
  const messages=[
    {seq:2,role:'assistant',turn:1,text:'Previous answer'},
    {seq:5,role:'user',text:'Next question'},
    {seq:6,role:'assistant',turn:2,text:'Looking up details',tools:true},
  ]
  const rounds=groupDshRounds(messages,[{seq:4,type:'turn/start',turn:2}],true)
  assert.equal(rounds[0].answer.text,'Previous answer')
  assert.equal(rounds[1].answer,undefined)
  assert.equal(rounds[1].active,true)
})

test('progress stays in publication order, pairing a tool result with its original call',()=>{
  const [round]=groupDshRounds([
    {seq:1,role:'user',text:'Review the file'},
    {seq:2,role:'assistant',text:'I will check the imports',tools:true},
    {seq:5,role:'assistant',text:'I found a duplicate import',tools:true},
    {seq:10,role:'assistant',text:'The final report'},
  ],[],true)
  const steps=dshProgress(round.replies,[
    {seq:2,type:'assistant/message'},
    {seq:3,type:'tool/call',name:'read',callId:'one'},
    {seq:6,type:'tool/call',name:'check',callId:'two'},
    {seq:7,type:'tool/result',result:'error',callId:'one',duration:50},
  ],true)
  assert.equal(round.answer.text,'The final report')
  assert.equal(round.text,'I will check the imports\n\nI found a duplicate import\n\nThe final report')
  assert.deepEqual(steps.map(({kind,seq})=>[kind,seq]),[['tool',3],['tool',6]])
  assert.equal(steps[0].name,'read')
  assert.equal(steps[0].status,'error')
  assert.equal(steps[1].status,'loading')
})

test('the truncated turn retains its last partial reply, including a reply carrying tool calls',()=>{
  const [first,next]=groupDshRounds([
    {seq:1,role:'user',text:'Start'},
    {seq:2,role:'assistant',turn:1,text:'Checking',tools:true},
    {seq:4,role:'assistant',turn:1,text:'The partial result',tools:true},
    {seq:5,role:'assistant',turn:1,text:'',outputLimited:true},
    {seq:6,role:'user',text:'继续'},
    {seq:7,role:'assistant',turn:2,text:'Continued'},
  ],[],false)
  assert.equal(first.answer.text,'The partial result')
  assert.equal(first.outputLimited,true)
  assert.equal(first.position,5)
  assert.equal(first.text,'Checking\n\nThe partial result')
  assert.equal(next.outputLimited,false)
  assert.equal(next.answer.text,'Continued')
})

test('usage numbers abbreviate below 10000 and compact to 万/亿 above', () => {
  assert.equal(formatTokens(0),'0')
  assert.equal(formatTokens(9999),'9999')
  assert.equal(formatTokens(10000),'1万')
  assert.equal(formatTokens(12345),'1.2万')
  assert.equal(formatTokens(99999),'10万')
  assert.equal(formatTokens(123456789),'1.2亿')
})

test('sumUsage totals across replies and stays undefined when absent', () => {
  assert.equal(sumUsage([undefined,undefined]),undefined)
  assert.deepEqual(sumUsage([{inputTokens:100,outputTokens:40},{inputTokens:25,outputTokens:5,reasoningTokens:30}]),
    {inputTokens:125,outputTokens:45,reasoningTokens:30,cacheReadTokens:0,cacheWriteTokens:0})
})

test('formatUsage shows required input/output and optional extras, compact keeps input/output only', () => {
  assert.equal(formatUsage(undefined),'')
  assert.equal(formatUsage({outputTokens:10}),'')
  assert.equal(formatUsage({inputTokens:1200,outputTokens:340}),'输入 1200 · 输出 340')
  assert.equal(formatUsage({inputTokens:1200,outputTokens:340},true),'1200/340')
  assert.equal(formatUsage({inputTokens:25000,outputTokens:340,reasoningTokens:512,cacheReadTokens:8,cacheWriteTokens:0}),
    '输入 2.5万 · 输出 340 · 思考 512 · 缓存读 8 · 缓存写 0')
  assert.equal(formatUsage({inputTokens:25000,outputTokens:340,reasoningTokens:512},true),'2.5万/340')
})

test('slash menu matches by first-token prefix only while it is being typed', () => {
  const commands=[{name:'deploy',description:'部署'},{name:'describe',description:'描述'},{name:'summarize',description:'总结'}]
  assert.equal(slashMenuMatches('hello',commands).length,0)
  assert.equal(slashMenuMatches('/hello',[]).length,0)
  assert.equal(slashMenuMatches('/',commands).length,3)
  assert.deepEqual(slashMenuMatches('/de',commands).map(item=>item.name),['deploy','describe'])
  assert.deepEqual(slashMenuMatches('/deploy',commands).map(item=>item.name),['deploy'])
  // 首 token 输入结束（出现空白）后不再弹菜单
  assert.equal(slashMenuMatches('/deploy ',commands).length,0)
  assert.equal(slashMenuMatches('/deploy now',commands).length,0)
})

test('slash command send routing matches the first token against known names', () => {
  const commands=[{name:'deploy',description:'部署'},{name:'summarize',description:'总结'}]
  assert.equal(slashCommandTarget('hello',commands),undefined)
  assert.equal(slashCommandTarget('/unknown args',commands),undefined)
  assert.equal(slashCommandTarget('/',commands),undefined)
  assert.equal(slashCommandTarget('  /deploy now  ',commands),'/deploy now')
  assert.equal(slashCommandTarget('/summarize',commands),'/summarize')
})

test('tool progress items carry detail from trace rows, falling back to message toolCalls by name', () => {
  const steps=dshProgress([
    {seq:2,role:'assistant',text:'Checking',tools:true,toolCalls:[{name:'read',detail:'src/app.ts'},{name:'glob',detail:'*.md'}]},
  ],[
    {seq:3,type:'tool/call',name:'read',callId:'one',detail:'README.md'},
    {seq:5,type:'tool/call',name:'glob',callId:'two'},
  ],true)
  assert.equal(steps.find(step=>step.kind==='tool' && step.name==='read').detail,'README.md')
  assert.equal(steps.find(step=>step.kind==='tool' && step.name==='glob').detail,'*.md')
})

test('command run/done events fold into command items with resolved status', () => {
  const steps=dshProgress([
    {seq:2,role:'assistant',text:'',tools:true},
  ],[
    {seq:3,type:'command/run',name:'deploy',detail:'--prod'},
    {seq:5,type:'command/run',name:'test'},
    {seq:7,type:'command/done',result:'completed',name:'test'},
    {seq:9,type:'command/done',result:'error',name:'deploy'},
  ],false)
  const commands=steps.filter(step=>step.kind==='command')
  assert.equal(commands.length,2)
  assert.deepEqual(commands.map(step=>[step.name,step.detail,step.status]),
    [['deploy','--prod','error'],['test',undefined,'success']])
})

test('an in-flight command run stays loading while the turn is active', () => {
  const steps=dshProgress([],[
    {seq:3,type:'command/run',name:'deploy',detail:'--prod'},
    {seq:4,type:'command/done',result:'completed',name:'deploy'},
    {seq:6,type:'command/run',name:'test'},
  ],true)
  const commands=steps.filter(step=>step.kind==='command')
  assert.equal(commands[0].status,'success')
  assert.equal(commands[1].status,'loading')
})

test('an orphan command done without a run still renders as a finished command', () => {
  const steps=dshProgress([],[{seq:3,type:'command/done',result:'error'}],false)
  assert.deepEqual(steps.map(step=>[step.kind,step.name,step.status]),[['command','命令','error']])
})
