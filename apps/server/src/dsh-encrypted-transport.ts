import type { Server } from 'node:http'
import { connect } from 'node:net'
import { installEncryptedWebSocket } from './encrypted-websocket.js'

export const encryptedDshPath = '/api/v1/dsh-connector/secure'

export function installEncryptedDshTransport(server:Server,port:number) {
  const forwardPort=Number(process.env.VACP_DSH_TLS_FORWARD_PORT??port)
  if (!Number.isInteger(forwardPort) || forwardPort<1 || forwardPort>65535) {
    throw new Error('Invalid VACP_DSH_TLS_FORWARD_PORT')
  }

  return installEncryptedWebSocket(server,{path:encryptedDshPath,client:'dsh',maxClients:256},secure=>{
    const api=connect({host:'127.0.0.1',port:forwardPort})
    secure.on('error',()=>api.destroy())
    api.on('error',()=>secure.destroy())
    secure.once('close',()=>api.destroy())
    // A clean upstream FIN already ends TLS via pipe(). Destroying the carrier
    // here would interrupt close_notify and the WebSocket close handshake.
    api.once('close',()=>{
      if (!api.readableEnded) secure.destroy()
    })
    secure.pipe(api).pipe(secure)
  })

}
