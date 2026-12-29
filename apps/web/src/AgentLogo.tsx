import type {ChatAgent} from './chat-agents'

const logos = {
  'va-harness': new URL('./assets/vah-icon.svg',import.meta.url).href,
  dsh: new URL('./assets/dsh-icon.svg',import.meta.url).href,
}

// Legacy Chat agents omit the plugin field and belong to DSH.
export function AgentLogo({plugin='dsh',size=18}:{plugin?:ChatAgent['plugin'];size?:number}) {
  return <img className="agent-logo" src={logos[plugin]} width={size} height={size} alt="" draggable={false}/>
}
