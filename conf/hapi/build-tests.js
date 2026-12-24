/*
 * Run with node conf/hapi/build-tests.js.
 * Download abouts.json, abouts-dev.json, and abouts-test.json from
 * https://hapi-server.org/meta/ and write missing <id>.json files to
 * servers/, servers-dev/, and servers-test/, respectively.
 *
 * Use x_URLWatcher as the complete test array when present. Otherwise,
 * generate landing and catalog tests from build-tests.json and x_url.
 * Existing files are never overwritten. IDs containing '/' are skipped
 * because URLWatcher uses '/' to separate the category from the test name.
 * Add generated configs to hapi.json to enable them.
 */

const fs = require('fs')
const path = require('path')
const request = require('request')
const templates = require('./build-tests.json')

for (const suffix of ['', '-dev', '-test']) {
  const url = `https://hapi-server.org/meta/abouts${suffix}.json`
  const directory = path.join(__dirname, `servers${suffix}`)
  request({ url, json: true, timeout: 10000 }, (err, response, abouts) => {
    if (err || response.statusCode !== 200 || !Array.isArray(abouts)) {
      reportError(`${url}: ${err ? err.message : `expected a JSON array (HTTP ${response.statusCode})`}`)
      return
    }
    fs.mkdirSync(directory, { recursive: true })
    for (const about of abouts) {
      const id = about?.id
      if (typeof id !== 'string' || !id || id === '.' || id === '..' ||
          /[\\/<>:"|?*]/.test(id) || [...id].some(char => char < ' ')) {
        console.warn(`Skipping unsupported server ID ${JSON.stringify(id)} from ${url}`)
        continue
      }

      const file = path.join(directory, `${id}.json`)
      if (fs.existsSync(file)) continue

      let tests = about.x_URLWatcher
      if (tests === undefined) {
        const base = about.x_url
        if (typeof base !== 'string' || !/^https?:\/\/[^/]+/i.test(base)) {
          reportError(`${url}: ${id} has no valid HTTP(S) x_url`)
          continue
        }
        tests = templates.map(test => ({
          ...test,
          url: test.testName === 'landing' ? base : `${base.replace(/\/+$/, '')}/${test.testName}`
        }))
      } else if (!Array.isArray(tests)) {
        reportError(`${url}: ${id} x_URLWatcher must be an array of test definitions`)
        continue
      }

      try {
        fs.writeFileSync(file, JSON.stringify(tests, null, '\t') + '\n', { flag: 'wx' })
        console.log(`Created ${file}`)
      } catch (error) {
        if (error.code !== 'EEXIST') reportError(`${file}: ${error.message}`)
      }
    }
  })
}

function reportError (message) {
  console.error(message)
  process.exitCode = 1
}
