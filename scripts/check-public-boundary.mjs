import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
const files = git("ls-files", "-z").split("\0").filter(Boolean)
const blocked = new Set()
const privatePath = /(^|\/)(?:vector-agent-harness|vah-source|\.vah-dev|\.vh-dev|\.vacp-deploy|\.sshpass|\.gateway-key|\.mcp-key)(\/|$)|^apps\/vah(\/|$)/i
const privateFile = /(?:\.pairing\.json|\.(?:asar|bundle|pem|key|jks|keystore|p12|pfx|sqlite3?|tgz|apk)|\/vah-(?:desktop|standalone)(?:-.*\.zip|\.json))$/i
const environment = /(^|\/)\.env(?:\.|$)/i
function checkPath(file) {
  if (privatePath.test(file) || privateFile.test(file) || (environment.test(file) && !file.endsWith(".env.example"))) {
    blocked.add(file)
  }
}

for (const file of files) {
  checkPath(file)
  if (/(^|\/)package\.json$/.test(file)) {
    const pkg = JSON.parse(git("show", ":" + file))
    if (pkg.name === "vector-agent-harness" || Object.hasOwn(pkg, "vahBuild")) blocked.add(file)
  }
}

// Check every name, including files later deleted or renamed, on the checked-out branch.
if (process.argv.includes("--history")) {
  if (git("rev-parse", "--is-shallow-repository").trim() !== "false") {
    throw new Error("Fetch complete history before running --history")
  }
  const paths = git("log", "--root", "--full-history", "-m", "--format=", "--name-only", "-z", "HEAD")
  for (const file of new Set(paths.split("\0"))) checkPath(file)
}

if (blocked.size) {
  console.error("Private client files, local configuration or release artifacts found in VACP:")
  for (const file of blocked) console.error(JSON.stringify(file))
  process.exitCode = 1
} else {
  console.log("VACP public boundary check passed")
}
