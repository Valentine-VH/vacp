export function isDshOwner(connection, request, peer) {
  // The WebServer handler's peer is optional. Only DSH can authenticate the
  // original request, and an explicit peer must never be replaced.
  if (peer === undefined) {
    try {
      const admission = connection?.admit(request)
      if (!admission || 'rejection' in admission) return false
      peer = admission.peer
    } catch {
      return false
    }
  }
  return peer?.principal?.kind === 'owner' && !peer.signal?.aborted
}
