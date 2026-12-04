// Only these text-only Mermaid statements can be rendered inside a message.
// Other diagrams (including images, links, style directives and front matter)
// stay in the code viewer and never reach Mermaid's DOM renderer.
const identifier = String.raw`[\p{L}\p{N}_]+`
const label = String.raw`[\p{L}\p{M}\p{N} _+.,，。！？：、（）-]+`
const nodeLabel = `(?:"${label}"|${label})`
const node = String.raw`${identifier}(?:\[${nodeLabel}\]|\(${nodeLabel}\)|\{${nodeLabel}\})?`
const flowLine = new RegExp(String.raw`^${node}(?:\s*(?:-->|---|==>|-\.->)\s*(?:\|${label}\|\s*)?${node})*$`, 'u')
const participant = new RegExp(String.raw`^(?:participant|actor)\s+${identifier}(?:\s+as\s+${label})?$`, 'u')
const event = new RegExp(String.raw`^${identifier}\s*--?>>?[+-]?\s*${identifier}\s*:\s*${label}$`, 'u')
const note = new RegExp(String.raw`^Note\s+(?:left of|right of|over)\s+${identifier}(?:\s*,\s*${identifier})?\s*:\s*${label}$`, 'iu')

export function isTextDiagram(source: string) {
  if (source.length > 12_000) return false
  const [type, ...statements] = source.split(/[;\n]/).map(line => line.trim()).filter(Boolean)
  if (!type || !statements.length || statements.length > 100) return false
  if (/^(?:graph|flowchart)\s+(?:TD|TB|BT|LR|RL)$/.test(type)) {
    return statements.every(line => flowLine.test(line))
  }
  return type === 'sequenceDiagram' && statements.every(line =>
    participant.test(line) || event.test(line) || note.test(line) || line === 'autonumber')
}
