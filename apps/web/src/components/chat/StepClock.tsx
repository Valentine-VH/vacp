import {useEffect,useRef,useState} from 'react'
import {stepDuration,watchStepTime} from './step-clock'

// Keep the second hand off the transcript render path. Completed rounds do
// not install timers or visibility listeners.
function LiveClock({start,title}:{start:number;title:string}) {
  const clock=useRef<HTMLTimeElement>(null)
  const [label,setLabel]=useState(()=>stepDuration(Math.max(0,Date.now()-start),true))
  useEffect(()=>{
    if(clock.current)return watchStepTime(clock.current,now=>setLabel(stepDuration(Math.max(0,now-start),true)))
  },[start])
  return <time ref={clock} title={title} className="mw-step-time">{label}</time>
}

export function StepClock({start,end,running,title='本轮用时'}:{start?:number;end?:number;running:boolean;title?:string}) {
  if(start==null || !Number.isFinite(start) || start<0)return null
  if(running)return <LiveClock key={start} start={start} title={title}/>
  const label=end==null?'':stepDuration(end-start)
  return label?<time title={title} className="mw-step-time">{label}</time>:null
}
