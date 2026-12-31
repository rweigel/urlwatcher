const fs = require('fs')
const path = require('path')
const mkdirp = require('mkdirp')
const stripAnsi = require('strip-ansi')

function prune (dir, today = new Date()) {
  const cutoff = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0))
  cutoff.setUTCDate(Math.min(today.getUTCDate(), cutoff.getUTCDate()))
  const oldest = cutoff.toISOString().slice(0, 10)
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const match = /^(?:stdout|errors)-(\d{4}-\d{2}-\d{2})\.log$/.exec(entry.name)
    if (entry.isFile() && match && match[1] < oldest) fs.unlinkSync(path.join(dir, entry.name))
  }
}

function open (dir) {
  mkdirp.sync(dir, { mode: 0o700 })
  return function output (message, error = false) {
    if (error) console.error(message)
    else console.log(message)
    const day = new Date().toISOString().slice(0, 10)
    const file = path.join(dir, `${error ? 'errors' : 'stdout'}-${day}.log`)
    try {
      fs.appendFileSync(file, stripAnsi(message) + '\n', { mode: 0o600 })
    } catch (err) {
      // Stderr remains available if the log directory is full or unwritable.
      console.error(`Could not append to ${file}: ${err.message}`)
    }
  }
}

module.exports = { open, prune }
