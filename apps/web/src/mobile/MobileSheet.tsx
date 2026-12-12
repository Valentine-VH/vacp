import type { ReactNode } from 'react'
import { Drawer } from 'antd'

type Props = {title:string;open:boolean;onClose:()=>void;children:ReactNode}

export function MobileSheet({title,open,onClose,children}:Props) {
  return <Drawer className="mw-sheet" placement="bottom" size="auto" destroyOnHidden
    title={title} open={open} onClose={onClose} styles={{
      section:{borderRadius:'20px 20px 0 0',maxHeight:'min(86dvh, calc(100dvh - env(safe-area-inset-top) - 16px))'},
      close:{height:44,width:44},header:{padding:'6px 14px'},
      body:{padding:18,paddingBottom:'max(20px, env(safe-area-inset-bottom))'},
    }}>
    {children}
  </Drawer>
}
