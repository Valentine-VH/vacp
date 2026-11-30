export function isDshOwner(connection, request, peer) {
  if (peer !== undefined) return peer?.principal?.kind === 'owner'
  // DSH Desktop 0.2.2 authenticates requests through the connection service
  // but does not pass the admitted Peer to WebServer route handlers.
  const admission = connection.admit?.(request)
  return admission?.peer?.principal?.kind === 'owner'
}
