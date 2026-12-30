let URLWatcher = 
  {
    'lastClicked': '',
    'settings': {},
    'plots':
      [
        {
          'id': 'plot0',
          'paramID': 'fails',
          'paramName': '# of test failures',
          'paramUnits': ''
        },
        {
          'id': 'plot1',
          'paramID': 'ttfb',
          'paramName': 'Time to First Byte',
          'paramUnits': 'ms'
        }
      ],
    plotly: {
      options: {
        "displayModeBar": false,
        "doubleClick": 'reset' // false, 'reset', 'autosize', or 'reset+autosize'
      },
      trace: {
        good: {
          type: "bar",
          marker: {
            color: 'black', 
            line: {
              color: 'black', 
              width: 2, 
              color: 'black'
            }
          }
        },
        bad: {
          type: "bar",
          marker: {
            color: 'red', 
            line: {
              color: 'red', 
              width: 2, 
              color: 'red'
            }
          }
        },
        nosample: {
          type: "bar",
          marker: {
            color: 'blue', 
            line: {
              color: 'blue', 
              width: 2, 
              color: 'blue'
            }
          }
        }
      },
      layout: {
        barmode: 'overlay',
        font: {family: 'Times', size: 16},
        hovermode: 'closest',
        hoverdistance: 1,
        showlegend: true,
        hoverlabel: {namelength: 100},
        legend: {
          "x": 0,
          "y": 1,
          bgcolor: 'rgba(255,255,255,0.9)',
          "orientation": "h"
        },
        autosize: true,
        hovermode: true,
        xaxis: {
          // To use tickformat, also need to set format for tick stops for different zoom levels
          // https://plot.ly/python/tick-formatting/#tickformatstops-to-customize-for-different-zoom-levels
          // See https://github.com/plotly/plotly.js/blob/master/src/plots/cartesian/axes.js#L1051
          //'tickformat': '%H:%M:%S\n%Y-%m-%d',
          showline: true, // bottom line
          visible: true,
          showticklabels: true,
          mirror: true, // show top line
          showgrid: true,
          linecolor: 'black',
        },
        yaxis: {
          zeroline: false,
          linecolor: 'black',
          mirror: true
        },
        margin: {
          l: 50,
          r: 20,
          b: 50,
          t: 10,
          pad: 0
        },
        paper_bgcolor: '#ffffff',
        plot_bgcolor: '#ffffff'
      }
    }
  }

// Keep numeric offsets from older dashboard links usable.
const legacyTimezones = {
  '-720': 'Etc/GMT+12', '-660': 'Pacific/Pago_Pago', '-600': 'Pacific/Honolulu',
  '-570': 'Pacific/Marquesas', '-540': 'America/Anchorage', '-480': 'America/Los_Angeles',
  '-420': 'America/Denver', '-360': 'America/Chicago', '-300': 'America/New_York',
  '-240': 'America/Halifax', '-210': 'America/St_Johns', '-180': 'America/Argentina/Buenos_Aires',
  '-120': 'Atlantic/South_Georgia', '-60': 'Atlantic/Cape_Verde', '0': 'UTC',
  '60': 'Europe/Paris', '120': 'Europe/Athens', '180': 'Asia/Riyadh',
  '210': 'Asia/Tehran', '240': 'Asia/Dubai', '270': 'Asia/Kabul',
  '300': 'Asia/Karachi', '330': 'Asia/Kolkata', '345': 'Asia/Kathmandu',
  '360': 'Asia/Dhaka', '390': 'Asia/Yangon', '420': 'Asia/Bangkok',
  '480': 'Asia/Shanghai', '525': 'Australia/Eucla', '540': 'Asia/Tokyo',
  '570': 'Australia/Adelaide', '600': 'Australia/Sydney', '630': 'Australia/Lord_Howe',
  '660': 'Pacific/Guadalcanal', '720': 'Pacific/Auckland', '765': 'Pacific/Chatham',
  '780': 'Pacific/Tongatapu', '840': 'Pacific/Kiritimati'
};
const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const timezones = new Map();
for (const zone of [...Object.values(legacyTimezones), localTimezone]) {
  const canonical = Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
  if (!timezones.has(canonical)) timezones.set(canonical, zone);
}

function selectedTimezone() {
  const value = getHashValue('timezone');
  const zone = Object.prototype.hasOwnProperty.call(legacyTimezones, value) ? legacyTimezones[value] : value;
  if (zone) {
    try {
      const canonical = Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
      if (timezones.has(canonical)) return timezones.get(canonical);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      if (zone !== 'local') console.warn(`Unknown time zone: ${zone}`);
    }
  }
  return timezones.get(localTimezone) || localTimezone;
}

function timezoneOffset(formatter, date) {
  const { year, month, day, hour, minute, second } = Object.fromEntries(
    formatter.formatToParts(date).map(({ type, value }) => [type, Number(value)])
  );
  const wallTime = Date.UTC(year, month - 1, day, hour, minute, second, date.getUTCMilliseconds());
  return (wallTime - date.getTime()) / 60000;
}

function timezoneFormatter(timeZone) {
  return new Intl.DateTimeFormat('en', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric'
  });
}

function formatUTCOffset(minutes) {
  const absolute = Math.floor(Math.abs(minutes));
  const hours = String(Math.floor(absolute / 60)).padStart(2, '0');
  const remainder = String(absolute % 60).padStart(2, '0');
  return `UTC ${minutes < 0 ? '-' : '+'}${hours}:${remainder}`;
}

$(document).ready(() => {

  // Processing starts by downloading tests. When download complete,
  // hashchange is triggered, which calls hashchange(). 
  // hashchange() is the main management function.

  $("#help").click(function () {$("#info").show()});
  $("#info").hover(() => {}, function () {$(this).hide()});

  $(window).on('resize', () => {
    console.log("main(): Window size change.");
    plot.setCanvasWH();
  });

  // Drop-down change events
  ['date','test','category','timezone'].forEach(function (item) {
    $('#' + item + 'Dropdown').change(function(evt) {
      let val = $(this).val();
      console.log("#" + item + "Dropdown.change(): Changed to " + val);
      if (evt.originalEvent) {
        console.log("#" + item + "Dropdown.change(): Calling setHashValue()");
        setHashValue(item, val);
      } else {
        console.log("#" + item + "Dropdown.change(): Not updating hash "
                  + " because event not triggered by user interaction.");
      }
    });
  })

  const now = new Date();
  const options = [...timezones.values()].map(value => ({ value, minutes: timezoneOffset(timezoneFormatter(value), now) }));
  options.sort((a, b) => a.minutes - b.minutes || a.value.localeCompare(b.value));
  for (const { value, minutes } of options) {
    const label = `${formatUTCOffset(minutes)} - ${value.replace(/_/g, ' ')}`;
    $('#timezoneDropdown').append($('<option></option>').val(value).text(label));
  }
  $('#timezoneDropdown').val(selectedTimezone());

  $('#previousDay, #nextDay').click(function () {
    setHashValue('date', $(this).attr('data-date'));
  });

  // hashchange() is the main app initialization and update function
  $(window).on('hashchange', hashchange)

  // Start processing
  getJSON('log/tests.json',
    (testsJSON) => {
      URLWatcher['categories'] = testsJSON;
      console.log(URLWatcher['categories']);
      console.log("main(): Test list loaded. Triggering hashchange.");
      $(window).trigger('hashchange');
  });

});

// Similar to console.time(), but more flexibiity in log messages.
function timeit(start, stop) {
  if (timeit[start]) {
    if (arguments.length == 1) {
      console.error(
        "Error: timeit() may have been started"
        + " more than once with same start message of "
        + start);
      return;
    }
    let t = new Date().getTime() - timeit[start];
    console.log(stop.replace("{}",t + " ms"));
    delete timeit[start];
  } else {
    timeit[start] = new Date().getTime();
    console.log(start);
  }
}

// Layout function
function viewportWH() {
  // TODO: Reference where this came from.
  $.scrollbarWidth=function(){var a,b,c;if(c===undefined){
    a=$('<div style="width:50px;height:50px;overflow:auto"><div/></div>').appendTo('body');
    b=a.children();c=b.innerWidth()-b.height(99).innerWidth();a.remove()}return c
  };
  // Based on https://stackoverflow.com/a/22266547/1491619
  // See also https://stackoverflow.com/a/8794370/1491619
  var w = Math.max(document.documentElement.clientWidth, window.innerWidth || 0);
  var h = Math.min(document.documentElement.clientHeight, window.innerHeight || 0);
  w = window.innerWidth - $.scrollbarWidth() - 1;
  h = window.innerHeight - $.scrollbarWidth() - 1;
  return {width: w, height: h}
}

// Main application control function
function hashchange(evt) {

  // Note that we can't catch case where user modifies hash, but then
  // hits enter after changing to original value. This will always result
  // in a page reload.

  if (hashchange.block) {
    // Before this function triggers a hash change, it
    // sets hashchange.selfTrigger = true. This prevents
    // that hash change from causing recursive hashchanges.
    hashchange.selfTrigger = false;
    return;
  }

  console.log('hashchange(): window.hashchange event: Hash changed.');
  console.log('hashchange(): evt.originalEvent = ' 
          + (evt.originalEvent ? true : false))
  console.log('hashchange(): evt.isTrigger = ' 
          + (evt.isTrigger ? true : false))
  console.log(evt);

  let categorySelected = getHashValue('category');
  let category = categorySelected;
  if (!categorySelected || !(categorySelected in URLWatcher['categories'])) {
    console.log("hashchange(): '" + categorySelected + "' not given or not valid.");
    category = Object.keys(URLWatcher['categories'])[0];
  }

  let testSelected = getHashValue('test');
  let categories = Object.keys(URLWatcher['categories']);
  let tests = URLWatcher['categories'][category];
  let test = testSelected;
  console.log('hashchange(): categorySelected = ' + categorySelected);
  console.log('hashchange(): testSelected = ' + testSelected);
  if (!testSelected || !tests.includes(testSelected)) {
    tests = URLWatcher['categories'][category];
    test = URLWatcher['categories'][category][0];
  }

  $('#categoryDropdown').empty();
  categories.forEach(function(item, i) {
    $('#categoryDropdown').append($('<option></option>').val(item).text(item));
  })

  $('#testDropdown').empty();
  tests.forEach(function(item, i) {
    $('#testDropdown').append($('<option></option>').val(item).text(item));
  })

  hashchange.selfTrigger = true;
  setHashValue('category', category);
  setHashValue('test', test);

  $("#categoryDropdown").val(category);
  $("#testDropdown").val(test);

  const statusURL = "status?category=" + encodeURIComponent(category);
  $("#categoryJSON").attr("href", statusURL);
  $("#testJSON").attr("href", statusURL + "&test=" + encodeURIComponent(test));
  $("#statusJSON").prop("hidden", false);

  const testLabel = category + "/" + test;
  test = [category, test].map(name => encodeURIComponent(encodeURIComponent(name))).join("/");

  // Get available dates for selected test
  $('#previousDay, #nextDay').prop('disabled', true);
  getDates(test, function(dates) {

    let date = getHashValue("date");
    if (date) {
      if (dates.indexOf(date) == -1) {
        console.log("getDates().cb(): "
              + date 
              + " is not in list of available tests: " 
              + dates.join(",") + ".");
        alert('Invalid date or no data available. Resetting to default date.')
        setHashValue('date', dates[0]);
        return;
      }
    } else {
      console.log('getDates().cb(): No date in hash. Setting to first test in list.');
      date = dates[0];
    }

    hashchange.selfTrigger = true;
    setHashValue('date', date);

    // Set date value in dropdown
    $("#dateDropdown").val(date);
    const index = dates.indexOf(date);
    $('#previousDay').attr('data-date', dates[index + 1] || '').prop('disabled', index + 1 >= dates.length);
    $('#nextDay').attr('data-date', dates[index - 1] || '').prop('disabled', index <= 0);

    $("#timezoneDropdown").val(selectedTimezone());

    // Compute data file name
    let logFile = "log/" + test + "/log/" + date + ".csv";

    // Set tab/window title
    document.title = "URLWatch: " + testLabel;

    // Set and show log directory link
    $('#logDirectory').attr("href", "log/" + test + "/").show();

    // Set and show test settings file 
    $('#testSettings').attr("href", "log/" + test + "/settings.json").show();

    let testSettingsMsg = "getDates.cb(): Getting test settings"; 
    timeit(testSettingsMsg);
    getJSON('log/' + test + '/settings.json', function (data) {
      $('#testURL').attr('href',data['url']);
      timeit(testSettingsMsg, testSettingsMsg.replace('settings','too {}'));
      URLWatcher['settings'][test] = data;
      plot(logFile, test);

        // Reload every updateInterval/1000 seconds
        let updateInterval = 60000;
        if (hashchange.interval) {
        clearInterval(hashchange.interval);
        }

        var lastDate = "";
        hashchange.interval = setInterval(() => {
        // If date changes, change plot to show current data
        let nowDate = new Date().toISOString();
        nowDate = nowDate.substr(0,10);
        if (lastDate !== nowDate) {
          setHashValue('date', nowDate);
        }
        lastDate = nowDate;
        $.ajax({type: "HEAD", async: true, url: logFile})
          .done(function(message,text,jqXHR){
            console.log("---------------------");
            console.log(jqXHR.getResponseHeader('last-modified'));
            if ("logLastModified" in hashchange && logFile in hashchange.logLastModified) {
            last = hashchange.logLastModified[logFile];
            now = jqXHR.getResponseHeader('last-modified');
            hashchange.logLastModified[logFile] = now;
            if (now !== last) {
                console.log("Log file " + logFile + " has changed. Plotting.");
                plot(logFile, test);
            } else {
                console.log("Log file " + logFile + " has not changed since " + last);
            }
            } else {
            hashchange.logLastModified = {} 
            hashchange.logLastModified[logFile] = jqXHR.getResponseHeader('last-modified');
            plot(logFile, test);
            }
            console.log("---------------------");
        });
        }, updateInterval);
    });
  });
}

// location.hash functions
function setHashValue(key, val) {
  console.log("setHashValue(): Setting hash key '" + key + "' to '" + val + "'");
  let obj = getHash();
  obj[key] = val;
  setHash(obj);
}

function setHash(obj) {
  let hasho = window.location.hash;
  console.log("setHash(): Setting hash to ");
  console.log(obj);
  let hash = "#";
  let sep = "";
  for (let key in obj) {
    hash = hash + sep + encodeURIComponent(key) + "=" + encodeURIComponent(obj[key]);
    if (sep === "") {
      sep = "&";
    }
  }
  if (hash === hasho) {
    console.log("setHash(): New hash value equals old.");
  } else {
    console.log("setHash(): Setting hash to " + hash);
    window.location.hash = hash;
  }
}

function getHashValue(key) {
  // https://github.com/allmarkedup/purl
  let obj = getHash();
  if (!obj) {
    return undefined;
  } else {
    return obj[key];
  }
}

function getHash() {
  return Object.fromEntries(new URLSearchParams(window.location.hash.slice(1)));
}

// AJAX JSON fetch
function getJSON(file, cb) {
  console.log("getJSON(): Getting " + file);
  let req = new XMLHttpRequest();
  req.onreadystatechange = function() {
    if (req.readyState === 4) {
      if (req.status === 200) {
        var data = JSON.parse(req.responseText);
        if (cb) {
          console.log("getJSON(): Got " + file);
          cb(data);
        }
      }
    }
  };
  req.open('GET', file);
  req.send(); 
}

// Download available dates for test
function getDates(test, cb) {
  ///URLWatcher['dropdowns'][test] = {}
  $('#dateDropdown').html('');
  getJSON('log/' + test + '/log/files.json', 
    function (data) {
      console.log(data)
      let files = [];
      // Set drop-down values.
      $.each(data.sort().reverse(), function (i, p) {
        let file = p.replace(".csv", "");
        files.push(file);
        $('#dateDropdown').append($('<option></option>').val(file).html(file));
      });
      //console.log(URLWatcher['dropdowns'])
      $('#dateDropdown').show();
      cb(files);
  });
}
