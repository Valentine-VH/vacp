import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:tls'
import { createWebSocketStream, WebSocket } from 'ws'
import { installEncryptedWebSocket } from '../dist/encrypted-websocket.js'

test('mobile TLS delivers large session catalogues within Android WebSocket limits', {timeout:20000}, async t=>{
  const dir=mkdtempSync(join(tmpdir(),'vacp-mobile-size-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  process.env.VACP_DEPLOY_DIR=dir
  process.env.VACP_MOBILE_TLS_CERT=join(dir,'cert.pem')
  process.env.VACP_MOBILE_TLS_KEY=join(dir,'key.pem')
  execFileSync(process.env.VACP_OPENSSL_BIN || 'openssl',[
    'req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1',
    '-subj','/CN=localhost','-keyout','key.pem','-out','cert.pem'
  ],{cwd:dir,stdio:'pipe'})
  const outer=createServer()
  const inner=createServer((req,res)=>{
    const bytes=catalogue(Number(req.url.slice(1)))
    res.writeHead(200,{'Content-Length':bytes.length,Connection:'close'}).end(bytes)
  })
  function catalogue(count) {
    return Buffer.from(JSON.stringify(Array.from({length:count},(_,id)=>({id,title:'会话🌊'.repeat(42)}))))
  }
  const stop=installEncryptedWebSocket(outer,{client:'mobile',path:'/secure',maxClients:4},
    socket=>inner.emit('connection',socket))
  t.after(()=>{stop();outer.close()})
  outer.listen(0,'127.0.0.1')
  await once(outer,'listening')
  for (const count of [107,337,392,4600]) {
    const ws=new WebSocket('ws://127.0.0.1:'+outer.address().port+'/secure',{maxPayload:128*1024})
    await once(ws,'open')
    let largest=0
    ws.on('message',chunk=>{largest=Math.max(largest,chunk.length)})
    const socket=connect({socket:createWebSocketStream(ws),servername:'localhost',
      ca:readFileSync(process.env.VACP_MOBILE_TLS_CERT),minVersion:'TLSv1.3'})
    try {
      await once(socket,'secureConnect')
      socket.write('GET /'+count+' HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
      const chunks=[]
      for await (const part of socket) chunks.push(part)
      const response=Buffer.concat(chunks)
      const body=response.subarray(response.indexOf('\r\n\r\n')+4)
      t.diagnostic(count+' sessions, '+body.length+' bytes, largest message '+largest)
      assert.ok(body.equals(catalogue(count)), 'truncated or reordered catalogue')
      assert.ok(largest<=128*1024)
    } finally {socket.destroy();ws.terminate()}
  }
})
