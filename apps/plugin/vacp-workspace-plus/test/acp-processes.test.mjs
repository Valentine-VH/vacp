import assert from 'node:assert/strict'
import test from 'node:test'
import { countStandaloneAcp } from '../acp-processes.js'

test('recognizes DSH ACP invocations and ignores unrelated processes', () => {
  const rows = [
    {Name:'C:\\Apps\\DeepSeek Harness.exe',CommandLine:'"C:\\Apps\\DeepSeek Harness.exe" --expose-internals "C:\\Apps\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" --profile acp'},
    {Name:'/usr/bin/node',CommandLine:'/usr/bin/node /work/source/apps/cli/lib/bin.js --profile=acpweb'},
    {Name:'/usr/bin/dsh',CommandLine:'/usr/bin/dsh acp'},
    {Name:'node.exe',CommandLine:'node C:\\Tools\\other.js --profile acp'},
    {Name:'node.exe',CommandLine:'node C:\\Apps\\vacp\\acp-launcher.js -- dsh --profile acp'},
    {Name:'dsh',CommandLine:'dsh --profile desktop -- --profile acp'},
    {Name:'DeepSeek Harness.exe',CommandLine:'"DeepSeek Harness.exe" --type=renderer'},
  ]
  assert.equal(countStandaloneAcp(rows),3)
})
