import { createRoot } from 'react-dom/client'
import { AppearanceSettings, useAppearance } from '@vacp/mobile-ui'
import { Phone } from './Phone'
import { useWorkbench } from './useWorkbench'
import './styles.css'
import '@vacp/mobile-ui/style.css'

function App() {
  const bench = useWorkbench()
  const { mode } = useAppearance()
  return <main className="studio" data-mode={mode}>
    <header className="studio-header"><div className="studio-heading"><span className="studio-mark" aria-hidden="true" /><div>
      <h1>VACP <span>/</span> 移动端演示</h1><p>本地示例 · 刷新还原消息，保留外观偏好</p>
    </div></div><AppearanceSettings /></header>
    <section className="board" aria-label="手机工作台"><Phone style={mode} bench={bench} /></section>
  </main>
}
createRoot(document.getElementById('app')!).render(<App />)
