import { lazyPage } from '@vacp/mobile-workbench/lazy-page'
import { MobileWorkbench } from './MobileWorkbench'
import { webTransport } from '../webTransport'

const WebDirectory = lazyPage(async () => ({ default: (await import('../ConsoleNavigation')).WebDirectory }))
const CertificateLoginNotice = lazyPage(async () => ({ default: (await import('../SystemCertificates')).CertificateLoginNotice }))

export default function WebWorkbench() {
  return <MobileWorkbench transport={webTransport} WebDirectory={WebDirectory}
    CertificateLoginNotice={CertificateLoginNotice}/>
}
