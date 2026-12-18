import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir, stat, unlink, chmod } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import ssh2 from 'ssh2'

const { Server, utils } = ssh2
const { STATUS_CODE, flagsToString } = utils.sftp

/** A POSIX shell to stand in for the server's one: /bin/sh, or Git's on Windows. Undefined: skip command tests. */
export const posixShell = ['/bin/bash', '/usr/bin/bash', 'C:\\Program Files\\Git\\bin\\bash.exe', ...(process.env.PATH || '').split(path.delimiter).flatMap(dir => /^(.*[\\/]Git)[\\/]/i.exec(dir + path.sep)?.[1] ?? []).map(dir => path.join(dir, 'bin', 'bash.exe')), path.join(os.homedir(), 'scoop', 'apps', 'git', 'current', 'bin', 'bash.exe')].find(file => existsSync(file))
/** The same file as the shell itself sees it, for `$SHELL`. */
const shellVariable = process.platform === 'win32' ? '/usr/bin/bash' : posixShell

export function newKey(type = 'ed25519', options = {}) {
  // ssh2 1.17 writes about one in 300 ed25519 keys in a form it cannot read itself.
  for (;;) { const key = utils.generateKeyPairSync(type, options); if (!(utils.parseKey(key.private, options.passphrase) instanceof Error)) return key }
}

/**
 * A real SSH server on loopback with an account `qa`, SFTP on a temporary folder and commands run by a local shell.
 * `log` records what clients did; `options` switches on the behaviours a test needs.
 */
export async function startServer(t, options = {}) {
  const root = options.root ?? await mkdtemp(path.join(os.tmpdir(), 'dwm-ssh-'))
  const hostKey = options.hostKey ?? newKey().private
  const log = { auth: [], exec: [], connections: 0, shells: 0 }
  const clients = new Set(), listeners = new Set()
  const password = options.password ?? 'correct horse'
  /** `root` as the shell sees it. SFTP accepts it as well, so a test can use the same path for files and commands. */
  const shared = root.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, drive) => '/' + drive.toLowerCase())
  const local = remote => path.join(root, ...(remote === shared || remote.startsWith(shared + '/') ? remote.slice(shared.length) : remote).split('/').filter(Boolean))
  const server = new Server({ hostKeys: [].concat(hostKey) }, client => {
    log.connections++; clients.add(client)
    client.on('error', () => {}).on('close', () => clients.delete(client))
    let keyAccepted = false
    client.on('authentication', ctx => {
      log.auth.push(ctx.method)
      const methods = options.methods ?? ['publickey', 'password']
      if (ctx.username !== 'qa' || ctx.method === 'none' || !(methods.includes(ctx.method) || (keyAccepted && ctx.method === 'keyboard-interactive'))) { ctx.reject(methods); return }
      if (ctx.method === 'password') { if (ctx.password === password) ctx.accept(); else ctx.reject(methods); return }
      if (ctx.method === 'publickey') {
        const allowed = (options.keys ?? []).map(key => utils.parseKey(key)).find(key => ctx.key.algo === key.type && ctx.key.data.equals(key.getPublicSSH()))
        if (!allowed || (ctx.signature && allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true)) { ctx.reject(methods); return }
        if (!options.secondFactor || !ctx.signature) { ctx.accept(); return }
        keyAccepted = true; ctx.reject(['keyboard-interactive'], true); return
      }
      if (ctx.method === 'keyboard-interactive') {
        if (options.secondFactor && !keyAccepted) { ctx.reject(methods); return }
        ctx.prompt(options.questions ?? [{ prompt: 'Verification code: ', echo: true }], 'Two-step sign-in', 'Enter the code from your phone', answers => {
          if (JSON.stringify(answers) === JSON.stringify(options.answers ?? ['123456'])) ctx.accept(); else ctx.reject(options.secondFactor ? ['keyboard-interactive'] : methods)
        })
      }
    })
    client.on('ready', () => {
      client.on('session', accept => {
        const session = accept()
        let pty
        session.on('pty', (acceptPty, _reject, info) => { pty = info; acceptPty?.() })
        session.on('window-change', (acceptChange, _reject, info) => { log.window = info; acceptChange?.() })
        session.on('env', acceptEnv => acceptEnv?.())
        const run = (channel, args) => {
          const child = spawn(posixShell, args, { cwd: root, env: { ...process.env, HOME: root.replace(/\\/g, '/'), SHELL: shellVariable, ...(pty ? { TERM: pty.term } : {}) } })
          channel.on('error', () => {}); child.on('error', () => {}); child.stdin.on('error', () => {})
          channel.pipe(child.stdin); child.stdout.pipe(channel, { end: false }); child.stderr.pipe(pty ? channel : channel.stderr, { end: false })
          channel.on('close', () => child.kill())
          child.on('close', code => { if (channel.writable) { channel.exit(code ?? 1); channel.end() } })
        }
        session.on('exec', (acceptExec, rejectExec, info) => {
          log.exec.push({ command: info.command, pty: !!pty })
          if (options.noCommands || !posixShell) { rejectExec(); return }
          // Git's shell names itself MINGW64, which the client rightly does not treat as a POSIX server.
          run(acceptExec(), ['-c', (process.platform === 'win32' ? 'uname() { echo Linux; }; export -f uname; ' : '') + info.command])
        })
        session.on('shell', acceptShell => {
          log.shells++
          const channel = acceptShell()
          channel.on('error', () => {})
          channel.write('router> ')
          channel.on('data', data => { const text = data.toString(); log.typed = (log.typed || '') + text; channel.write(text); if (text.includes('exit')) { channel.exit(0); channel.end() } })
        })
        session.on('sftp', acceptSftp => serveSftp(acceptSftp(), local, options))
      })
      client.on('tcpip', (acceptConnection, rejectConnection, info) => {
        const socket = net.connect(info.destPort, info.destIP === 'localhost' ? '127.0.0.1' : info.destIP)
        socket.once('error', () => rejectConnection())
        socket.once('connect', () => { const channel = acceptConnection(); channel.on('error', () => {}); socket.on('error', () => {}); channel.pipe(socket).pipe(channel) })
      })
      client.on('request', (acceptRequest, rejectRequest, name, info) => {
        if (name !== 'tcpip-forward' || options.noRemoteForward) { rejectRequest?.(); return }
        const listener = net.createServer(socket => client.forwardOut(info.bindAddr, info.bindPort, socket.remoteAddress, socket.remotePort, (error, channel) => {
          if (error) { socket.destroy(); return }
          socket.on('error', () => {}); channel.on('error', () => {}); socket.pipe(channel).pipe(socket)
        }))
        listeners.add(listener)
        listener.listen(info.bindPort, '127.0.0.1', () => acceptRequest?.())
      })
    })
  })
  await new Promise(resolve => server.listen(options.port ?? 0, '127.0.0.1', resolve))
  const close = async () => {
    for (const listener of listeners) listener.close()
    for (const client of clients) client.end()
    await new Promise(resolve => server.close(resolve))
    if (!options.root) await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
  t.after(close)
  return { port: server.address().port, root, shared, local, log, hostKey, clients, password, drop: () => { for (const client of clients) client._sock.destroy() } }
}

function serveSftp(sftp, local, options) {
  const handles = new Map()
  let next = 0
  const handle = value => { const id = Buffer.alloc(4); id.writeUInt32BE(next); handles.set(next++, value); return id }
  const find = id => handles.get(id.readUInt32BE(0))
  /** `options.owners`: owner and group by path; files made by the client belong to [0, 0]. */
  const owners = options.owners ?? {}
  const attributes = (info, target) => ({ mode: info.mode, uid: owners[target]?.[0] ?? 0, gid: owners[target]?.[1] ?? 0, size: info.size, atime: Math.floor(info.atimeMs / 1000), mtime: Math.floor(info.mtimeMs / 1000) })
  const answer = (id, work) => work().then(result => { if (result === undefined) sftp.status(id, STATUS_CODE.OK) }, error => sftp.status(id, error.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : error.code === 'EACCES' ? STATUS_CODE.PERMISSION_DENIED : STATUS_CODE.FAILURE, error.message))
  const done = true
  sftp.on('REALPATH', (id, target) => answer(id, async () => {
    const resolved = path.posix.resolve('/home/qa', target)
    sftp.name(id, [{ filename: options.links?.[resolved] ?? (target === '.' ? '/' : resolved), longname: '', attrs: {} }]); return done
  }))
  sftp.on('STAT', (id, target) => answer(id, async () => { sftp.attrs(id, attributes(await stat(local(options.links?.[target] ?? target)), target)); return done }))
  sftp.on('LSTAT', (id, target) => answer(id, async () => { const info = await lstat(local(target)); sftp.attrs(id, attributes(info, target)); return done }))
  const denied = () => Object.assign(new Error('denied'), { code: 'EACCES' })
  sftp.on('SETSTAT', (id, target, attrs) => answer(id, async () => { if (attrs.uid !== undefined) { if (options.noChown) throw denied(); owners[target] = [attrs.uid, attrs.gid] } if (attrs.mode !== undefined) await chmod(local(target), attrs.mode) }))
  sftp.on('FSETSTAT', id => sftp.status(id, STATUS_CODE.OK))
  sftp.on('OPENDIR', (id, target) => answer(id, async () => { const names = await readdir(local(target)); sftp.handle(id, handle({ directory: target, names })); return done }))
  sftp.on('READDIR', (id, reference) => answer(id, async () => {
    const item = find(reference)
    if (!item.names) { sftp.status(id, STATUS_CODE.EOF); return done }
    const names = item.names; item.names = undefined
    const list = await Promise.all(names.map(async filename => ({ filename, longname: filename, attrs: attributes(await lstat(path.join(local(item.directory), filename))) })))
    if (list.length) sftp.name(id, list); else sftp.status(id, STATUS_CODE.EOF)
    return done
  }))
  sftp.on('OPEN', (id, target, flags, attrs) => answer(id, async () => { if (options.noNewFiles && flagsToString(flags).includes('x')) throw denied(); sftp.handle(id, handle({ file: await open(local(options.links?.[target] ?? target), flagsToString(flags), attrs?.mode) })); return done }))
  sftp.on('FSTAT', (id, reference) => answer(id, async () => { sftp.attrs(id, attributes(await find(reference).file.stat())); return done }))
  sftp.on('READ', (id, reference, offset, length) => answer(id, async () => {
    const buffer = Buffer.alloc(length), { bytesRead } = await find(reference).file.read(buffer, 0, length, offset)
    if (options.slowReads) await new Promise(resolve => setTimeout(resolve, options.slowReads))
    if (bytesRead) sftp.data(id, buffer.subarray(0, bytesRead)); else sftp.status(id, STATUS_CODE.EOF)
    return done
  }))
  sftp.on('WRITE', (id, reference, offset, data) => answer(id, async () => { await find(reference).file.write(data, 0, data.length, offset) }))
  sftp.on('CLOSE', (id, reference) => answer(id, async () => { const item = find(reference); handles.delete(reference.readUInt32BE(0)); await item?.file?.close() }))
  sftp.on('REMOVE', (id, target) => answer(id, () => unlink(local(target))))
  sftp.on('RMDIR', (id, target) => answer(id, () => rmdir(local(target))))
  sftp.on('MKDIR', (id, target) => answer(id, async () => { await mkdir(local(target)) }))
  sftp.on('RENAME', (id, from, to) => answer(id, async () => { await rename(local(from), local(to)); owners[to] = owners[from] ?? [0, 0]; delete owners[from] }))
  sftp.on('end', () => { for (const item of handles.values()) void item.file?.close().catch(() => {}) })
}
