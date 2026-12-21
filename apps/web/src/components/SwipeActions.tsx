import { useEffect, useRef, useState, type ElementType, type PointerEvent, type ReactNode } from 'react'

type SwipeAction = {kind:string;label:string;icon:ElementType;onSelect:()=>void}

export function SwipeActions({actions,open,onToggle,children,onLongPress}:{
  actions:SwipeAction[];open:boolean;onToggle:(open:boolean)=>void;children:ReactNode;onLongPress?:()=>void
}) {
  const touch=useRef<{id:number;x:number;y:number;horizontal:boolean;offset:number}|undefined>(undefined)
  const actionTouch=useRef<{id:number;x:number;y:number}|undefined>(undefined)
  const fallback=useRef<ReturnType<typeof setTimeout>>(undefined)
  const cancelFallback=()=>{clearTimeout(fallback.current);fallback.current=undefined}
  useEffect(()=>cancelFallback,[open])
  const hideClick=useRef(false)
  const hold=useRef<ReturnType<typeof setTimeout>>(undefined)
  const cancelHold=()=>{clearTimeout(hold.current);hold.current=undefined}
  useEffect(()=>()=>clearTimeout(hold.current),[])
  function showMenu(){
    cancelHold()
    touch.current=undefined
    hideClick.current=true
    onLongPress?.()
  }
  const [offset,setOffset]=useState<number>()
  const width=actions.length*48
  function move(event:PointerEvent<HTMLDivElement>) {
    const state=touch.current
    if(!state || state.id!==event.pointerId)return
    const dx=event.clientX-state.x,dy=event.clientY-state.y
    if (Math.hypot(dx,dy)>8) cancelHold()
    if (!state.horizontal) {
      if(Math.abs(dy)>8 && Math.abs(dy)>=Math.abs(dx)){touch.current=undefined;return}
      if(Math.abs(dx)<9 || (!open && dx>0))return
      state.horizontal=true
      hideClick.current=true
      event.currentTarget.setPointerCapture(event.pointerId)
    }
    state.offset=Math.min(width,Math.max(0,(open?width:0)-dx))
    setOffset(state.offset)
  }
  function finish(event:PointerEvent<HTMLDivElement>,cancelled=false) {
    cancelHold()
    const state=touch.current
    if(state?.id!==event.pointerId)return
    touch.current=undefined
    setOffset(undefined)
    if (state.horizontal && !cancelled) onToggle(open ? state.offset>width-24 : state.offset>=28)
  }
  return <div className="mw-conversation-swipe" onPointerDown={event=>{
    cancelHold()
    cancelFallback()
    hideClick.current=false
    if(event.isPrimary && event.button===0 && !(event.target as HTMLElement).closest('.mw-conversation-controls')) {
      touch.current={id:event.pointerId,x:event.clientX,y:event.clientY,horizontal:false,offset:0}
      if(onLongPress && !open) hold.current=setTimeout(showMenu,500)
    }
  }} onPointerMove={move} onPointerUp={event=>finish(event)} onPointerCancel={event=>finish(event,true)}
    onPointerLeave={cancelHold}
    onContextMenu={event=>{if(onLongPress){event.preventDefault();if(!hideClick.current)showMenu()}}}
    onLostPointerCapture={event=>{if(event.target===event.currentTarget)finish(event,true)}}
    onClickCapture={event=>{
      if (hideClick.current && event.detail>0){hideClick.current=false;event.preventDefault();event.stopPropagation()}
      else if(open && !(event.target as HTMLElement).closest('.mw-conversation-controls')) {
        event.preventDefault();event.stopPropagation();onToggle(false)
      }
    }}
    onKeyDown={event=>{
      if(onLongPress && (event.key==='ContextMenu' || (event.shiftKey && event.key==='F10'))){
        event.preventDefault();event.stopPropagation();showMenu();return
      }
      if(['ArrowLeft','ArrowRight','Escape'].includes(event.key)) {
        event.preventDefault();event.stopPropagation();onToggle(event.key==='ArrowLeft')
      }
    }}>
    <div className="mw-conversation-controls" aria-hidden={!open} onClick={event=>event.stopPropagation()}>
      {actions.map(action=>{
        const Icon=action.icon
        const select=()=>{
          cancelFallback()
          if(!open)return
          onToggle(false)
          action.onSelect()
        }
        return <button key={action.kind} type="button" tabIndex={open?0:-1} data-kind={action.kind}
          aria-label={action.label} title={action.label}
          onPointerDown={event=>{
            if (open && event.isPrimary && event.pointerType==='touch')
              actionTouch.current={id:event.pointerId,x:event.clientX,y:event.clientY}
          }}
          onPointerCancel={()=>{actionTouch.current=undefined}}
          onPointerUp={event=>{
            const press=actionTouch.current
            actionTouch.current=undefined
            if (!open || press?.id!==event.pointerId ||
              Math.hypot(event.clientX-press.x,event.clientY-press.y)>10 ||
              !event.currentTarget.contains(document.elementFromPoint(event.clientX,event.clientY))) return
            // Keep the row in place through the native click. Some WebViews
            // omit it after a swipe, so only commit a fallback if it never arrives.
            fallback.current=setTimeout(select,180)
          }}
          onClick={event=>{event.stopPropagation();select()}}><Icon aria-hidden/></button>
      })}
    </div>
    <div className="mw-conversation-foreground" data-dragging={offset!==undefined}
      style={{transform:`translateX(-${offset??(open?width:0)}px)`}}>{children}</div>
  </div>
}

