import assert from 'node:assert/strict'
import {test} from 'node:test'
import {bubbleLayout, readAnchor, restoredTop, sameLayout, scrollPosition, settleAnchor} from '../src/components/chat/transcript-layout.ts'
import {groupDshRounds} from '../src/dsh-chat-rounds.ts'

const layout=(messages,feedback=false,retry=false)=>bubbleLayout(messages,feedback,retry)
const user={id:1,role:'user',text:'question',author:'User',timestamp:'2026-11-12T07:01:00Z'}
const live={id:2,role:'assistant',status:'streaming',text:'first'}
const done={...live,status:'success'}

test('token pushes leave bubble chrome stable while the active slot receives a new payload',()=>{
  const history=Array.from({length:200},(_,i)=>({...user,id:-(i+1)}))
  let previous=layout([...history,live])
  let rebuilds=0
  for(let frame=0;frame<100;frame++){
    const next=layout([...history.map(entry=>({...entry})),{...live,text:'token '+frame}])
    if(!sameLayout(previous,next))rebuilds++
    previous=next
  }
  assert.equal(rebuilds,0)
  assert.equal(sameLayout(previous,layout([...history,done])),false)
})

test('metadata, incoming and outgoing placement, status, insertion and reordering invalidate the list',()=>{
  const original=layout([user,done])
  for(const patch of [{id:'1'},{author:'Guest'},{role:'assistant'},{own:false},{avatar:'A'},
    {timestamp:'2026-11-12T07:03:00Z'},{text:''},{status:'error'},{status:'aborted'}]){
    assert.equal(sameLayout(original,layout([{...user,...patch},done])),false,JSON.stringify(patch))
  }
  assert.equal(sameLayout(original,layout([done,user])),false)
  assert.equal(sameLayout(original,layout([{...user,id:0},user,done])),false)
  assert.equal(sameLayout(original,layout([done])),false)
  assert.equal(sameLayout(original,layout([{...user,text:'edited'},done])),true)
})

test('loading placeholders do not hide an existing progress, reasoning, source, file or tool panel',()=>{
  const waiting={...live,text:'',status:'loading'}
  assert.equal(layout([waiting])[0].loading,true)
  for(const patch of [{text:'now'},{progress:{}},{reasoning:{}},{summary:{}},{sources:[{}]},{files:[{}]},{steps:[{}]}]){
    const [row]=layout([{...waiting,...patch}])
    assert.equal(row.loading,false)
    assert.equal(row.footer,false)
  }
  assert.equal(layout([{...waiting,progress:{}}])[0].announce,false)
  assert.equal(layout([{...waiting,status:'error',progress:{}}])[0].announce,true)
  assert.equal(layout([{...waiting,status:'aborted',progress:{}}])[0].announce,true)
})

test('footer presence follows settlement, text, retry and feedback controls',()=>{
  const blank={...done,text:''}
  assert.equal(layout([blank])[0].footer,false)
  assert.equal(layout([blank],true)[0].footer,true)
  assert.equal(layout([{...blank,status:'error'}],true)[0].footer,false)
  assert.equal(layout([{...blank,status:'error'}],false,true)[0].footer,true)
  assert.equal(layout([{...blank,actions:[{key:'copy'}]}])[0].footer,true)
  assert.equal(layout([live],true,true)[0].footer,false)
  assert.equal(layout([{...user,text:''}],true,true)[0].footer,false)
})

test('only near-bottom scroll positions follow the stream and short transcripts do not request history',()=>{
  const view={scrollTop:0,scrollHeight:240,clientHeight:240}
  assert.deepEqual(scrollPosition(view),{bottom:true,top:false})
  assert.deepEqual(scrollPosition({...view,scrollTop:22,scrollHeight:270}),{bottom:true,top:false})
  view.scrollHeight=1000
  assert.deepEqual(scrollPosition(view),{bottom:false,top:true})
  view.scrollTop=25
  assert.deepEqual(scrollPosition(view),{bottom:false,top:false})
  view.scrollTop=751
  assert.equal(scrollPosition(view).bottom,false)
  view.scrollTop=752
  assert.equal(scrollPosition(view).bottom,true)
})

test('prepending anchors the existing bubble independently of appended tokens and native scroll correction',()=>{
  let firstOffset=10
  let loaderHeight=40
  const first={getBoundingClientRect:()=>({top:loaderHeight+firstOffset-view.scrollTop})}
  const view={scrollTop:12,scrollHeight:500,clientHeight:150,lastElementChild:{firstElementChild:first},
    getBoundingClientRect:()=>({top:loaderHeight}),contains:node=>node===first}
  const anchor=readAnchor(view,1)
  view.scrollHeight+=70
  assert.equal(restoredTop(view,anchor),12)
  // The user scrolls while the request is in flight.
  anchor.top=view.scrollTop=80
  firstOffset+=300
  view.scrollHeight+=300
  assert.equal(restoredTop(view,anchor),380)
  view.scrollTop=380
  assert.equal(restoredTop(view,anchor),380)
  loaderHeight-=11
  view.scrollTop=restoredTop(view,anchor)
  assert.equal(view.scrollTop,369)
  assert.equal(first.getBoundingClientRect().top,40+10-80)
  view.contains=()=>false
  assert.equal(restoredTop(view,anchor),undefined)
})

test('prepending a missing DSH prompt preserves the next bubble when a half-turn is rekeyed',()=>{
  const page=[{seq:22,role:'assistant',turn:11,text:'Answer'},{seq:23,role:'user',text:'Next question'}]
  const before=groupDshRounds(page,[],false)[0].id
  const after=groupDshRounds([{seq:21,role:'user',text:'Question'},...page],[],false)[0].id
  assert.notEqual(before,after)
  let inserted=0
  const next={getBoundingClientRect:()=>({top:134+inserted-view.scrollTop})}
  const first={getBoundingClientRect:()=>({top:12-view.scrollTop}),nextElementSibling:next}
  const view={scrollTop:0,scrollHeight:600,lastElementChild:{firstElementChild:first},contains:node=>node===next}
  const anchor=readAnchor(view,before)
  assert.equal(settleAnchor(view,anchor,before,true),'pending')
  inserted=2523
  view.scrollHeight+=inserted+180 // The streaming answer also grew below the viewport.
  view.scrollTop=settleAnchor(view,anchor,1,false)
  assert.equal(next.getBoundingClientRect().top,134)
  view.contains=()=>false
  assert.equal(settleAnchor(view,anchor,1,false),undefined)
})

test('offline no-ops release the scroll lock, pending reads wait and synchronous cache hits restore',()=>{
  let offset=0
  const first={getBoundingClientRect:()=>({top:offset-view.scrollTop})}
  const view={scrollTop:7,lastElementChild:{firstElementChild:first},contains:node=>node===first}
  const anchor=readAnchor(view,22)
  assert.equal(settleAnchor(view,anchor,22,false),undefined)
  assert.equal(settleAnchor(view,anchor,22,true),'pending')
  assert.equal(settleAnchor(view,anchor,22,undefined),undefined)
  offset+=180
  assert.equal(settleAnchor(view,anchor,1,false),187)
  assert.equal(settleAnchor(view,anchor,1,true),187)
})
