export function deviceLabel(device: {serviceAlias?: string|null; hostName?: string|null}, fallback = '') {
  const host = device.hostName || fallback
  return device.serviceAlias && device.serviceAlias !== host
    ? [device.serviceAlias, host].filter(Boolean).join(' · ')
    : host
}
