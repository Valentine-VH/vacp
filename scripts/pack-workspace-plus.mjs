import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, readFile, rename, rm} from 'node:fs/promises'
import {join,relative} from 'node:path'
import {fileURLToPath} from 'node:url'

const source = fileURLToPath(new URL('../apps/plugin/vacp-workspace-plus/', import.meta.url))
const output = fileURLToPath(new URL('../apps/server/dist/builtin-plugins/', import.meta.url))
const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
await mkdir(output, {recursive:true})
const temp = await mkdtemp(join(output, '.pack-'))
try {
  const args = ['pack', '--offline', '--ignore-scripts', '--workspaces=false', '--json', '--pack-destination', '.']
  // The source path is relative to the staging directory and stays one argument on Windows.
  const relativeSource = relative(temp,source)
  const options = {cwd:temp, encoding:'utf8', windowsHide:true}
  const result = process.platform==='win32'
    ? execFileSync('cmd.exe', ['/d','/c','npm.cmd',...args,relativeSource], options)
    : execFileSync('npm', [...args,relativeSource], options)
  const [packed] = JSON.parse(result)
  if (packed.name!==manifest.name || packed.version!==manifest.version ||
      !manifest.files.every(file=>packed.files.some(entry=>entry.path===file))) throw new Error('VAWorkspace+ 安装包内容不完整')
  const filename = 'vacp-plugin-workspace-plus-'+packed.version+'.tgz'
  await rename(join(temp,packed.filename),join(output,filename))
  console.log(filename)
} finally {
  await rm(temp,{recursive:true,force:true})
}
