/**
 * Keeps local, read-only copies of the reference projects in ref/ (ignored by git).
 * ref/README.md is the single record of each project's link and baseline commit; this script only reads it.
 *
 *   npm run ref                      list the projects, and which have commits newer than our baseline
 *   npm run ref -- update [name…]    download or fast-forward copies (default: the copies that exist)
 *   npm run ref -- diff <name> [path…]   what changed upstream since our baseline
 *
 * Reference code is never built, installed or run.
 */
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const refRoot = path.resolve(__dirname, '..', 'ref')

/** Rows of the first table in ref/README.md that link to a GitHub repository. */
function parseProjects(markdown) {
  return markdown.split(/\r?\n/).flatMap(line => {
    if (!line.startsWith('|')) return []
    const cells = line.split('|').slice(1, -1).map(cell => cell.trim())
    const repo = /^<https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?>$/.exec(cells[1] || '')?.[1]
    if (!repo) return []
    const baseline = /^`([0-9a-f]{7,40})`$/.exec(cells[4] || '')?.[1] || ''
    const name = repo.split('/')[1].toLowerCase()
    // Two projects may share a repository name ("plugins"): the owner tells them apart.
    return [{ title: cells[0], repo, name, baseline }]
  }).map((project, _index, all) => all.filter(other => other.name === project.name).length > 1
    ? { ...project, name: project.repo.replace('/', '-').toLowerCase() } : project)
}

const git = (args, options = {}) => spawnSync('git', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...options })
const copyOf = project => path.join(refRoot, project.name)
const hasCopy = project => fs.existsSync(path.join(copyOf(project), '.git'))
const url = project => 'https://github.com/' + project.repo + '.git'

function upstreamHead(project) {
  const result = git(['ls-remote', url(project), 'HEAD'], { timeout: 60000 })
  return result.status === 0 ? result.stdout.slice(0, 40) : ''
}

function list(projects) {
  let failed = false
  for (const project of projects) {
    const head = upstreamHead(project)
    if (!head) failed = true
    const state = !head ? 'cannot reach upstream'
      : !project.baseline ? 'no baseline recorded'
        : head.startsWith(project.baseline) ? 'up to date with our baseline' : 'NEW COMMITS since our baseline'
    console.log([project.name.padEnd(26), (project.baseline || '—').slice(0, 7).padEnd(8), (head.slice(0, 7) || '—').padEnd(8), (hasCopy(project) ? 'copy' : '').padEnd(5), state].join(' '))
  }
  return failed ? 1 : 0
}

function update(projects) {
  let failed = 0
  for (const project of projects) {
    const directory = copyOf(project)
    console.log('== ' + project.name + ' (' + project.repo + ')')
    let result
    if (!hasCopy(project)) {
      if (fs.existsSync(directory) && fs.readdirSync(directory).length) { console.error(directory + ' exists but is not a git copy; move it away first.'); failed++; continue }
      // File contents download on demand, while the whole history since the baseline stays available.
      result = git(['clone', '--filter=blob:none', url(project), directory], { stdio: 'inherit' })
    } else {
      if (git(['-C', directory, 'status', '--porcelain']).stdout.trim()) { console.error('Local changes found in ' + directory + '. Reference copies are read-only: move the changes away, then retry.'); failed++; continue }
      result = git(['-C', directory, 'pull', '--ff-only'], { stdio: 'inherit' })
    }
    if (result.status !== 0) { failed++; continue }
    console.log('Now at ' + git(['-C', directory, 'log', '-1', '--format=%h %cs %s']).stdout.trim())
  }
  return failed ? 1 : 0
}

function diff(project, paths) {
  if (!hasCopy(project)) { console.error('No local copy. Run: npm run ref -- update ' + project.name); return 1 }
  if (!project.baseline) { console.error('ref/README.md records no baseline for ' + project.name + '; compare the mapped files by hand.'); return 1 }
  const directory = copyOf(project)
  const range = project.baseline + '..HEAD'
  const separator = paths.length ? ['--', ...paths] : []
  const log = git(['-C', directory, 'log', '--oneline', range, ...separator], { stdio: 'inherit' })
  if (log.status !== 0) return 1
  return git(['-C', directory, 'diff', ...(paths.length ? [] : ['--stat']), range, ...separator], { stdio: 'inherit' }).status || 0
}

function main(args) {
  const projects = parseProjects(fs.readFileSync(path.join(refRoot, 'README.md'), 'utf8'))
  const find = name => {
    const project = projects.find(item => item.name === name.toLowerCase() || item.repo.toLowerCase() === name.toLowerCase())
    if (!project) throw new Error('Unknown reference project: ' + name + '. Known: ' + projects.map(item => item.name).join(', '))
    return project
  }
  const [command = 'list', ...rest] = args
  if (command === 'list') return list(projects)
  if (command === 'update') return update(rest.length ? rest.map(find) : projects.filter(hasCopy))
  if (command === 'diff' && rest.length) return diff(find(rest[0]), rest.slice(1))
  console.error('Usage: npm run ref [-- list | update [name…] | diff <name> [path…]]')
  return 2
}

module.exports = { parseProjects }
if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)) }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 }
}
