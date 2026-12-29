import test from 'node:test'
import assert from 'node:assert/strict'
import {projectSources,recentSources,analysisRequest,insightPath} from '../src/insight-selection.ts'

const target={scope:'w',device:'host~instance',group:'project'}
test('automatic suggestions use only the latest eight available project conversations',()=>{
  const rows=Array.from({length:12},(_,i)=>({...target,id:String(i),updatedAt:i,title:'Release'}))
  const list=projectSources(rows[0],[...rows,{...rows[0],group:'other'},{...rows[0],scope:'other'},
    {...rows[0],id:'private',writable:false},{...rows[0],id:'blank',blank:true},
    {...rows[0],id:'running',updatedAt:100,running:true}],false)
  assert.equal(list.length,13)
  assert.deepEqual(recentSources(list).map(r=>r.id),['11','10','9','8','7','6','5','4'])
  assert.equal(projectSources(rows[0],[{...rows[0],writable:false}],true).length,1)
})
test('a partial report sends sequence numbers only and the model is opt-in',()=>{
  const body=analysisRequest({...target,text:'private'},'skill',['s'],[1,4])
  assert.deepEqual(body,{...target,mode:'skill',sessions:[{id:'s',seqs:[1,4]}]})
  assert.equal(analysisRequest(target,'discover',['a','b'],undefined,'model').routeId,'model')
  assert.equal(insightPath(),'conversation-insights')
  assert.equal(insightPath('home'),'workspaces/home/conversation-insights')
  for(const ids of [[],['a'],['a','a'],Array.from({length:9},(_,i)=>String(i))])
    assert.throws(()=>analysisRequest(target,'discover',ids))
  assert.throws(()=>analysisRequest(target,'summary',['s'],[]))
})
