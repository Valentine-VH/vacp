import { createContext } from 'react'

export type Api = <T>(path: string, method?: string, body?: object) => Promise<T>
export type User = { id: string; email: string; nickname?:string|null; platformRole: string }
export type Subscribe = (path: string, data: (text: string) => void, disconnected: () => void) => () => void
export type WorkbenchTransport = {
  readonly platform: 'web' | 'android'
  api: Api
  login: (email: string, password: string) => Promise<User>
  authorization?: {
    request: () => Promise<string>
    open: (challenge: string) => Promise<void>
    redeem: (code: string, challenge: string) => Promise<User>
  }
  logout: () => Promise<void>
  subscribe: Subscribe
  observeService?: (listener: (online: boolean) => void) => () => void
  download?: (path: string, name: string) => Promise<void>
}

export type ServerLink = {name:string;origin:string;security:string;state:string;verifiedAt?:number}
export const ServerLinkContext=createContext<ServerLink|undefined>(undefined)
