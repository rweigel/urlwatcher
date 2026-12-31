const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { prune } = require('../app-log')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'urlwatcher-'))
try {
  const files = ['errors-2024-02-28.log', 'stdout-2024-02-29.log', 'other-2024-02-01.log']
  for (const name of files) fs.writeFileSync(path.join(dir, name), '')
  prune(dir, new Date('2024-03-31T00:00:00Z'))
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), files.slice(1).sort())

  const config = path.join(dir, 'config.json')
  fs.writeFileSync(config, JSON.stringify({ app: { serverPort: 4444, emailMethod: 'invalid' } }))
  const script = path.resolve(__dirname, '../urlwatcher.js')
  for (const args of [[], ['--log-dir', 'custom']]) {
    const result = spawnSync(process.execPath, [script, '-c', config, '--port', '4445', ...args], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '1' }
    })
    assert.strictEqual(result.status, 1)
    const logDir = path.join(dir, args[1] || 'log-app')
    for (const [prefix, stream, text] of [
      ['stdout', result.stdout, 'URLWatcher starting on port'],
      ['errors', result.stderr, 'config.app.emailMethod must be']
    ]) {
      assert(stream.includes(text))
      const file = fs.readdirSync(logDir).find(name => name.startsWith(prefix + '-'))
      const saved = fs.readFileSync(path.join(logDir, file), 'utf8')
      assert(saved.includes(text))
      assert(!saved.includes('\x1b'))
      assert(stream.includes('\x1b'))
      fs.unlinkSync(path.join(logDir, file))
    }
    fs.rmdirSync(logDir)
  }
} finally {
  for (const name of fs.readdirSync(dir)) {
    if (fs.statSync(path.join(dir, name)).isFile()) fs.unlinkSync(path.join(dir, name))
  }
  fs.rmdirSync(dir)
}
