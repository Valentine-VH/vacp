// Compatibility for integrations importing the original Chat controller.
export * from './agent-conversations.js'
export {AgentConversationsController as DshConversationsController,
  installAgentConnector as installDshConnector} from './agent-conversations.js'
