import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const dist = process.argv[2] ?? resolve(import.meta.dirname, '../apps/web/dist')
const index = readFileSync(join(dist, 'index.html'))
assert(index.equals(readFileSync(join(dist, 'm/index.html'))), 'm/index.html must match index.html')

// Identical HTML can still load /m/assets/... instead of the shared /assets/...
const root = new URL('https://vacp.test/')
const mobile = new URL('/m/', root)
const html = index.toString('utf8')
let hasModule = false
let hasStyles = false
for (const [tag, ref] of html.matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)=["']([^"']+)["'][^>]*>/gi)) {
  if (ref.startsWith('data:')) continue
  const url = new URL(ref, mobile)
  assert.equal(url.href, new URL(ref, root).href, `Different asset URL under /m/: ${ref}`)
  assert.equal(url.origin, root.origin, `Expected a local asset: ${ref}`)
  const file = statSync(join(dist, url.pathname), { throwIfNoEntry: false })
  assert(file?.isFile() && file.size > 0, `Missing or empty asset: ${url.pathname}`)
  if (/^<script\b/i.test(tag) && /\stype=["']module["']/i.test(tag) && url.pathname.endsWith('.js')) hasModule = true
  if (/\srel=["']stylesheet["']/i.test(tag) && url.pathname.endsWith('.css')) hasStyles = true
}
assert(hasModule && hasStyles, 'Expected a built module script and stylesheet in index.html')
