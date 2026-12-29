import test from 'ava';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { harFromMessages, harFromMessagesAsync } from '../index.js';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PERFLOGSPATH = path.resolve(__dirname, 'perflogs');

/**
 * Validate that, for each tcp connection, the previous request is fully completed before then next starts.
 */
function validateConnectionOverlap(t, entries) {
  const entriesByConnection = entries
    .filter(
      entry => !['h3', 'h2', 'spdy/3.1'].includes(entry.response.httpVersion)
    )
    .filter(entry => !(entry.cache || {}).beforeRequest)
    .reduce((entries, entry) => {
      const e = entries.get(entry.connection) || [];
      e.push(entry);
      entries.set(entry.connection, e);
      return entries;
    }, new Map());
  for (const [connection, entries] of entriesByConnection.entries()) {
    let previousEntry = entries.shift();
    for (let entry of entries) {
      const previousEnd =
        previousEntry._requestTime + previousEntry.time / 1000;
      const timings = entry.timings;
      t.true(
        entry._requestTime + Math.max(0, timings.blocked) / 1000 > previousEnd,
        `Two entries too close on connection ${connection}`
      );
      previousEntry = entry;
    }
  }
}

function perflog(filename) {
  return path.resolve(PERFLOGSPATH, filename);
}
function perflogs() {
  return fs
    .readdir(PERFLOGSPATH)
    .then(dirListing =>
      dirListing.filter(filename => path.extname(filename) === '.json')
    );
}

function parsePerflog(perflogPath, options) {
  return fs.readFile(perflogPath, { encoding: 'utf8' }).then(data => {
    const log = JSON.parse(data);
    const har = harFromMessages(log, options);
    return har;
  });
}

function sortedByRequestTime(entries) {
  return entries.sort((e1, e2) => e1._requestTime - e2._requestTime);
}

function testAllHARs(t, options) {
  return perflogs().then(filenames => {
    const promises = filenames.map(filename => {
      return parsePerflog(perflog(filename), options)
        .then(har => {
          t.deepEqual(sortedByRequestTime(har.log.entries), har.log.entries);
          validateConnectionOverlap(t, har.log.entries);
        })
        .catch(error => {
          t.log(`Failed to generate valid HAR from ${filename}`);
          throw error;
        });
    });
    return Promise.all(promises);
  });
}

test('Generates valid HARs', t => {
  return testAllHARs(t);
});

test('Generates valid HARs including cached entries', t => {
  return testAllHARs(t, { includeResourcesFromDiskCache: true });
});

test('zdnet', t => {
  const perflogPath = perflog('www.zdnet.com.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      t.is(log.pages.length, 1);
      return log;
    })
    .then(log => {
      t.is(log.entries.length, 343);
      return log;
    });
});

test('ryan', t => {
  const perflogPath = perflog('ryan.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      t.is(log.pages.length, 1);
      return log;
    });
});

test('chrome66', t => {
  const perflogPath = perflog('www.sitepeed.io.chrome66.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      t.is(log.entries.length, 9);
      return log;
    });
});

test('Parses IPv6 address', t => {
  const perflogPath = perflog('www.google.ru.json');
  return parsePerflog(perflogPath).then(har =>
    t.is(har.log.entries[0].serverIPAddress, '2a00:1450:400f:80a::2003')
  );
});

test('Lifts CDP renderBlockingBehavior onto entries as `_renderBlocking`', t => {
  // Minimal synthetic CDP stream: one render-blocking document + one
  // non-blocking subresource. The renderer in waterfall-tools matches
  // `_renderBlocking === 'blocking'` (lowercase) to draw the orange ⊗
  // marker, so we assert the casing here too.
  const frameId = 'F1';
  const baseMessages = (
    requestId,
    url,
    renderBlockingBehavior,
    requestFrameId = frameId
  ) => [
    {
      method: 'Network.requestWillBeSent',
      params: {
        requestId,
        frameId: requestFrameId,
        loaderId: 'L1',
        documentURL: 'https://example.com/',
        request: {
          url,
          method: 'GET',
          headers: {},
          initialPriority: 'High'
        },
        timestamp: 1,
        wallTime: 1_700_000_000,
        initiator: { type: 'other' },
        type: requestId === '1' ? 'Document' : 'Script',
        ...(renderBlockingBehavior ? { renderBlockingBehavior } : {})
      }
    },
    {
      method: 'Network.responseReceived',
      params: {
        requestId,
        frameId,
        loaderId: 'L1',
        timestamp: 2,
        type: requestId === '1' ? 'Document' : 'Script',
        response: {
          url,
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'text/html' },
          mimeType: 'text/html',
          fromDiskCache: false,
          fromServiceWorker: false,
          encodedDataLength: 100,
          protocol: 'http/1.1',
          connectionId: 1,
          remoteIPAddress: '127.0.0.1',
          timing: {
            requestTime: 1,
            sendStart: 0,
            sendEnd: 1,
            receiveHeadersEnd: 2
          }
        }
      }
    },
    {
      method: 'Network.loadingFinished',
      params: { requestId, timestamp: 3, encodedDataLength: 100 }
    }
  ];
  const messages = [
    {
      method: 'Page.frameStartedLoading',
      params: { frameId }
    },
    ...baseMessages('1', 'https://example.com/', 'Blocking'),
    ...baseMessages('2', 'https://example.com/app.js', 'NonBlocking'),
    {
      method: 'Page.frameAttached',
      params: { frameId: 'F2', parentFrameId: frameId }
    },
    ...baseMessages('3', 'https://ads.example.org/ad.js', 'Blocking', 'F2')
  ];
  const har = harFromMessages(messages);
  const byUrl = Object.fromEntries(
    har.log.entries.map(e => [e.request.url, e])
  );
  t.is(byUrl['https://example.com/']._renderBlocking, 'blocking');
  t.is(byUrl['https://example.com/app.js']._renderBlocking, 'nonblocking');
  // A request in an iframe does not block the render of the page
  t.false('_renderBlocking' in byUrl['https://ads.example.org/ad.js']);
});

test('Omits `_renderBlocking` when CDP did not report it', t => {
  // Older Chrome builds don't emit renderBlockingBehavior at all — make sure
  // we don't materialise the field as `undefined` or an empty string in
  // that case. Absent input → absent output.
  const messages = [
    { method: 'Page.frameStartedLoading', params: { frameId: 'F1' } },
    {
      method: 'Network.requestWillBeSent',
      params: {
        requestId: '1',
        frameId: 'F1',
        loaderId: 'L1',
        documentURL: 'https://example.com/',
        request: {
          url: 'https://example.com/',
          method: 'GET',
          headers: {},
          initialPriority: 'High'
        },
        timestamp: 1,
        wallTime: 1_700_000_000,
        initiator: { type: 'other' },
        type: 'Document'
      }
    },
    {
      method: 'Network.responseReceived',
      params: {
        requestId: '1',
        frameId: 'F1',
        loaderId: 'L1',
        timestamp: 2,
        type: 'Document',
        response: {
          url: 'https://example.com/',
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'text/html' },
          mimeType: 'text/html',
          fromDiskCache: false,
          fromServiceWorker: false,
          encodedDataLength: 100,
          protocol: 'http/1.1',
          connectionId: 1,
          remoteIPAddress: '127.0.0.1',
          timing: {
            requestTime: 1,
            sendStart: 0,
            sendEnd: 1,
            receiveHeadersEnd: 2
          }
        }
      }
    },
    {
      method: 'Network.loadingFinished',
      params: { requestId: '1', timestamp: 3, encodedDataLength: 100 }
    }
  ];
  const har = harFromMessages(messages);
  t.false('_renderBlocking' in har.log.entries[0]);
});

test('Lifts `_renderBlocking` from a real Chrome perflog', t => {
  // Regression guard against the field-name typo this test file was first
  // shipped with (`renderBlockingStatus` vs. the real CDP field
  // `renderBlockingBehavior`). The synthetic tests above can't catch that
  // class of mistake — they'd silently pass against either spelling
  // because they author the input alongside the assertion. A real Chrome
  // perflog can.
  const perflogPath = perflog('soft-navigation-github-issues.json');
  return parsePerflog(perflogPath).then(har => {
    const values = new Set(
      har.log.entries.map(e => e._renderBlocking).filter(v => v !== undefined)
    );
    t.true(values.has('nonblocking'));
    t.true(values.has('nonblockingdynamic'));
  });
});

test('Forwards the resource type value', t => {
  const perflogPath = perflog('www.google.ru.json');
  const expected = {
    document: 1,
    image: 27,
    other: 4,
    script: 8,
    xhr: 1
  };
  return parsePerflog(perflogPath).then(har => {
    const collected = har.log.entries.map(x => x._resourceType);
    t.true(
      Object.entries(expected).every(
        ([key, value]) => collected.filter(x => x == key).length == value
      )
    );
  });
});

test('navigatedWithinDocument', t => {
  const perflogPath = perflog('navigatedWithinDocument.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      t.is(log.entries.length, 1);
      return log;
    });
});

test('Generates multiple pages', t => {
  const perflogPath = perflog('www.wikipedia.org.json');
  return parsePerflog(perflogPath).then(har => {
    t.is(har.log.pages.length, 2);
    return har;
  });
});

test('Skips empty pages', t => {
  const perflogPath = perflog('www.wikipedia.org-empty.json');
  return parsePerflog(perflogPath).then(har => {
    t.is(har.log.pages.length, 1);
    return har;
  });
});

test('Click on link in Chrome should create new page', t => {
  const perflogPath = perflog('linkClickChrome.json');
  return parsePerflog(perflogPath).then(har => {
    t.is(har.log.pages.length, 1);
    return har;
  });
});

test('Includes pushed assets', t => {
  const perflogPath = perflog('akamai-h2push.json');
  return parsePerflog(perflogPath)
    .then(har => {
      t.is(har.log.pages.length, 1);
      return har;
    })
    .then(har => {
      const images = har.log.entries.filter(e =>
        e.request.url.startsWith('https://http2.akamai.com/demo/tile-')
      );
      t.is(images.length, 361); // 19*19 = 361 image tiles

      const pushedImages = images.filter(i => i._was_pushed === 1);
      t.is(pushedImages.length, 3);

      return har;
    });
});

test('Includes early hints requests', t => {
  const perflogPath = perflog('early-hints.json');
  return parsePerflog(perflogPath).then(har => {
    const earlyHints = har.log.entries.filter(e => e.response.fromEarlyHints);
    t.is(earlyHints.length, 11);

    return har;
  });
});

test('Includes response bodies', t => {
  const perflogPath = perflog('www.sitepeed.io.chrome66.json');
  return parsePerflog(perflogPath, { includeTextFromResponseBody: true })
    .then(har => har.log)
    .then(log => {
      t.is(
        log.entries.filter(e => e.response.content.text != undefined).length,
        1
      );
      return log;
    });
});

test('Includes canceled response', t => {
  const perflogPath = perflog('canceled-video.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      const videoAsset = log.entries.find(
        e => e.request.url === 'https://www.w3schools.com/tags/movie.mp4'
      );
      t.is(videoAsset.timings.receive, 316.563);
      t.is(videoAsset.time, 343.330_999_999_999_96);

      return log;
    });
});

test('Includes iframe request when frame is not attached', t => {
  const perflogPath = perflog('iframe-not-attached.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      const imageAsset = log.entries.filter(
        e => e.request.url === 'https://www.w3schools.com/html/img_girl.jpg'
      );
      t.is(imageAsset.length, 1);

      return log;
    });
});

test('Includes extra info in request', t => {
  const perflogPath = perflog('www.calibreapp.com.signin.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      const cssAsset = log.entries.find(e =>
        e.request.url.endsWith(
          'sign_up_in-8b32538e54b23b40f8fd45c28abdcee2e2d023bd7e01ddf2033d5f781afae9dc.css'
        )
      );
      t.is(cssAsset.request.headers.length, 13);

      return log;
    });
});

test('Includes extra info in response', t => {
  const perflogPath = perflog('www.calibreapp.com.signin.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      const cssAsset = log.entries.find(e =>
        e.request.url.endsWith(
          'sign_up_in-8b32538e54b23b40f8fd45c28abdcee2e2d023bd7e01ddf2033d5f781afae9dc.css'
        )
      );
      t.is(cssAsset.response.headers.length, 14);

      return log;
    });
});

test('Excludes request blocked cookies', t => {
  const perflogPath = perflog('samesite-sandbox.glitch.me.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      const cookiesAsset = log.entries.find(e =>
        e.request.url.endsWith('cookies.json')
      );
      t.is(cookiesAsset.request.cookies.length, 4);

      return log;
    });
});

test('Excludes response blocked cookies', t => {
  const perflogPath = perflog('response-blocked-cookies.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      const request = log.entries.find(
        e => e.request.url === 'https://ow5u1.sse.codesandbox.io/'
      );
      t.is(request.response.cookies.length, 1);

      return log;
    });
});

test('Includes initial redirect', t => {
  const perflogPath = perflog('www.vercel.com.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      t.is(log.pages.length, 1);
      return log;
    })
    .then(log => {
      t.is(log.entries.length, 99);
      return log;
    })
    .then(log => {
      t.is(log.entries[0].response.status, 308);
      return log;
    });
});

test('Includes charset in response content', t => {
  const perflogPath = perflog('bing.com.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      const entry = log.entries.find(
        e => e.response.content.charset !== undefined
      );
      t.truthy(entry, 'Should have at least one entry with charset');
      t.is(typeof entry.response.content.charset, 'string');
      return log;
    });
});

test('Network.responseReceivedExtraInfo may be fired before or after responseReceived', t => {
  const perflogPath = perflog('bing.com.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => log.entries)
    .then(entries => {
      const checkingEntries = entries.filter(x => x._requestId == '98243.71');
      t.is(checkingEntries.length, 1);
      const entry = checkingEntries[0];
      // set-cookie header only exists in Network.responseReceivedExtraInfo event
      t.is(
        entry.response.headers.filter(x => x.name == 'set-cookie').length,
        1
      );
    });
});

test('Soft navigation updates the current page', t => {
  const perflogPath = perflog('soft-navigation-github.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      // Soft navigation should update the page, not create a new one
      t.is(log.pages.length, 1);
      t.is(log.pages[0]._softNavigation, true);
      t.is(
        log.pages[0].title,
        'https://github.com/sitespeedio/browsertime/pulls'
      );
      // All entries should belong to the single page
      const allOnPage = log.entries.every(e => e.pageref === 'page_1');
      t.true(allOnPage);
    });
});

test('Multiple GitHub soft navigations each update their page', async t => {
  const perflogs = [
    [
      'soft-navigation-github-pulls.json',
      'https://github.com/sitespeedio/browsertime/pulls'
    ],
    [
      'soft-navigation-github-code.json',
      'https://github.com/sitespeedio/browsertime'
    ],
    [
      'soft-navigation-github-issues.json',
      'https://github.com/sitespeedio/browsertime/issues'
    ]
  ];

  for (const [file, expectedUrl] of perflogs) {
    const messages = JSON.parse(await fs.readFile(perflog(file), 'utf8'));
    const har = harFromMessages(messages);
    t.is(har.log.pages.length, 1);
    t.is(har.log.pages[0]._softNavigation, true);
    t.is(har.log.pages[0].title, expectedUrl);
    t.true(har.log.entries.length > 0);
  }
});

test('Multiple React soft navigations each update their page', async t => {
  const perflogs = [
    [
      'soft-navigation-react-describing-ui.json',
      'https://react.dev/learn/describing-the-ui'
    ],
    [
      'soft-navigation-react-first-component.json',
      'https://react.dev/learn/your-first-component'
    ],
    [
      'soft-navigation-react-importing-exporting.json',
      'https://react.dev/learn/importing-and-exporting-components'
    ],
    ['soft-navigation-react-back-to-learn.json', 'https://react.dev/learn']
  ];

  for (const [file, expectedUrl] of perflogs) {
    const messages = JSON.parse(await fs.readFile(perflog(file), 'utf8'));
    const har = harFromMessages(messages);
    t.is(har.log.pages.length, 1);
    t.is(har.log.pages[0]._softNavigation, true);
    t.is(har.log.pages[0].title, expectedUrl);
    t.true(har.log.entries.length > 0);
  }
});

test('Request cookies from CDP get the right expiry date', t => {
  const perflogPath = perflog('bing.com.json');
  return parsePerflog(perflogPath)
    .then(har => har.log)
    .then(log => {
      const cookies = log.entries.flatMap(e => e.request.cookies);
      const muid = cookies.find(c => c.name === 'MUID');
      const session = cookies.find(c => c.name === '_EDGE_S');
      t.is(muid.expires, new Date(1_754_366_452_244.094).toISOString());
      t.is(session.expires, undefined);
      return log;
    });
});

function requestWillBeSent(requestId, url, timestamp, extra = {}) {
  return {
    method: 'Network.requestWillBeSent',
    params: {
      requestId,
      frameId: 'F1',
      loaderId: 'L1',
      type: 'Document',
      timestamp,
      wallTime: 1_700_000_000 + timestamp,
      initiator: { type: 'other' },
      request: { url, method: 'GET', headers: {}, initialPriority: 'High' },
      ...extra
    }
  };
}

function cdpResponse(status, headers, requestTime) {
  return {
    url: 'https://example.com/',
    status,
    statusText: '',
    headers,
    mimeType: 'text/html',
    connectionId: 1,
    encodedDataLength: 100,
    protocol: 'h2',
    timing: {
      requestTime,
      dnsStart: -1,
      connectStart: -1,
      sslStart: -1,
      sendStart: 1,
      sendEnd: 2,
      receiveHeadersEnd: 10
    }
  };
}

function responseReceived(requestId, response, frameId = 'F1') {
  return {
    method: 'Network.responseReceived',
    params: { requestId, frameId, timestamp: 2, response }
  };
}

test('Redirect target does not get the extra info headers of the redirect', t => {
  const har = harFromMessages([
    { method: 'Page.frameStartedLoading', params: { frameId: 'F1' } },
    requestWillBeSent('1', 'http://example.com/', 1),
    {
      method: 'Network.responseReceivedExtraInfo',
      params: {
        requestId: '1',
        headers: { location: 'https://example.com/' },
        blockedCookies: []
      }
    },
    requestWillBeSent('1', 'https://example.com/', 1.1, {
      redirectResponse: cdpResponse(301, {}, 1)
    }),
    {
      method: 'Network.responseReceivedExtraInfo',
      params: {
        requestId: '1',
        headers: { 'content-type': 'text/html' },
        blockedCookies: []
      }
    },
    responseReceived('1', cdpResponse(200, {}, 1.1))
  ]);
  const entry = har.log.entries.find(e => e.response.status === 200);
  t.deepEqual(entry.response.headers, [
    { name: 'content-type', value: 'text/html' }
  ]);
});

test('Requests sent before the first page are added only once', t => {
  const har = harFromMessages([
    requestWillBeSent('1', 'https://example.com/', 1),
    responseReceived('1', cdpResponse(200, {}, 1)),
    { method: 'Page.frameStartedLoading', params: { frameId: 'F1' } },
    { method: 'Page.frameStartedLoading', params: { frameId: 'F2' } },
    requestWillBeSent('2', 'https://example.org/', 5, { frameId: 'F2' }),
    responseReceived('2', cdpResponse(200, {}, 5), 'F2')
  ]);
  t.is(har.log.pages.length, 2);
  t.deepEqual(
    har.log.entries.map(e => [e.request.url, e.pageref]),
    [
      ['https://example.com/', 'page_1'],
      ['https://example.org/', 'page_2']
    ]
  );
});

test('Response without timing gets a valid receive time', t => {
  const response = cdpResponse(200, {}, 1);
  delete response.timing;
  const har = harFromMessages([
    { method: 'Page.frameStartedLoading', params: { frameId: 'F1' } },
    requestWillBeSent('1', 'https://example.com/', 1),
    responseReceived('1', response),
    {
      method: 'Network.loadingFinished',
      params: { requestId: '1', timestamp: 3, encodedDataLength: 100 }
    }
  ]);
  const entry = har.log.entries[0];
  t.is(entry.timings.receive, 0);
  t.is(entry.time, 0);
});

async function* toAsyncIterable(messages) {
  for (const message of messages) {
    yield message;
  }
}

test('harFromMessagesAsync gives the same HAR as harFromMessages', async t => {
  for (const file of await perflogs()) {
    const messages = JSON.parse(await fs.readFile(perflog(file), 'utf8'));
    const har = await harFromMessagesAsync(toAsyncIterable(messages));
    t.deepEqual(har, harFromMessages(messages), file);
  }
});

test('harFromMessagesAsync accepts a sync iterable', async t => {
  const messages = JSON.parse(
    await fs.readFile(perflog('www.google.com.json'), 'utf8')
  );
  t.deepEqual(await harFromMessagesAsync(messages), harFromMessages(messages));
});

test('Includes extra info that comes before the first page', async t => {
  const har = await parsePerflog(perflog('parse-cookies-set-cookies.json'));
  const entry = har.log.entries.find(
    e => e.request.url === 'https://sfbay.craigslist.org/'
  );
  t.is(entry.request.cookies.length, 2);
  t.is(entry.response.headers.length, 12);
  t.true(entry.response.headers.some(h => h.name === 'Set-Cookie'));
});

test('Parses response cookies from extra info', async t => {
  const har = await parsePerflog(perflog('bing.com.json'));
  const entry = har.log.entries.find(e => e._requestId === '98243.71');
  t.deepEqual(
    entry.response.cookies.map(c => c.name),
    ['MUIDB', 'SRCHHPGUSR', 'ULC', '_HPVN']
  );
});

test('Keeps response headers when extra info is for a 304', async t => {
  const har = await parsePerflog(
    perflog('soft-navigation-react-describing-ui.json')
  );
  const entries = har.log.entries.filter(
    e =>
      e.request.url.startsWith('https://react.dev/_next/data/') &&
      e.response.headers.length > 0
  );
  t.true(entries.length > 0);
  for (const entry of entries) {
    t.true(
      entry.response.headers.some(
        h => h.name.toLowerCase() === 'content-encoding'
      ),
      entry.request.url
    );
  }
});

test('Has no duplicate header names', async t => {
  for (const file of await perflogs()) {
    const har = await parsePerflog(perflog(file));
    for (const entry of har.log.entries) {
      for (const headers of [entry.request.headers, entry.response.headers]) {
        const names = headers.map(h => h.name.toLowerCase());
        t.is(new Set(names).size, names.length, `${file} ${entry.request.url}`);
      }
    }
  }
});

test('Keeps the URL as Chrome sent it', async t => {
  const har = await parsePerflog(perflog('ryan.json'));
  const entry = har.log.entries.find(e =>
    e.request.url.startsWith('https://cdn.polyfill.io/v2/polyfill.min.js')
  );
  t.true(entry.request.url.includes('IntersectionObserver|always'));
  t.deepEqual(
    entry.request.queryString.find(q => q.name === 'features').value,
    new URL(entry.request.url).searchParams.get('features')
  );
});

test('Does not use deprecated Node.js APIs', t => {
  const script = `
    import fs from 'node:fs';
    import { harFromMessages } from ${JSON.stringify(new URL('../index.js', import.meta.url).href)};
    harFromMessages(JSON.parse(fs.readFileSync(${JSON.stringify(perflog('ryan.json'))}, 'utf8')));
  `;
  const result = spawnSync(
    process.execPath,
    ['--throw-deprecation', '--input-type=module', '--eval', script],
    { encoding: 'utf8' }
  );
  t.is(result.status, 0, result.stderr);
});

test('An iframe that is not attached does not create a page', t => {
  const har = harFromMessages([
    { method: 'Page.frameStartedLoading', params: { frameId: 'F1' } },
    requestWillBeSent('1', 'https://example.com/', 1),
    responseReceived('1', cdpResponse(200, {}, 1)),
    // The same order as the trace in sitespeed.io issue 4124
    { method: 'Page.frameStartedLoading', params: { frameId: 'F2' } },
    {
      method: 'Page.navigatedWithinDocument',
      params: { frameId: 'F2', url: 'https://example.com/#app' }
    },
    requestWillBeSent('2', 'https://example.com/api', 2, {
      frameId: 'F2',
      type: 'Fetch'
    }),
    responseReceived('2', cdpResponse(200, {}, 2), 'F2'),
    requestWillBeSent('3', 'https://example.com/xhr', 3, { type: 'XHR' }),
    responseReceived('3', cdpResponse(200, {}, 3))
  ]);
  t.is(har.log.pages.length, 1);
  t.deepEqual(
    har.log.entries.map(e => e.pageref),
    ['page_1', 'page_1', 'page_1']
  );
});

test('Keeps JSON post data as text, like a HAR saved from Chrome', t => {
  const text = '{"ids":[],"licenseKeywords":["DISimplifiedUX"],"a":{"b":1}}';
  const har = harFromMessages([
    { method: 'Page.frameStartedLoading', params: { frameId: 'F1' } },
    requestWillBeSent('1', 'https://example.com/', 1, {
      request: {
        url: 'https://example.com/',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        postData: text,
        initialPriority: 'High'
      }
    }),
    responseReceived('1', cdpResponse(200, {}, 1)),
    {
      method: 'Network.loadingFinished',
      params: { requestId: '1', timestamp: 3, encodedDataLength: 100 }
    }
  ]);
  t.deepEqual(har.log.entries[0].request.postData, {
    mimeType: 'application/json',
    text
  });
});

test('Allow multi page: a new main document in the root frame starts a new page', t => {
  const perflogPath = perflog('multi-page-navigation.json');
  return parsePerflog(perflogPath, { allowMultiPage: true }).then(har => {
    t.is(har.log.pages.length, 2);
    t.is(har.log.pages[0].title, 'https://example.com/page1.html');
    t.is(har.log.pages[1].title, 'https://example.com/page2.html');
    const entriesByUrl = Object.fromEntries(
      har.log.entries.map(e => [e.request.url, e.pageref])
    );
    // Late resources of the first document stay on the first page.
    t.deepEqual(entriesByUrl, {
      'https://example.com/page1.html': har.log.pages[0].id,
      'https://example.com/image1.png': har.log.pages[0].id,
      'https://example.com/late-image1.png': har.log.pages[0].id,
      'https://example.com/page2.html': har.log.pages[1].id,
      'https://example.com/image2.png': har.log.pages[1].id
    });
  });
});

test('Without allowMultiPage a new main document stays on the same page', t => {
  const perflogPath = perflog('multi-page-navigation.json');
  return parsePerflog(perflogPath).then(har => {
    t.is(har.log.pages.length, 1);
  });
});
