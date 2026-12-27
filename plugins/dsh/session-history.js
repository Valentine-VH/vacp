// DSH exposes session.events and, on older builds, its deprecated page alias.
// Resolve on demand: the host may finish registering services after the handshake.
export function sessionPageReader(controller) {
  if (typeof controller?.events==='function') return controller.events.bind(controller)
  if (typeof controller?.page==='function') return controller.page.bind(controller)
}
