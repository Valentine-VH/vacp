import { lazyPage } from '@vacp/mobile-workbench/lazy-page'
import { MobileWorkbench } from './MobileWorkbench'
import { webTransport } from '../webTransport'

const WebDirectory = lazyPage(async () => ({ default: (await import('../ConsoleNavigation')).WebDirectory }))
const CertificateLoginNotice = lazyPage(async () => ({ default: (await import('../SystemCertificates')).CertificateLoginNotice }))

export default function WebWorkbench({httpAccepted=false}: {httpAccepted?: boolean}) {
  return <MobileWorkbench httpAccepted={httpAccepted} transport={webTransport} WebDirectory={WebDirectory}
    CertificateLoginNotice={CertificateLoginNotice}/>
}
