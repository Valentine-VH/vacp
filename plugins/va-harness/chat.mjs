import { createHash } from "node:crypto"
import { hostname } from "node:os"
import { account, client, service } from "./client.mjs"

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const limit = 512 * 1024

// Keep the account token inside the plugin. The host receives opaque identity
// and binding hashes, plus an authenticated, owner-only chat connection.
export function chat(context) {
  const grant = account(context)
  const { server, fingerprint } = service(context, grant.server, grant.fingerprint)
  let opening
  const api = () => opening ??= client(context, grant).catch(error => { opening = undefined; throw error })
  const key = hash([server, fingerprint, grant.user.id])
  const binding = (ref, space) => hash([ref, JSON.stringify([server, grant.user.id, space])])
  return {
    key, session: hash(grant.accountToken), email: grant.user.email, server, expiresAt: grant.expiresAt,
    async directory() {
      const spaces = await (await api()).spaces(grant)
      return spaces.map(space => ({
        id: space.id, name: space.name,
        models: space.models.map(model => {
          const ref = "vacp://" + space.id + "/" + encodeURIComponent(model)
          return { ref, model, endpointId: binding(ref, space.id),
            preferred: ref === "vacp://" + context.defaultModel, isDefault: model === space.defaultModel }
        }),
      }))
    },
    owns(ref, endpointId, space) {
      return ref.startsWith("vacp://" + space + "/") && binding(ref, space) === endpointId
    },
    async connect({ scope, instanceId, signal, ready, receive, approvals }) {
      const { base, chatPath } = await api()
      signal.throwIfAborted()
      const url = new URL(chatPath, base)
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
      return new Promise(resolve => {
        const socket = new WebSocket(url)
        let timer, done = false, accepted = false
        function end(code = 1006) {
          if (done) return
          done = true
          clearTimeout(timer)
          signal.removeEventListener("abort", abort)
          try { socket.close() } catch {}
          resolve(code)
        }
        const abort = () => end(1000)
        const arm = ms => { clearTimeout(timer); timer = setTimeout(end, ms) }
        function send(packet) {
          if (done || socket.readyState !== WebSocket.OPEN || signal.aborted) return false
          const data = JSON.stringify(packet)
          if (Buffer.byteLength(data) > limit || socket.bufferedAmount > 4 * limit) { end(); return false }
          try { socket.send(data); return true } catch { end(); return false }
        }
        arm(15000)
        signal.addEventListener("abort", abort, { once: true })
        socket.addEventListener("error", () => end())
        socket.addEventListener("close", event => end(event.code))
        socket.addEventListener("open", () => {
          if (Date.parse(grant.expiresAt) <= Date.now()) return end(1008)
          send({ type: "hello", plugin: "va-harness", v: 1, token: grant.accountToken, workspace: scope,
            instance: { instanceId, hostName: hostname().slice(0, 160) || "VAH", version: context.version + " B" + context.build },
            history: true, historyRounds: true, stopChat: true,
            ...(scope === "default" && approvals === true && { approvals: true }) })
        })
        socket.addEventListener("message", event => {
          if (done || signal.aborted) return
          if (typeof event.data !== "string" || Buffer.byteLength(event.data) > limit) return end()
          try {
            const packet = JSON.parse(event.data)
            arm(75000)
            if (!accepted) {
              if (packet.type !== "welcome" || packet.v !== 1) return end()
              accepted = true
              ready(send, scope === "default" && approvals === true && packet.approvals === true)
            } else if (packet.type !== "heartbeat") receive(packet)
          } catch { end() }
        })
      })
    },
  }
}
