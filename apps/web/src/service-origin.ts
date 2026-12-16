// Embedded pages load on a temporary loopback port. Copied service addresses
// must still identify the deployment. API calls themselves stay same-origin.
export function serviceOrigin() {
  return document.querySelector<HTMLMetaElement>('meta[name="vacp-origin"]')?.content || window.location.origin
}
