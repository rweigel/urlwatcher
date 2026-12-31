const fs = require('fs')
const os = require('os')
const path = require('path')
const { isDeepStrictEqual } = require('util')
const appLog = require('./app-log')

const clc = require('chalk')
const cron = require('node-cron')
const yargs = require('yargs')
const crypto = require('crypto')
const mkdirp = require('mkdirp')
const request = require('request')
const sendmail = require('sendmail')({ silent: true })
const prettyHtml = require('json-pretty-html').default
const nodemailer = require('nodemailer')
const chkDskSpace = require('check-disk-space')

const app = { lastEmail: false }
const defaultPort = 4444
const emailTimeoutMs = 10000

const argv =
  yargs
    .strict()
    .help()
    .describe('port', `Server port (overrides configuration; default: ${defaultPort})`)
    .alias('port', 'p')
    .describe('conf', 'Server configuration file')
    .alias('conf', 'c')
    .option('log-dir', { type: 'string', default: 'log-app/', describe: 'Directory for daily application logs' })
    .boolean('debug')
    .describe('debug', 'Show verbose log messages.')
    .alias('debug', 'd')
    .default({
      debug: 'false',
      conf: path.join(__dirname, '/conf/app-config.json')
    })
    .argv

const logDir = path.resolve(argv['log-dir'])
const output = appLog.open(logDir)
let config
let urlTests = Object.create(null)
let testDefinitions = Object.create(null)
let testSourceFiles
const testTimers = new Map()

start().catch(error => {
  log(null, error.message, 'error')
  process.exit(1)
})

async function start () {
  if (parseInt(process.versions.node) < 10) throw new Error(`Node.js >= 10 required; running ${process.version}`)
  appLog.prune(logDir)
  config = readConfig(argv.conf, argv.port)
  const firstTests = applyTests(await readTests())
  exceptions(config)
  config.app.hostname = config.app.hostname || os.hostname()

  if (config.app.emailStatus) {
    log(null, 'Sending start-up message to ' + config.app.emailStatusTo)
    const html = prettyHtml(urlTests)
    const title = 'URLWatcher started on ' + config.app.hostname + ' at ' + (new Date()).toISOString()
    const body = 'View results at ' + config.app.publicHTML + '<br/>Configuration:<br/>' + html
    email(config.app.emailStatusTo, title, body)
  } else {
    log(null, 'Not sending application start/stop messages' + ' b/c config.app.emailStatus = false.')
  }

  startTests(firstTests)

  if (config.app.emailStatusCron) {
    // https://www.npmjs.com/package/node-cron
    const expression = config.app.emailStatusCron.expression
    if (!cron.validate(expression)) {
      log(null, `Cron expression '${expression}' is invalid. Exiting.`, 'error')
      process.exit(0)
    }
    const msgo = `cron expression: ${expression}; Time Zone: ${config.app.emailStatusCron.timezone}`
    log(null, `Starting emailStatus cron job. ${msgo}`)
    cron.schedule(expression, () => {
      const msg = `Running summary() due to ${msgo}`
      log(null, msg)
      summary()
    })
  }

  if (config.app.logDeleteCron) {
    // https://www.npmjs.com/package/node-cron
    const expression = config.app.logDeleteCron.expression
    if (!cron.validate(expression)) {
      log(null, `Cron expression '${expression}' is invalid. Exiting.`, 'error')
      process.exit(0)
    }
    const msgo = `cron expression: ${expression}; Time Zone: ${config.app.logDeleteCron.timezone}`
    log(null, `Starting logDelete cron job. ${msgo}`)
    cron.schedule(expression, () => {
      log(null, `Running deleteOldLogs() due to ${msgo}`)
      deleteOldLogs()
    }, { timezone: config.app.logDeleteCron.timezone })
  }

  logMemory(true)
  server()
  cron.schedule('0 0 * * *', () => {
    try {
      appLog.prune(logDir)
    } catch (err) {
      log(null, `Could not prune ${logDir}: ${err.message}`, 'error')
    }
  }, { timezone: 'UTC' })
  scheduleTestFileCheck()
}

function applyTests ({ definitions, sourceFiles }) {
  const active = Object.create(null)
  const changed = []
  for (const [name, definition] of Object.entries(definitions)) {
    if (isDeepStrictEqual(testDefinitions[name], definition)) {
      active[name] = urlTests[name]
    } else {
      active[name] = { ...definition, results: [] }
      changed.push(name)
    }
  }
  for (const name of Object.keys(urlTests)) {
    if (active[name] !== urlTests[name]) {
      clearTimeout(testTimers.get(name))
      testTimers.delete(name)
    }
  }
  urlTests = active
  testDefinitions = definitions
  testSourceFiles = sourceFiles
  return changed
}

function startTests (names) {
  for (const name of names) {
    const settingsDir = path.join(config.app.logDirectory, name)
    const settingsFile = path.join(settingsDir, 'settings.json')
    const settings = { ...urlTests[name], emailAlertsTo: maskEmailAddress(urlTests[name].emailAlertsTo) }
    try {
      mkdirp.sync(settingsDir)
      fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 4))
      log(name, 'Wrote ' + settingsFile)
    } catch (error) {
      log(name, error, 'error')
    }
    log(name, 'Starting first test for ' + name)
    geturl(name)
  }
}

function scheduleTestFileCheck () {
  const interval = config.app.urlTestsFileCheck
  if (!interval || shutdown.called) return
  setTimeout(async () => {
    if (shutdown.called) return
    let updated
    try {
      updated = await readTests()
    } catch (error) {
      log(null, `Could not re-read test files; keeping current tests: ${error.message}`, 'warning')
    }
    if (shutdown.called) return
    if (updated) startTests(applyTests(updated))
    scheduleTestFileCheck()
  }, interval)
}

function summary () {
  let body = ''
  let nError = 0
  for (const testName in urlTests) {
    const lastResult = urlTests[testName].results[urlTests[testName].results.length - 1]
    if (lastResult !== undefined) {
      const inError = lastResult.resquestError || lastResult.testError
      if (inError) {
        nError = nError + 1
        body += `❌: ${testName}\n`
        log(testName, `In error state: ${testName}`, 'error')
      }
    }
  }
  if (config.app.emailStatusTo) {
    let subject = ''
    if (nError === 0) {
      subject = 'No URLWatcher tests in error state'
    } else if (nError === 1) {
      subject = 'One URLWatcher test in error state'
    } else {
      subject = `${nError} URLWatcher tests in error state`
    }
    email(config.app.emailStatusTo, subject, body)
  } else {
    log(null, 'Not sending summary email b/c config.app.emailStatus = false.')
  }
}

function deleteOldLogs () {
  const logDelete = config.app.logDelete
  if (!logDelete) {
    log(null, 'deleteOldLogs(): config.app.logDelete not set. Skipping.')
    return
  }
  const subDirMap = { emails: 'emails', logs: 'log', requests: 'requests' }
  const now = Date.now()
  for (const testName of Object.keys(urlTests)) {
    for (const [configKey, dirName] of Object.entries(subDirMap)) {
      const deleteAfterDays = logDelete[configKey] && logDelete[configKey].deleteAfterDays
      if (!deleteAfterDays) continue
      const dirPath = path.join(config.app.logDirectory, testName, dirName)
      if (!fs.existsSync(dirPath)) continue
      const files = fs.readdirSync(dirPath)
      for (const file of files) {
        const dateMatch = file.match(/^(\d{4}-\d{2}-\d{2})/)
        if (!dateMatch) continue
        const fileDate = new Date(dateMatch[1]).getTime()
        const ageDays = (now - fileDate) / (1000 * 60 * 60 * 24)
        if (ageDays > deleteAfterDays) {
          const filePath = path.join(dirPath, file)
          try {
            fs.unlinkSync(filePath)
            log(null, `deleteOldLogs(): Deleted ${filePath} (age: ${Math.floor(ageDays)} days)`)
          } catch (e) {
            log(null, `deleteOldLogs(): Failed to delete ${filePath}: ${e.message}`, 'error')
          }
        }
      }
    }
  }
}

function server () {
  const express = require('express')
  const serveIndex = require('serve-index')
  const app = express()
  // app.use(require('express-status-monitor')());

  app.use('/html', express.static(path.join(__dirname, '/html')))
  app.use('/html', serveIndex(path.join(__dirname, '/html'), { icons: true, view: 'details' }))
  app.use('/log', express.static(config.app.logDirectory))
  app.use('/log', serveIndex(config.app.logDirectory, { icons: true, view: 'details' }))
  app.use('/log/', express.static(config.app.logDirectory))
  app.use('/log/', serveIndex(config.app.logDirectory, { icons: true, view: 'details' }))

  app.get('^/$', function (req, res) {
    res.sendFile(path.join(__dirname, '/html/index.htm'))
  })

  app.get('/log/tests.json',
    function (req, res) {
      const testObj = Object.create(null)
      for (const { category, testName } of Object.values(urlTests)) {
        if (!testObj[category]) testObj[category] = []
        testObj[category].push(testName)
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(testObj, null, 2) + '\n')
    })

  app.get(/^\/log\/(.*)\/log\/files\.json$/,
    function (req, res) {
      log(null, 'Request for ' + req.params[0] + '/log/files.json')
      if (!urlTests[req.params[0]]) {
        res.sendStatus(400)
        return
      }
      dirList(path.join(config.app.logDirectory, req.params[0], 'log'),
        function (err, files) {
          if (err) {
            res.sendStatus(500)
            res.write({ error: err.message })
            return
          }
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify(files.reverse()) + '\n')
        }
      )
    })

  app.get('/status', (req, res) => {
    const { category, test } = req.query
    if (typeof category !== 'string' || !category ||
        (test !== undefined && (typeof test !== 'string' || !test))) {
      return res.sendStatus(400)
    }
    sendStatus(res, category, test)
  })

  app.get(/^\/status\/(.*)$/, (req, res) => {
    const [category, test, ...extra] = req.params[0].split('/')
    if (extra.length) return res.sendStatus(404)
    sendStatus(res, category, test || undefined)
  })

  function sendStatus (res, category, testName) {
    const categoryTests = Object.values(urlTests).filter(entry => entry.category === category)
    if (!categoryTests.length || (testName !== undefined && !categoryTests.some(entry => entry.testName === testName))) {
      return res.sendStatus(404)
    }

    function status (name) {
      const { tests, results } = urlTests[testKey(category, name)]
      return { tests, results: results.map(withRelativePaths) }
    }

    if (testName !== undefined) return res.json(status(testName))
    const tests = Object.create(null)
    for (const { testName } of categoryTests) tests[testName] = status(testName)
    res.json({ [category]: tests })
  }

  app.listen(config.app.serverPort, function (err) {
    if (err) {
      log(null, err, 'error')
      process.exit(1)
    } else {
      log(null, 'Server is listening on port ' + config.app.serverPort)
    }
  })
}

function report (testName) {
  const L = urlTests[testName].results.length
  const work = urlTests[testName].results[L - 1]

  let statusCode = work.statusCode
  if (statusCode === undefined) {
    statusCode = -1
  }

  const entry = new Date(work.requestStartTime).toISOString() +
            ',' + statusCode +
            ',' + round(work.timingPhases.firstByte) +
            ',' + round(work.timingPhases.download) +
            ',' + round(work.timingPhases.total) +
            ',' + work.bodyLength +
            ',' + work.testFails +
            '\n'

  log(testName, "Writing '" + testName + "' entry: " + entry.trim())
  // Append entry to entry file in directory named TestName + "log"
  if (!fs.existsSync(work.entryDirectory)) {
    mkdirp.sync(work.entryDirectory)
  }
  if (!fs.existsSync(work.entryFile)) {
    // Write header if first entry
    fs.writeFileSync(work.entryFile, 'Date,status,ttfb,dl,total,size,fails\n', 'utf8')
  }
  fs.appendFileSync(work.entryFile, entry, 'utf8')

  writeResponseFile(work, testName)

  queueTest(testName, urlTests[testName].interval)
}

function queueTest (testName, delay, attempt) {
  testTimers.set(testName, setTimeout(() => {
    testTimers.delete(testName)
    geturl(testName, attempt)
  }, delay))
}

function geturl (testName, attempt) {
  let work = null // Setting to null somehow leads to less peak memory usage.
  work = {}
  work.requestStartTime = new Date()
  work.testName = testName

  const activeTest = urlTests[testName]
  const url = activeTest.url
  work.url = url
  if (!url.match(/^http/)) {
    const emsg = `Protocol ${url.replace(/^(.*):.*/, '$1')} is not supported.`
    log(testName, emsg, 'error')
    return
  }

  // TODO: Share bounded agents per protocol. A new agent per request prevents
  // socket reuse across tests and can leave idle sockets open until the peer closes them.
  let keepAliveAgent
  if (url.startsWith('https')) {
    keepAliveAgent = require('https').Agent({ keepAlive: true })
  } else {
    keepAliveAgent = require('http').Agent({ keepAlive: true })
  }

  const opts = {
    url,
    time: true,
    timeout: urlTests[testName].tests.timeout,
    headers: { 'User-Agent': 'hapibot-urlwatcher; https://github.com/hapi-server/servers' },
    maxAttempts: urlTests[testName].tests.maxAttempts || 3,
    retryDelay: urlTests[testName].tests.retryDelay || 1000,
    agent: keepAliveAgent
  }

  if (attempt === undefined) {
    attempt = 1
  }

  log(testName, work.requestStartTime.toISOString() + ' Requesting: ' + url)

  request.get(opts, function (error, response, body) {
    if (urlTests[testName] !== activeTest) return

    work.body = body
    work.timeout = false
    work.attempts = attempt
    work.statusCode = undefined
    work.requestError = false
    work.errorMessage = undefined

    let retry = false
    if (!error) {
      work.headers = response.headers
      work.statusCode = response.statusCode
      work.timingPhases = response.timingPhases
      if (response.statusCode === 200) {
        test(testName, work)
        return
      } else {
        retry = true
        const status = response.statusCode
        work.errorMessage = `Attempt ${attempt} failed due HTTP status = ${status} != 200.`
      }
    } else {
      work.requestError = true
      const emsg = `Attempt ${attempt} failed due to '${error.message}'.`
      if (error.message === 'ETIMEDOUT') {
        // No retry for timeout.
        work.timeout = true
        work.errorMessage = `${emsg} (No retry for ETIMEDOUT).`
      } else {
        retry = true
        work.errorMessage = emsg
      }
    }
    if (retry && attempt < opts.maxAttempts) {
      const emsg = `${work.errorMessage} Retrying in ${opts.retryDelay} ms.`
      log(testName, emsg, 'error')
      queueTest(testName, opts.retryDelay, attempt + 1)
    } else {
      log(testName, `${work.errorMessage}`, 'error')
      test(testName, work)
    }
  })
}

function test (testName, work) {
  log(testName, work.requestStartTime.toISOString() + ' Testing: ' + work.url)
  logMemory()

  computeDirNames(testName, work)

  urlTests[testName].results.push(work)
  if (urlTests[testName].results.length > 1 + urlTests[testName].emailThreshold) {
    urlTests[testName].results.shift()
  }

  if (!work.requestError) {
    work.bodyMD5 = crypto.createHash('md5').update(work.body).digest('hex')
    work.bodyLength = work.body.length
  } else {
    work.bodyMD5 = undefined
    work.bodyLength = -1
    work.testFails = -1
    work.timingPhases = { firstByte: -1, download: -1, total: -1 }
  }

  const results = urlTests[testName].results
  const L = results.length

  work.testFailures = []
  work.emailBody = []

  let fails = Object.keys(urlTests[testName].tests).length

  if (work.requestError && work.timeout === false) {
    work.testFailures.push('requestError')
    const msg = '❌: ' + work.errorMessage
    work.emailBody.push(msg)
    fails = 1
    processTestResults(testName, work, fails)
    return
  }

  for (const checkName in urlTests[testName].tests) {
    if (checkName === '__comment') continue

    if (urlTests[testName].tests[checkName] === false) {
      fails--
      continue
    }

    if (checkName === 'timeout') {
      const stime = urlTests[testName].tests[checkName]
      if (results[L - 1][checkName] === true) {
        work.testFailures.push(checkName)
        const msg = '❌: Socket connection time' + ' > ' + stime + ' ms'
        work.emailBody.push(msg)
        fails = 1
        break
      } else {
        const msg = '✅: Socket connection time' + ' <= ' + stime + ' ms'
        work.emailBody.push(msg)
        fails--
      }
    }

    if (checkName === 'statusCode') {
      if (results[L - 1][checkName] !== urlTests[testName].tests[checkName]) {
        work.testFailures.push(checkName)
        let msg = '❌: Status code of ' + results[L - 1][checkName]
        msg += ' is not equal to ' + urlTests[testName].tests[checkName]
        work.emailBody.push(msg)
      } else {
        fails--
        let msg = '✅: Status code of ' + results[L - 1][checkName]
        msg += ' is equal to ' + urlTests[testName].tests[checkName]
        work.emailBody.push(msg)
      }
    }

    if (results[L - 1].body === undefined) {
      continue
    }

    if (checkName === 'lengthChanged') {
      if (L > 1) {
        const msgo = 'length of ' + results[L - 2].bodyLength
        if (results[L - 1].bodyLength !== results[L - 2].bodyLength && results[L - 2].bodyLength !== -1) {
          work.testFailures.push(checkName)
          let msg = '❌: Current ' + msgo
          msg += ' differs from that for last test (' + results[L - 1].bodyLength + ')'
          work.emailBody.push(msg)
        } else {
          fails--
          const msg = '✅: Current ' + msgo + ' is same as that for last test'
          work.emailBody.push(msg)
        }
      } else {
        fails--
      }
    }

    if (checkName === 'md5Changed') {
      if (L > 1) {
        if (results[L - 1].bodyMD5 !== results[L - 2].bodyMD5 && results[L - 2].bodyLength !== -1) {
          work.testFailures.push(checkName)
          work.emailBody.push('❌: Current MD5 differs from that for last test')
        } else {
          work.emailBody.push('✅: Current MD5 is same as that for last test')
          fails--
        }
      } else {
        fails--
      }
    }

    if (checkName === 'bodyRegExp') {
      const re = new RegExp(urlTests[testName].tests[checkName][0], urlTests[testName].tests[checkName][1] || '')
      let msgo = 'regular expression '
      msgo += "'" + urlTests[testName].tests[checkName][0] + "'"
      msgo += ' with options '
      msgo += "'" + urlTests[testName].tests[checkName][1] + "'"
      if (!re.exec(results[L - 1].body)) {
        work.testFailures.push(checkName)
        const msg = '❌: Body does not match ' + msgo
        work.emailBody.push(msg)
      } else {
        fails--
        const msg = '✅: Body matches ' + msgo
        work.emailBody.push(msg)
      }
    }

    if (checkName === 'firstByte') {
      const msgo = 'Time to first chunk of ' + round(results[L - 1].timingPhases[checkName])
      if (results[L - 1].timingPhases[checkName] > urlTests[testName].tests[checkName]) {
        work.testFailures.push(checkName)
        const msg = '❌: ' + msgo + ' > ' + urlTests[testName].tests[checkName] + ' ms'
        work.emailBody.push(msg)
      } else {
        fails--
        const msg = '✅: ' + msgo + ' <= ' + urlTests[testName].tests[checkName] + ' ms'
        work.emailBody.push(msg)
      }
    }

    if (checkName === 'download') {
      const msgo = 'Request transfer time of ' + round(results[L - 1].timingPhases[checkName])
      if (results[L - 1].timingPhases[checkName] > urlTests[testName].tests[checkName]) {
        work.testFailures.push(checkName)
        const msg = '❌: ' + msgo + ' > ' + urlTests[testName].tests[checkName] + ' ms'
        work.emailBody.push(msg)
      } else {
        fails--
        const msg = '✅: ' + msgo + ' <= ' + urlTests[testName].tests[checkName] + ' ms'
        work.emailBody.push(msg)
      }
    }

    if (checkName === 'total') {
      const msgo = 'Request time of ' + round(results[L - 1].timingPhases[checkName])
      if (results[L - 1].timingPhases[checkName] > urlTests[testName].tests[checkName]) {
        work.testFailures.push(checkName)
        const msg = '❌: ' + msgo + ' > ' + urlTests[testName].tests[checkName] + ' ms'
        work.emailBody.push(msg)
      } else {
        fails--
        const msg = '✅: ' + msgo + ' <= ' + urlTests[testName].tests[checkName] + ' ms'
        work.emailBody.push(msg)
      }
    }
  }
  processTestResults(testName, work, fails)
}

function processTestResults (testName, work, fails) {
  // Prepare email

  const results = urlTests[testName].results
  const L = results.length

  work.emailBodyList = [...work.emailBody] // Copy array

  const requestDate = work.requestStartTime.toISOString().replace(/T.*/, '')

  let body = 'Test URL\n  ' +
          urlTests[testName].url +
          '\n\n' +
          work.emailBody.join('\n') +
          '\n\nLast summary plot:\n  ' +
          publicURL(testName, requestDate)

  body = body +
        '\n\nSummary file:\n  ' +
          config.app.publicHTML +
          encodeLogPath(trimAbsolutePath(results[L - 1].entryFile)) +
        '\n\nTest configuration\n  ' +
          config.app.publicHTML + 'log/' +
          encodeLogPath(testName) + '/settings.json'

  if (L > 1) { // More than one test performed.
    // Assumes file from previous day exists.
    body = body +
          '\n\nLast two response files:\n  ' +
          config.app.publicHTML +
          encodeLogPath(trimAbsolutePath(results[L - 1].workFile))
    body = body +
          '\n  ' +
          config.app.publicHTML +
          encodeLogPath(trimAbsolutePath(results[L - 2].workFile))
  } else {
    body = body +
          '\n\nLast response file:\n  ' +
          config.app.publicHTML +
          encodeLogPath(trimAbsolutePath(results[L - 1].workFile))
  }

  results[L - 1].testError = false
  if (fails > 0) {
    results[L - 1].testError = true
  }

  work.testFails = fails

  let sendFailEmail = false
  let sendPassEmail = false
  const s = (fails > 1) ? 's' + ' (' + fails + ')' : ''

  // Check standard conditions for sending email
  if (L === 1 && results[L - 1].testError) {
    sendFailEmail = true
  }
  if (L > 1) {
    if (!results[L - 1].testError && results[L - 2].testError) {
      sendPassEmail = true
    }
  }

  // Check conditions for not sending standard email
  const emailThreshold = urlTests[testName].emailThreshold
  if (L >= emailThreshold) {
    let n = 0
    for (let i = 0; i < emailThreshold; i++) {
      if (results[L - i - 1].testError) {
        n = n + 1
      } else {
        break
      }
    }
    if (n === emailThreshold) {
      sendFailEmail = true
    }
    if (n > 0 && n < emailThreshold) {
      let reason = testName
      reason += ': Not sending fail email b/c number of consecutive failures '
      reason += '(' + n + ') is less than ' + emailThreshold + '.'
      log(testName, reason)
      sendFailEmail = false
      work.emailNotSentReason = reason
    }
  }

  if (sendFailEmail) {
    // If last email was fail email, don't send another.
    sendFailEmail = urlTests[testName].lastEmail !== 'fail'
    if (sendFailEmail === true) {
      log(testName, 'Sending fail email.')
      urlTests[testName].lastEmail = 'fail'
    } else {
      let reason = testName + ': '
      reason += 'Not sending fail email b/c fail email was last email sent.'
      log(testName, reason)
      work.emailNotSentReason = reason
    }
  }

  if (sendPassEmail) {
    // Only send pass email if last email sent was about failure.
    sendPassEmail = urlTests[testName].lastEmail === 'fail'
    if (sendPassEmail === true) {
      log(testName, 'Sending pass email.')
      urlTests[testName].lastEmail = 'pass'
    } else {
      let reason = testName + ': '
      reason += 'Not sending pass email b/c fail email was not yet sent.'
      log(testName, reason)
      work.emailNotSentReason = reason
    }
  }

  if (sendFailEmail || sendPassEmail) {
    work.emailTo = urlTests[testName].emailAlertsTo
    work.emailBody = body
  } else {
    work.emailBody = null
  }

  // Put partial timestamp to in subject line to prevent email clients
  // from threading messages.
  const requestTime = work.requestStartTime.toISOString().substring(11, 23)

  if (sendFailEmail) {
    work.emailSubject = '❌ ' + testName + ' URLWatcher: Test Failure' + s + ' on '
    work.emailSubject += config.app.hostname + ' @ ' + requestTime
    email(work)
  }

  if (sendPassEmail) {
    work.emailSubject = '✅ ' + testName + ' URLWatcher: All Tests Passed on '
    work.emailSubject += config.app.hostname + ' @ ' + requestTime
    email(work)
  }

  log(testName, work.requestStartTime.toISOString() + ' Tested: ' + work.url)
  logMemory()
  report(testName)
}

// Misc functions

function dirList (dir, cb) {
  const fs = require('fs')
  fs.readdir(dir, (err, files) => {
    if (err) {
      log(null, err, 'error')
    }
    cb(err, files)
  })
}

function trimAbsolutePath (absolutePath) {
  return path.isAbsolute(absolutePath) ? path.relative(__dirname, absolutePath) : absolutePath
}

function withRelativePaths (result) {
  const copy = { ...result }
  for (const key of ['workDirectory', 'workFile', 'entryDirectory', 'entryFile',
    'emailDirectory', 'emailFile', 'lastPassBodyFile', 'lastFailBodyFile']) {
    if (typeof copy[key] === 'string') copy[key] = trimAbsolutePath(copy[key])
  }
  return copy
}

function writeResponseFile (work, testName) {
  // TODO: Should also do tests before creating or appending to entry file above.
  const inodeMin = 50000 // Change to percent?
  const diskMin = 10000000
  let inodeNums = [-1, -1]
  let inodeMsg = ''
  const notWin32 = process.platform !== 'win32'
  if (notWin32) {
    // TODO: Make async. Don't bother checking if last 10 checks were OK?
    // Better to catch out of disk space error and then report if issue is inode
    // or disk space?
    inodeNums = checkInodes(__dirname)
    inodeMsg = 'inodes Free: ' + inodeNums[1] + ' (min = ' + inodeMin + ')\n' +
               'inodes Tot.: ' + inodeNums[0] + '\n'
  }

  log(testName, 'Checking disk space')
  chkDskSpace(__dirname).then((diskSpace) => {
    // TODO: Don't bother checking if last 10 checks were OK?
    // Send only once per day
    // Send when fixed
    if (diskSpace.free < diskMin || (notWin32 && inodeNums[1] < inodeMin)) {
      if (app.lastEmail === false) {
        app.lastEmail = true
        log(testName, 'Sending low disk email', 'error')
        const title = 'URLWatcher low disk resources on ' + config.app.hostname + ' at ' + (new Date()).toISOString()
        const body = 'Disk Free:    ' + diskSpace.free + ' (min = ' + diskMin + ')\n' +
                   'Disk Size:    ' + diskSpace.size + '\n' +
                   inodeMsg +
                   'Will not write result file.'
        email(config.app.emailStatusTo, title, body)
      } else {
        log(testName, 'Not sending low disk email; already sent.')
      }
    } else {
      if (app.lastEmail === true) {
        app.lastEmail = false
        log(testName, 'Disk issue fixed')
        // TODO: Send email that problem fixed
      }

      if (!fs.existsSync(work.workDirectory)) {
        mkdirp.sync(work.workDirectory)
      }

      function prepLasts (work, condition) {
        const lastBodyFileKey = 'last' + condition + 'BodyFile'
        const lastBodyFileMD5Key = 'last' + condition + 'BodyFileMD5'

        const lastBodyFileMD5 = urlTests[testName][lastBodyFileMD5Key]
        if (lastBodyFileMD5 && lastBodyFileMD5 === work.bodyMD5) {
          work[lastBodyFileKey] = urlTests[testName][lastBodyFileKey]
          work[lastBodyFileMD5Key] = urlTests[testName][lastBodyFileMD5Key]
          log(testName, `${condition} body has not changed since last request. Not writing body to file.`)
        } else {
          const bodyFileName = work.workFile.replace('.json', '.body.json')
          urlTests[testName][lastBodyFileKey] = bodyFileName
          urlTests[testName][lastBodyFileMD5Key] = work.bodyMD5
          work[lastBodyFileKey] = bodyFileName
          work[lastBodyFileMD5Key] = work.bodyMD5
          log(testName, 'Writing body file: ' + bodyFileName)
          fs.writeFileSync(bodyFileName, work.body || '')
          log(testName, 'Wrote body file: ' + bodyFileName)
        }
        delete work.body
      }

      if (work.testError) {
        prepLasts(work, 'Fail')
      } else {
        prepLasts(work, 'Pass')
      }

      log(testName, "Writing '" + testName + "' work file: " + work.workFile)
      fs.writeFileSync(work.workFile, JSON.stringify(withRelativePaths(work), null, 2))
    }
  })
}

function readConfig (configFile, port) {
  // Read configuration file
  if (!fs.existsSync(configFile)) {
    // Allow app to start even if email configuration file not found.
    log(null, 'File ' + configFile + ' not found. Exiting.', 'error')
    process.exit(1)
  }

  const tmp = fs.readFileSync(configFile)
  const config = JSON.parse(tmp)
  const configuredPort = config.app.serverPort
  config.app.serverPort = port !== undefined ? port : (configuredPort == null ? defaultPort : configuredPort)
  output(`URLWatcher starting on port ${config.app.serverPort}`)
  log(null, 'Read ' + configFile)
  if (port !== undefined && configuredPort != null) {
    log(null, 'Port given on command line and in config file. Using command line value.', 'warning')
  }

  if (!config.app.emailMethod) {
    config.app.emailMethod = null
  }
  const emailMethods = [null, 'sendmail', 'nodemailer', 'spawn']
  if (!emailMethods.includes(config.app.emailMethod)) {
    log(null, 'readConfig(): config.app.emailMethod must be one of: ' + emailMethods.join(','), 'error')
    process.exit(1)
  }
  const checkInterval = config.app.urlTestsFileCheck
  if (checkInterval !== undefined &&
      (!Number.isInteger(checkInterval) || checkInterval < 0 || checkInterval > 2147483647)) {
    log(null, 'app.urlTestsFileCheck must be an integer from 0 to 2147483647 milliseconds (0 disables re-reading).', 'error')
    process.exit(1)
  }

  // Create log directory if it does not exist
  config.app.logDirectory = path.join(__dirname, config.app.logDirectory)
  if (!fs.existsSync(config.app.logDirectory)) {
    mkdirp.sync(config.app.logDirectory)
    log(null, 'Created log directory ' + config.app.logDirectory)
  }
  return config
}

async function readTestSource (source, remote) {
  log(null, 'Reading ' + source)
  let location = source
  let body
  if (remote) {
    if (!/^https?:\/\//i.test(source)) {
      throw new Error(`Unsupported test config URL "${source}"; use HTTP or HTTPS`)
    }
    const result = await new Promise((resolve, reject) => {
      request({ url: source, timeout: 10000 }, (error, response, body) => {
        if (error) return reject(new Error(`Could not fetch "${source}": ${error.message}`))
        if (response.statusCode !== 200) {
          return reject(new Error(`Could not fetch "${source}": HTTP ${response.statusCode}`))
        }
        resolve({ body, location: response.request.uri.href })
      })
    })
    body = result.body
    location = result.location
  } else {
    body = fs.readFileSync(source, 'utf8')
  }
  let data
  try {
    data = JSON.parse(body)
  } catch (error) {
    throw new Error(`Could not parse JSON in "${location}": ${error.message}`)
  }
  log(null, 'Read ' + location)
  return { data, location }
}

async function readTests () {
  const setting = config.app.urlTestsFile
  const sources = Array.isArray(setting) ? setting : [setting]
  if (sources.length === 0 || sources.some(source => typeof source !== 'string' || !source.trim())) {
    throw new Error('app.urlTestsFile must be a file path or HTTP(S) URL, or a non-empty array of them')
  }

  // TODO: Create JSON schema for test file and validate.
  // TODO: Make urlTests an array instead of an object.

  // Replace references to files with content of file.
  const urlTests = Object.create(null)
  const logKeys = new Set()
  const sourceFiles = new Map()
  for (const source of sources) {
    const remote = /^https?:\/\//i.test(source)
    const manifest = remote ? source : path.join(__dirname, source)
    const { data: definitions, location } = await readTestSource(manifest, remote)
    if (!definitions || typeof definitions !== 'object' || Array.isArray(definitions)) {
      throw new Error(`Expected an object of test categories in "${location}"`)
    }

    for (const [category, definition] of Object.entries(definitions)) {
      if (typeof definition === 'string') {
        const reference = remote ? new URL(definition, location).href : path.join(__dirname, definition)
        const { data: tests, location: testSource } = await readTestSource(reference, remote)
        addTests(category, tests, testSource, location)
      } else if (Array.isArray(definition)) {
        addTests(category, definition, location, location)
      } else {
        addTest(category, String(definition && definition.testName), definition, location)
      }
    }
  }

  for (const testName in urlTests) {
    const definition = urlTests[testName]
    const sourceFile = sourceFiles.get(testName)
    if (typeof definition.url !== 'string' || !definition.tests ||
        typeof definition.tests !== 'object' || Array.isArray(definition.tests)) {
      throw new Error(`Test "${testName}" needs a URL string and a tests object in "${sourceFile}"`)
    }
    // Remove documentation nodes
    delete urlTests[testName].__comment
    delete urlTests[testName].tests.__comment

    urlTests[testName].emailThreshold = urlTests[testName].emailThreshold || 1

    const recipient = definition.emailAlertsTo
    if ((recipient != null && typeof recipient !== 'string') ||
        (definition.emailAlerts && (!recipient || recipient === '!!!!'))) {
      throw new Error(`Test "${testName}": emailAlertsTo is missing or invalid in "${sourceFile}"`)
    }
  }

  return { definitions: urlTests, sourceFiles }

  function addTests (category, tests, testSource, manifest) {
    if (!Array.isArray(tests)) {
      throw new Error(`Expected an array of tests in "${testSource}" (referenced by "${manifest}")`)
    }
    let k = 1
    for (const test of tests) {
      addTest(category, String(test && test.testName !== undefined ? test.testName : k++), test, testSource)
    }
  }

  function addTest (category, testName, definition, sourceFile) {
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
      throw new Error(`Expected a test object for category "${category}" in "${sourceFile}"`)
    }
    const key = testKey(category, testName)
    const logKey = key.toLowerCase()
    if (logKeys.has(logKey)) {
      throw new Error(`Conflicting URLWatcher log path for category "${category}", test "${testName}" in "${sourceFile}"`)
    }
    logKeys.add(logKey)
    sourceFiles.set(key, sourceFile)
    urlTests[key] = { ...definition, category, testName }
  }
}

function testKey (category, testName) {
  function segment (name) {
    if (!name || name === '.' || name === '..') {
      throw new Error(`Invalid URLWatcher name: ${JSON.stringify(name)}`)
    }
    return encodeURIComponent(name)
  }

  return `${segment(category)}/${segment(testName)}`
}

function encodeLogPath (file) {
  // Escape literal percent signs in the on-disk names for HTTP links.
  return file.split('/').map(encodeURIComponent).join('/')
}

function logMemory (firstCall) {
  const ISOString = (new Date()).toISOString()
  const YMD = ISOString.substr(0, 10)
  const logDir = config.app.logDirectory + '/_memory/'
  if (!fs.existsSync(logDir)) {
    mkdirp.sync(logDir)
  }
  const fileName = config.app.logDirectory + '/_memory/urlwatcher-memory-' + YMD + '.txt'

  const usage = process.memoryUsage()

  usage.urlTests = JSON.stringify(urlTests).length

  let logStr = ISOString
  for (const value of Object.values(usage)) {
    logStr = logStr + ',' + value
  }

  if (!fs.existsSync(fileName)) {
    logStr = 'time,' + Object.keys(usage).join(',') + '\n' + logStr
    fs.writeFileSync(fileName, logStr + '\n')
  } else {
    fs.appendFileSync(fileName, logStr + '\n')
  }
  log(null, 'memory: ' + logStr)
}

function publicURL (id, date) {
  if (typeof (date) !== 'string') {
    date = date.toISOString()
  }

  const { category, testName } = urlTests[id]
  return `${config.app.publicHTML}#date=${date.substring(0, 10)}` +
    `&category=${encodeURIComponent(category)}&test=${encodeURIComponent(testName)}`
}

function computeDirNames (testName, work) {
  const timeStamp = new Date(work.requestStartTime).toISOString().replace(/Z/g, '')
  work.workDirectory = config.app.logDirectory + '/' + testName + '/requests'
  work.workFile = work.workDirectory + '/' + timeStamp + '.json'

  const ymd = new Date(work.requestStartTime).toISOString().replace(/T.*/, '')
  work.entryDirectory = config.app.logDirectory + '/' + testName + '/log'
  work.entryFile = work.entryDirectory + '/' + ymd + '.csv'

  work.emailDirectory = config.app.logDirectory + '/' + testName + '/emails'
  work.emailFile = work.emailDirectory + '/' + timeStamp + '.txt'
}

function maskEmailAddress (addr) {
  if (!addr) return ''
  addr = addr.split(',')
  for (let i = 0; i < addr.length; i++) {
    // username@host => us...@host
    const tmp = addr[i].split('@')
    const uname = tmp[0]
    const host = tmp[1]
    addr[i] = uname[0] + uname[1] + '...@' + host
  }
  return addr.join(',')
}

function emailPrint (testName, to, subject, text) {
  text = text || subject || ''
  let email = 'To: ' + maskEmailAddress(to) + '\n'
  email += 'Subject: ' + subject + '\n'
  email += 'Body:\n' + '  ' + text.replace(/\n/g, '\n  ')
  log(testName, 'Email to be sent:\n\n' +
    '--------------------------------------------------------\n' +
    email +
    '\n--------------------------------------------------------\n')
  return email
}

function email (to, subject, text, cb) {
  let testName = null

  if (typeof (to) !== 'object') {
    // TODO: Write to file
    emailPrint(null, to, subject, text)
  } else {
    // TODO: Handle email send failure.
    const work = to
    cb = subject
    to = work.emailTo
    testName = work.testName
    subject = work.emailSubject
    text = work.emailBody || work.emailSubject || ''
    const emailContent = emailPrint(null, to, subject, text)

    if (!fs.existsSync(work.emailDirectory)) {
      mkdirp.sync(work.emailDirectory)
    }
    logMemory()
    log(testName, 'Writing ' + work.emailFile)
    fs.writeFileSync(work.emailFile, emailContent)
    logMemory()
  }

  if (!config.app.emailMethod) {
    log(testName, 'config.app.emailMethod not specified. Not sending email.')
    if (cb) {
      cb()
    }
    return
  }

  text = text.replace(/\n/g, '<br/>').replace(/ /g, '&nbsp;')

  if (to === '!!!!' || to === '') {
    if (to === '!!!!') {
      const setting = testName === null ? 'app.emailStatusTo' : 'emailAlertsTo'
      const source = testName === null ? argv.conf : testSourceFiles.get(testName)
      log(testName, `Invalid email address of ${to} for ${setting} in config file "${source}". Not sending alerts for this test.`, 'warning')
    } else {
      log(testName, 'No to address')
    }
    if (cb) {
      cb()
    }
    return
  }

  let completed = false
  let child
  const timer = setTimeout(() => {
    log(testName, `Timed out waiting for ${config.app.emailMethod} email after ${emailTimeoutMs} ms.`, 'error')
    if (child) child.kill()
    complete()
  }, emailTimeoutMs)

  function complete () {
    if (completed) return
    completed = true
    clearTimeout(timer)
    if (cb) cb()
  }

  if (config.app.emailMethod === 'spawn') {
    const { spawn } = require('child_process')

    const clSend = path.join(__dirname, '/test/email/sendmail.js')
    const clArgs = [clSend, to, config.spawn.from, subject, text]
    log(testName, `Spawning ${process.execPath} ${clSend} ${to} ${config.spawn.from} ${subject} ${text}`)
    child = spawn(process.execPath, clArgs)
    child.on('error', (err) => {
      log(testName, `Could not start email process: ${err.message}`, 'error')
      complete()
    })

    child.stderr.on('data', (data) => {
      log(testName, `spawn stderr:\n  ${data}`, 'error')
    })

    child.on('close', (code, signal) => {
      log(testName, `spawn exited with ${signal ? 'signal ' + signal : 'code ' + code}`, code === 0 ? undefined : 'error')
      complete()
    })
  }

  if (config.app.emailMethod === 'sendmail') {
    sendmail({
      from: config.sendmail.from,
      to,
      subject,
      html: text
    }, function (err, reply) {
      if (err) {
        log(testName, `sendmail failed: ${err.stack || err}`, 'error')
      } else {
        log(testName, `Email sent. Reply: ${reply}`)
      }
      complete()
    })
  }

  if (config.app.emailMethod === 'nodemailer') {
    const transporter = nodemailer.createTransport({
      host: config.nodemailer.host,
      port: config.nodemailer.port,
      ssl: true,
      connectionTimeout: emailTimeoutMs,
      greetingTimeout: emailTimeoutMs,
      socketTimeout: emailTimeoutMs,
      auth: {
        user: config.nodemailer.user,
        pass: config.nodemailer.password
      }
    })

    const mailOptions = {
      from: config.nodemailer.from,
      to,
      subject,
      html: text
    }

    transporter.sendMail(mailOptions, function (err) {
      if (err) {
        log(testName, `nodemailer failed: ${err.stack || err}`, 'error')
      }
      complete()
    })
  }
}

function shutdown () {
  log(null, 'Shutdown called.')
  if (shutdown.called === true) {
    return
  }
  if (!shutdown.called) {
    shutdown.called = true
  }
  if (config.app.emailStatus) {
    log(null, 'Sending stop email and waiting for it to complete before exiting.')
    const subj = 'URLWatcher stopped on ' +
            config.app.hostname +
            ' at ' +
            (new Date()).toISOString()

    email(config.app.emailStatusTo, subj, '', () => { process.exit(0) })
  } else {
    log(null, 'Not sending stop message b/c emailStatus = false.')
    process.exit(0)
  }
}

function checkInodes (dir) {
  const stdout = require('child_process').execSync('df -iPk ' + dir).toString()
  // Based on
  // https://github.com/adriano-di-giovanni/node-df/blob/master/lib/parse.js
  const cols = stdout
    .trim()
    .split(/\r|\n|\r\n/) // split into rows
    .slice(1) // strip column headers away
    .map(function (row) {
      const columns = row
        .replace(/\s+(\d+)/g, '\t$1')
        .replace(/\s+\//g, '\t/')
        .split(/\t/)
      return columns
    })
  return [parseInt(cols[0][1]), parseInt(cols[0][3])]
}

function log (testName, msg, etype) {
  if (argv.debug === false && !['error', 'warning'].includes(etype)) {
    return
  }

  let msgo = (new Date()).toISOString() + ' '
  if (testName) {
    msgo = msgo + `[${testName}] `
  }

  // https://stackoverflow.com/a/37081135
  const e = new Error()
  const stack = e.stack.toString().split(/\r\n|\n/)
  const line = stack[2].replace(/.*\//, '').replace(/:(.*):.*/, ':$1')
  msg = trimAbsolutePath(msg instanceof Error ? (msg.stack || msg.message) : String(msg))
  if (etype === 'error') {
    output(msgo + line + ' ' + clc.red(msg), true)
  } else if (etype === 'warning') {
    output(msgo + line + ' ' + clc.yellow(msg))
  } else {
    output(msgo + line + ' ' + msg)
  }
}

function round (t) {
  return Math.round(10 * t) / 10
}

function exceptions (config) {
  process.on('exit', function () {
    log(null, "process.on('exit') called.")
    shutdown()
  })
  process.on('SIGINT', function () {
    if (shutdown.called) {
      log(null, 'Shutdown is still waiting for the stop email; Ctrl+C does not interrupt it.', 'warning')
      return
    }
    log(null, "process.on('SIGINT') called.")
    shutdown()
  })
  process.on('uncaughtException', function (err) {
    log(null, 'Uncaught exception: ', 'error')
    log(null, err.stack, 'error')
    if (config.app.emailStatus && err.message !== exceptions.lastMessage) {
      const ds = (new Date()).toISOString()
      const emsg = 'URLWatcher exception on ' + config.app.hostname + ' at ' + ds
      email(config.app.emailStatusTo, emsg, err.stack)
      log(null, 'Sent email to ' + config.app.emailStatusTo, 'error')
    } else {
      log(null, 'Not sending email b/c emailStatus = false.', 'error')
    }
    if (!exceptions.lastError) {
      exceptions.lastMessage = err.message
    }
  })
}
