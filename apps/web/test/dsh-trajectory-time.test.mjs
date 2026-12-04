import assert from 'node:assert/strict'
import test from 'node:test'
import {layoutTraceTime} from '../src/dsh-trajectory-time.ts'

test('overlapping rounds and untimed-turn context events share the same time coordinates',()=>{
  const {intervals,labels}=layoutTraceTime([
    {seq:1,turn:1,time:1000},
    {seq:2,turn:2,time:1500},
    {seq:3,time:1500},
    {seq:4,turn:1,time:2000,duration:1000},
    {seq:5,turn:2,time:2400,duration:900},
  ])
  assert.deepEqual(intervals.get(1),{start:5,end:5})
  assert.equal(intervals.get(4).start,labels[0].offset)
  assert.equal(intervals.get(2).end,intervals.get(3).end)
  assert.equal(intervals.get(5).start,labels[1].offset)
  const width=seq=>intervals.get(seq).end-intervals.get(seq).start
  assert.ok(Math.abs(width(5)/width(4)-0.9)<1e-9)
})

test('idle gaps are compressed without shifting short markers or changing duration ratios',()=>{
  const {intervals,labels}=layoutTraceTime([
    {seq:1,turn:1,time:1100,duration:100},
    {seq:2,turn:2,time:61000},
    {seq:3,turn:2,time:61200,duration:200},
  ])
  assert.ok(Math.abs(labels[1].offset-intervals.get(1).end-14)<1e-9)
  assert.equal(intervals.get(2).end,intervals.get(3).start)
  assert.ok(Math.abs((intervals.get(3).end-intervals.get(3).start)-2*(intervals.get(1).end-intervals.get(1).start))<1e-9)
})
