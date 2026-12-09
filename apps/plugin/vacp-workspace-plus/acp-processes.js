import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const options = { timeout: 5000, maxBuffer: 512 * 1024, windowsHide: true }
const windowsQuery = `$self = Get-CimInstance Win32_Process -Filter 'ProcessId = ${process.pid}';
Get-CimInstance Win32_Process -Filter ('SessionId = ' + $self.SessionId) | Where-Object {
  $_.Name -match '^(node|dsh|electron|DeepSeek Harness)\\.exe$' -and $_.CommandLine -match '\\bacp(?:web)?\\b'
} | Select-Object Name,CommandLine | ConvertTo-Json -Compress`

export function countStandaloneAcp(rows) {
  let count = 0
  for (const { Name, CommandLine } of rows) {
    const name = Name?.split(/[\\/]/).at(-1)?.toLowerCase().replace(/\.exe$/, '')
    if (!['dsh', 'node', 'electron', 'deepseek harness'].includes(name) || !CommandLine) continue
    // Require the DSH CLI invocation before the profile argument. Other Node
    // tools can contain the same text in scripts, environment or arguments.
    const tokens = CommandLine.match(/"[^"]*"|'[^']*'|[^\s]+/g)?.map(token => token.replace(/^["']|["']$/g, '')) ?? []
    const cli = name === 'dsh' ? 0 : tokens.findIndex((token, index) => index > 0 &&
      /(?:[/\\])(?:dsh(?:-desktop-host|-cli)?[/\\].*(?:cli|bin)\.js|dsh\.m?js|apps[/\\]cli[/\\]lib[/\\]bin\.js)$/i.test(token))
    if (cli < 0) continue
    for (let index = cli + 1; index < tokens.length; index++) {
      const arg = tokens[index]
      if (arg === '--') break
      if ((/^(?:acp|acpweb)$/.test(arg) && (index === cli + 1 || tokens[index - 1] === '--profile')) ||
          /^--profile=acp(?:web)?$/.test(arg)) {
        count++
        break
      }
    }
  }
  return count
}

async function scan() {
  if (process.platform === 'win32') {
    const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsQuery], options)
    return countStandaloneAcp([].concat(JSON.parse(stdout.trim() || '[]')))
  }
  const { stdout } = await execute('/bin/ps', ['-ax', '-o', 'uid=', '-o', 'comm=', '-o', 'args='], options)
  const rows = stdout.split('\n').flatMap(line => {
    const [, uid, Name, CommandLine] = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? []
    return Number(uid) === process.getuid() ? [{ Name, CommandLine }] : []
  })
  return countStandaloneAcp(rows)
}

export function createAcpProcessProbe() {
  let expires = 0
  let pending
  return () => {
    if (Date.now() >= expires) {
      expires = Date.now() + 6000
      pending = scan().catch(() => null)
    }
    return pending
  }
}
