import { createRoot } from 'react-dom/client'
import 'antd/dist/reset.css'
import { MobileWorkbench } from '../mobile/MobileWorkbench'
import { demoTransport } from './transport'

if (import.meta.env.DEV) {
  createRoot(document.getElementById('app')!).render(<MobileWorkbench transport={demoTransport} accountActions={false}/>)
}
