export function stepDuration(ms:number,live=false) {
  if(!Number.isFinite(ms) || ms<0)return ''
  if(ms<1000 && !live)return '不到 1 秒'
  const seconds=Math.floor(ms/1000)
  const minutes=Math.floor(seconds/60)
  if(minutes>=60)return Math.floor(minutes/60)+' 小时 '+minutes%60+' 分'
  return (minutes?minutes+' 分 ':'')+seconds%60+' 秒'
}

// All live rows share one tick. The transcript can contain old, still-running
// jobs outside the scroll viewport. Keep those out of React's update queue.
const subscribers=new Map<Element,(now:number)=>void>()
const visible=new Set<Element>()
let timer:ReturnType<typeof setInterval>|undefined
let observer:IntersectionObserver|undefined

function tick() {
  if(document.hidden)return
  const now=Date.now()
  for(const element of visible)subscribers.get(element)?.(now)
}

function schedule() {
  if(document.hidden || !visible.size){
    clearInterval(timer)
    timer=undefined
  }else if(timer===undefined){
    tick()
    timer=setInterval(tick,1000)
  }
}

export function watchStepTime(element:Element,update:(now:number)=>void) {
  if(!subscribers.size){
    document.addEventListener('visibilitychange',schedule)
    if(typeof IntersectionObserver!=='undefined'){
      observer=new IntersectionObserver(entries=>{
        for(const entry of entries){
          if(!subscribers.has(entry.target))continue
          if(entry.isIntersecting){
            visible.add(entry.target)
            if(timer!==undefined && !document.hidden)subscribers.get(entry.target)?.(Date.now())
          }else visible.delete(entry.target)
        }
        schedule()
      })
    }
  }
  subscribers.set(element,update)
  if(observer)observer.observe(element)
  else {
    visible.add(element)
    if(timer!==undefined && !document.hidden)update(Date.now())
    schedule()
  }
  return ()=>{
    observer?.unobserve(element)
    visible.delete(element)
    subscribers.delete(element)
    schedule()
    if(!subscribers.size){
      observer?.disconnect()
      observer=undefined
      document.removeEventListener('visibilitychange',schedule)
    }
  }
}
