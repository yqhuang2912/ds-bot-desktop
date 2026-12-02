// Writes what a release offers for download: the "Download / 下载" table at the top of its notes,
// SHA256SUMS.txt, and a copy of each package without the version in its name, which a fixed
// releases/latest/download/ link can name.
//
// Usage:
//   node scripts/release-notes.mjs <version> <folder with the packages> <folder for the files to attach> [<current notes>]
//     [--pending <file>]
//     [--write-manifest <manifest.json>]
//     [--merge-manifest <manifest.json>]
//
// It prints the notes with the table on top. MIRROR_BASE, when set, is a URL that holds the
// packages under the same names; GITHUB_REPOSITORY names the repository (default Fei-Craft/DS-Bot).
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO = 'Fei-Craft/DS-Bot'
// Windows appears first, where most downloads are.
export const PACKAGES = [
  { file: 'win-x64.exe', system: '**Windows 10/11 (64-bit / 64 位)**', note: 'Double-click to install / 双击安装' },
  { file: 'mac-arm64.zip', system: 'macOS, Apple chip / Apple 芯片' },
  { file: 'mac-x64.zip', system: 'macOS, Intel' },
  { file: 'linux-x86_64.AppImage', system: 'Linux, AppImage' },
  { file: 'linux-amd64.deb', system: 'Linux, deb (Debian, Ubuntu)' },
]
export const SUMS = 'SHA256SUMS.txt'
// The table sits between these, so a second run replaces it instead of adding another.
const START = '<!-- downloads -->'
const END = '<!-- /downloads -->'

export const packageName = (version, entry) => `DS-Bot-${version}-${entry.file}`
export const copyName = entry => `DS-Bot-${entry.file}`

/** @returns {string[]} the required packages of `version` that are not among `names` */
export function missingPackages(version, names, { optionalFiles = [] } = {}) {
  const have = new Set(names)
  const optional = new Set(optionalFiles)
  return PACKAGES
    .filter(entry => !optional.has(entry.file))
    .map(entry => packageName(version, entry))
    .filter(name => !have.has(name))
}

export function formatSize(bytes) {
  return `${String(Math.max(1, Math.round(bytes / 1024 ** 2)))} MB`
}

export function releaseUrl({ repo = REPO, version, name }) {
  return `https://github.com/${repo}/releases/download/v${version}/${encodeURIComponent(name)}`
}

function mirrorUrl(mirror, name) {
  return `${mirror.replace(/\/+$/u, '')}/${encodeURIComponent(name)}`
}

/**
 * Render the Markdown download table block.
 * - `sizes`: bytes by package name for packages attached to `version`.
 * - `pendingPackages`: iterable of `entry.file` currently building asynchronously (e.g. `mac-x64.zip`).
 */
export function downloadBlock({
  version,
  sizes = {},
  repo = REPO,
  mirror,
  pendingPackages = [],
}) {
  const pendingSet = new Set(pendingPackages)
  const links = name => {
    const github = releaseUrl({ repo, version, name })
    return mirror
      ? `${name}: [Mirror / 国内镜像](${mirrorUrl(mirror, name)}) · [GitHub](${github})`
      : `[${name}](${github})`
  }
  const rows = PACKAGES.map((entry) => {
    const system = entry.note === undefined ? entry.system : `${entry.system}<br>${entry.note}`
    const name = packageName(version, entry)
    if (sizes[name] === undefined && pendingSet.has(entry.file)) {
      return `| ${system} | Building… / 构建中… | — |`
    }
    return `| ${system} | ${links(name)} | ${formatSize(sizes[name])} |`
  })
  const sums = releaseUrl({ repo, version, name: SUMS })
  return [
    START,
    '## Download / 下载',
    '',
    '| System / 系统 | Download / 下载 | Size / 大小 |',
    '|---|---|---|',
    ...rows,
    '',
    'The `.blockmap`, `latest*.yml` and `ds-bot-*.tgz` files and the source code archives are for updates and the plugin: you do not need to download them.',
    '',
    '`.blockmap`、`latest*.yml`、`ds-bot-*.tgz` 和源代码是给自动更新和插件用的，不用下载。',
    '',
    `To check a download, compare its SHA-256 with [${SUMS}](${sums}). / 下载后可以用 [${SUMS}](${sums}) 核对 SHA-256。`,
    END,
  ].join('\n')
}

/** `hashes`: SHA-256 hex by package name. Lists only packages present in `hashes`. */
export function checksums(version, hashes) {
  const lines = PACKAGES.flatMap((entry) => {
    const name = packageName(version, entry)
    const hash = hashes[name]
    if (typeof hash !== 'string' || hash === '') return []
    return [`${hash}  ${name}`, `${hash}  ${copyName(entry)}`]
  })
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`
}

/** The release notes with `block` on top, in place of a table from an earlier run. */
export function withDownloads(notes, block) {
  const start = notes.indexOf(START)
  const end = notes.indexOf(END, start)
  const rest = start === -1 || end === -1 ? notes : notes.slice(0, start) + notes.slice(end + END.length)
  const body = rest.trim()
  return body === '' ? `${block}\n` : `${block}\n\n${body}\n`
}

export function parseCliArgs(argv) {
  const positional = []
  const pendingPackages = []
  let writeManifest = null
  let mergeManifest = null

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--pending') {
      const file = String(argv[++i] || '').trim()
      if (!PACKAGES.some(entry => entry.file === file)) {
        throw new Error(`Unknown package key "${file}" in --pending`)
      }
      pendingPackages.push(file)
    } else if (arg === '--write-manifest') {
      writeManifest = argv[++i] ?? null
    } else if (arg === '--merge-manifest') {
      mergeManifest = argv[++i] ?? null
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      positional.push(arg)
    }
  }

  return {
    version: positional[0],
    from: positional[1],
    to: positional[2],
    notesFile: positional[3],
    pendingPackages,
    writeManifest,
    mergeManifest,
  }
}

async function sha256(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function main(argv) {
  let opts
  try {
    opts = parseCliArgs(argv)
  } catch (err) {
    console.error(`release-notes: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }

  const { version, from, to, notesFile, writeManifest, mergeManifest } = opts
  if (!version || !from || !to) {
    console.error('release-notes: usage: node scripts/release-notes.mjs <version> <folder with the packages> <folder for the files to attach> [<current notes>]')
    process.exit(2)
  }

  let baseSizes = {}
  let baseHashes = {}
  if (mergeManifest) {
    const loaded = JSON.parse(readFileSync(mergeManifest, 'utf8'))
    if (loaded.version && loaded.version !== version) {
      console.error(`release-notes: manifest version ${loaded.version} does not match ${version}`)
      process.exit(1)
    }
    baseSizes = { ...(loaded.sizes ?? {}) }
    baseHashes = { ...(loaded.hashes ?? {}) }
  }

  const presentInFrom = new Set(readdirSync(from))
  const knownNames = new Set([...presentInFrom, ...Object.keys(baseSizes)])
  const missing = missingPackages(version, knownNames, { optionalFiles: opts.pendingPackages })
  if (missing.length > 0) {
    console.error(`release-notes: ${from} has no ${missing.join(', ')}`)
    process.exit(1)
  }

  mkdirSync(to, { recursive: true })
  const sizes = { ...baseSizes }
  const hashes = { ...baseHashes }

  await Promise.all(PACKAGES.map(async (entry) => {
    const name = packageName(version, entry)
    if (!presentInFrom.has(name)) return
    const source = join(from, name)
    sizes[name] = statSync(source).size
    const [hash] = await Promise.all([
      sha256(source),
      copyFile(source, join(to, copyName(entry))),
    ])
    hashes[name] = hash
  }))

  writeFileSync(join(to, SUMS), checksums(version, hashes))

  if (writeManifest) {
    const dir = dirname(resolve(writeManifest))
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(writeManifest, `${JSON.stringify({ version, sizes, hashes }, null, 2)}\n`)
  }

  const block = downloadBlock({
    version,
    sizes,
    repo: process.env.GITHUB_REPOSITORY || REPO,
    mirror: process.env.MIRROR_BASE || undefined,
    pendingPackages: opts.pendingPackages,
  })
  process.stdout.write(withDownloads(notesFile === undefined ? '' : readFileSync(notesFile, 'utf8'), block))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
