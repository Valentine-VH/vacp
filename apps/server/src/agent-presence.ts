import { WebSocket } from 'ws'
import type { Device } from './dsh-session-access.js'

export const devices = new Map<string,Device>()
export const deviceKey = (workspace:string, routeId:string) => workspace+'/'+routeId

export function closeConnections(account:string,workspace?:string,instance?:string) {
  for(const device of devices.values()) {
    if(device.id===account && (!workspace || device.workspace===workspace) &&
      (!instance || (device.instanceId??device.id)===instance)) device.ws.close(1008,'access closed')
  }
}

export function agentOnline(workspace:string,account:string,instance?:string) {
  const route=instance && instance!==account ? account+'~'+instance : account
  const device=devices.get(deviceKey(workspace,route))
  return !!device?.ready && device.ws.readyState===WebSocket.OPEN
}

export function agentChatEditable(workspace:string,account:string,instance?:string) {
  const route=instance && instance!==account ? account+'~'+instance : account
  const device=devices.get(deviceKey(workspace,route))
  return !!device?.ready && device.ws.readyState===WebSocket.OPEN &&
    device.chatSettings?.webAllowed===true && device.chatSettings.groups.length>0
}
