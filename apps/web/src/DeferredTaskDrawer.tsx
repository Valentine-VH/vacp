import { lazy, Suspense, useState, type ComponentProps } from 'react'
import { Button, Modal, Spin } from 'antd'
import { useNativeBack } from '@vacp/mobile-ui'

type Props = ComponentProps<typeof import('./ProjectBoard').TaskDrawer>

// Keep the chat visible and its draft intact even if a previous release's
// task chunk is no longer available. The back gesture cancels a slow open.
function TaskLoading({close,failed=false}:{close:()=>void;failed?:boolean}) {
  useNativeBack('overlay',true,close)
  if(!failed)return <Spin fullscreen delay={180} description="正在打开任务…"/>
  return <Modal title="无法打开任务" open onCancel={close} footer={<Button onClick={close}>返回会话</Button>}>
    请检查网络连接后重新打开任务。若仍无法打开，请重新加载页面以获取最新版本。
  </Modal>
}

const loadDrawer=()=>lazy(async()=>{
  try {return {default:(await import('./ProjectBoard')).TaskDrawer}}
  catch {return {default:({close}:Props)=><TaskLoading close={close} failed/>}}
})

export function DeferredTaskDrawer(props:Props) {
  // A failed lazy component caches its fallback. Scope it to a single open
  // so returning to the conversation and tapping again retries the import.
  const [TaskDrawer]=useState(loadDrawer)
  return <Suspense fallback={<TaskLoading close={props.close}/>}>
    <TaskDrawer {...props}/>
  </Suspense>
}
