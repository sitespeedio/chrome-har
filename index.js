import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import debug from 'debug';
import ignoredEvents from './lib/ignoredEvents.js';
import { parseRequestCookies, formatCookie } from './lib/cookies.js';
import { getHeaderValue, mergeHeaders, parseHeaders } from './lib/headers.js';
import {
  formatMillis,
  parsePostData,
  isSupportedProtocol,
  parseQueryString
} from './lib/util.js';
import populateEntryFromResponse, {
  addExtraResponseInfo
} from './lib/entryFromResponse.js';
import finalizeEntry from './lib/finalizeEntry.js';

const require = createRequire(import.meta.url);
const version = require('./package.json').version;
const log = debug('chrome-har');

const defaultOptions = {
  includeResourcesFromDiskCache: false,
  includeTextFromResponseBody: false,
  // When true, a new main document load in the root frame starts a new
  // HAR page, like Chrome DevTools does. Requests carry the loaderId of
  // the document that spawned them, so late resources from the previous
  // document stay attached to their own page.
  allowMultiPage: false
};
const isEmpty = o => !o;

const deleteInternalProperties = o => {
  // __ properties are only for internal use, _ properties are custom properties for the HAR
  for (const prop in o) {
    if (prop.startsWith('__')) {
      delete o[prop];
    }
  }
  return o;
};

function addFromFirstRequest(page, params) {
  if (!page.__timestamp) {
    page.__wallTime = params.wallTime;
    page.__timestamp = params.timestamp;
    page.startedDateTime = new Date(params.wallTime * 1000).toISOString();
    // URL is better than blank, and it's what devtools uses.
    page.title = page.title === '' ? params.request.url : page.title;
  }
}

function populateRedirectResponse(page, params, entries, options) {
  const previousEntry = entries.find(
    entry => entry._requestId === params.requestId
  );
  if (previousEntry) {
    previousEntry._requestId += 'r';
    populateEntryFromResponse(
      previousEntry,
      params.redirectResponse,
      page,
      options
    );
  } else {
    log(
      `Couldn't find original request for redirect response: ${
        params.requestId
      }`
    );
  }
}

function createHarBuilder(options) {
  options = Object.assign({}, defaultOptions, options);

  const ignoredRequests = new Set(),
    rootFrameMappings = new Map(),
    framesWaitingForDocument = new Set();

  let pages = [],
    entries = [],
    entriesWithoutPage = [],
    responsesWithoutPage = [],
    paramsWithoutPage = [],
    responseReceivedExtraInfos = [],
    currentPageId;

  function createPage(frameId, title) {
    currentPageId = randomUUID();
    const page = {
      id: currentPageId,
      startedDateTime: '',
      title,
      pageTimings: {},
      __frameId: frameId
    };
    pages.push(page);
    return page;
  }

  function addMessage(message) {
    const params = message.params;

    const method = message.method;

    if (!/^(Page|Network|SoftNavigation)\..+/.test(method)) {
      return;
    }

    switch (method) {
      case 'Page.frameStartedLoading':
      case 'Page.frameRequestedNavigation':
      case 'Page.navigatedWithinDocument': {
        {
          const frameId = params.frameId;
          const rootFrame = rootFrameMappings.get(frameId) || frameId;
          if (pages.some(page => page.__frameId === rootFrame)) {
            return;
          }
          // An unknown frame can be an iframe that Chrome did not report as
          // attached. It gets a page only when it loads a document.
          if (pages.length > 0) {
            framesWaitingForDocument.add(rootFrame);
            return;
          }
          const title =
            method === 'Page.navigatedWithinDocument' ? params.url : '';
          const page = createPage(rootFrame, title);
          // do we have any unmmapped requests, add them
          if (entriesWithoutPage.length > 0) {
            // update page
            for (let entry of entriesWithoutPage) {
              entry.pageref = page.id;
            }
            entries = entries.concat(entriesWithoutPage);
            addFromFirstRequest(page, paramsWithoutPage[0]);

            // Add unmapped redirects
            for (let params of paramsWithoutPage) {
              if (params.redirectResponse) {
                populateRedirectResponse(page, params, entries, options);
              }
            }
            entriesWithoutPage = [];
            paramsWithoutPage = [];
          }

          if (responsesWithoutPage.length > 0) {
            for (let params of responsesWithoutPage) {
              let entry = entries.find(
                entry => entry._requestId === params.requestId
              );
              if (entry) {
                populateEntryFromResponse(
                  entry,
                  params.response,
                  page,
                  options
                );
              } else {
                log(`Couln't find matching request for response`);
              }
            }
            responsesWithoutPage = [];
          }
        }
        break;
      }

      // Soft navigation events are injected by the caller (e.g. Browsertime)
      // when Chrome detects a soft navigation via the PerformanceObserver API.
      // Update the current page with the soft navigation URL instead of
      // creating a new page, so one measurement = one HAR page.
      case 'SoftNavigation.detected': {
        {
          const page = pages.at(-1);
          if (page) {
            page.title = params.url || '';
            page._softNavigation = true;
          } else {
            currentPageId = randomUUID();
            pages.push({
              id: currentPageId,
              startedDateTime: '',
              title: params.url || '',
              pageTimings: {},
              _softNavigation: true
            });
          }
        }
        break;
      }

      case 'Network.requestWillBeSent': {
        {
          const request = params.request;
          if (!isSupportedProtocol(request.url)) {
            ignoredRequests.add(params.requestId);
            return;
          }
          const rootFrame =
            rootFrameMappings.get(params.frameId) || params.frameId;
          if (
            params.type === 'Document' &&
            framesWaitingForDocument.delete(rootFrame)
          ) {
            createPage(rootFrame, '');
          }
          const page = (() => {
            if (!options.allowMultiPage) {
              return pages.at(-1);
            }
            // Route the request to the page of the document that issued
            // it, so resources from an older document do not leak into
            // the page of a newer one.
            if (params.loaderId) {
              const loaderPage = pages.findLast(
                page => page.__loaderId === params.loaderId
              );
              if (loaderPage) {
                return loaderPage;
              }
              if (params.type === 'Document') {
                const framePage = pages.findLast(
                  page => page.__frameId === rootFrame
                );
                if (framePage && !framePage.__loaderId) {
                  // A page created by a navigation event gets bound to
                  // the loader that actually fetched the document.
                  framePage.__loaderId = params.loaderId;
                  return framePage;
                }
                const newPage = createPage(rootFrame, '');
                newPage.__loaderId = params.loaderId;
                return newPage;
              }
            }
            return pages.at(-1);
          })();
          const cookieHeader = getHeaderValue(request.headers, 'Cookie');

          //Before we used to remove the hash framgment because of Chrome do that but:
          // 1. Firefox do not
          // 2. If we remove it, the HAR will not have the same URL as we tested
          // and that makes PageXray generate the wromng URL and we end up with two pages
          // in sitespeed.io if we run in SPA mode
          const url = request.url + (request.urlFragment ?? '');

          const postData = parsePostData(
            getHeaderValue(request.headers, 'Content-Type'),
            request.postData
          );

          const req = {
            method: request.method,
            url,
            queryString: parseQueryString(url),
            postData,
            headersSize: -1,
            bodySize: isEmpty(request.postData) ? 0 : request.postData.length,
            cookies: parseRequestCookies(cookieHeader),
            headers: parseHeaders(request.headers)
          };

          if (request.isLinkPreload) {
            req._isLinkPreload = true;
          }

          const entry = {
            cache: {},
            startedDateTime: '',
            __requestWillBeSentTime: params.timestamp,
            __wallTime: params.wallTime,
            _requestId: params.requestId,
            __frameId: params.frameId,
            _initialPriority: request.initialPriority,
            _priority: request.initialPriority,
            pageref: currentPageId,
            request: req,
            time: 0,
            _initiator_detail: JSON.stringify(params.initiator),
            _initiator_type: params.initiator.type,
            // Chrome's DevTools Frontend returns this field in lower case
            _resourceType: params.type ? params.type.toLowerCase() : undefined
          };

          // CDP per-request render-blocking classification (Chrome 108+).
          // The field lives at `Network.requestWillBeSent.params.renderBlockingBehavior`
          // and its values are PascalCase (`Blocking`, `NonBlocking`,
          // `NonBlockingDynamic`, …). waterfall-tools' WPT-style renderer
          // matches `_renderBlocking === 'blocking'` to draw the orange ⊗
          // marker, so lowercase the value here; other variants ride along
          // verbatim-lowercased for any consumer that wants to inspect them.
          // A request in an iframe blocks the render of the iframe, not of
          // the page
          const isPageFrame =
            pages.length === 0 ||
            pages.some(page => page.__frameId === params.frameId);
          if (params.renderBlockingBehavior && isPageFrame) {
            entry._renderBlocking = params.renderBlockingBehavior.toLowerCase();
          }

          // The object initiator change according to its type
          switch (params.initiator.type) {
            case 'parser': {
              {
                entry._initiator = params.initiator.url;
                entry._initiator_line = params.initiator.lineNumber + 1; // Because lineNumber is 0 based
              }
              break;
            }

            case 'script': {
              {
                if (
                  params.initiator.stack &&
                  params.initiator.stack.callFrames.length > 0
                ) {
                  const topCallFrame = params.initiator.stack.callFrames[0];
                  entry._initiator = topCallFrame.url;
                  entry._initiator_line = topCallFrame.lineNumber + 1; // Because lineNumber is 0 based
                  entry._initiator_column = topCallFrame.columnNumber + 1; // Because columnNumber is 0 based
                  entry._initiator_function_name = topCallFrame.functionName;
                  entry._initiator_script_id = topCallFrame.scriptId;
                }
              }
              break;
            }
          }

          if (params.redirectResponse) {
            populateRedirectResponse(page, params, entries, options);
            // Extra info received up to now is for the redirect response
            responseReceivedExtraInfos = responseReceivedExtraInfos.filter(
              info => info.requestId !== params.requestId
            );
          }

          if (!page) {
            log(
              `Request will be sent with requestId ${params.requestId} that can't be mapped to any page at the moment.`
            );
            // ignoredRequests.add(params.requestId);
            entriesWithoutPage.push(entry);
            paramsWithoutPage.push(params);
            return;
          }

          entry.pageref = page.id;
          entries.push(entry);

          // this is the first request for this page, so set timestamp of page.
          addFromFirstRequest(page, params);
          // wallTime is not necessarily monotonic, timestamp is. So calculate startedDateTime from timestamp diffs.
          // (see https://cs.chromium.org/chromium/src/third_party/WebKit/Source/platform/network/ResourceLoadTiming.h?q=requestTime+package:%5Echromium$&dr=CSs&l=84)
          const entrySecs =
            page.__wallTime + (params.timestamp - page.__timestamp);
          entry.startedDateTime = new Date(entrySecs * 1000).toISOString();
        }
        break;
      }

      case 'Network.requestServedFromCache': {
        {
          if (pages.length === 0) {
            //we haven't loaded any pages yet.
            return;
          }

          if (ignoredRequests.has(params.requestId)) {
            return;
          }

          const entry = entries.find(
            entry => entry._requestId === params.requestId
          );
          if (!entry) {
            log(
              `Received requestServedFromCache for requestId ${params.requestId} with no matching request.`
            );
            return;
          }

          entry.__servedFromCache = true;
          entry.cache.beforeRequest = {
            lastAccess: '',
            eTag: '',
            hitCount: 0
          };
        }
        break;
      }

      case 'Network.requestWillBeSentExtraInfo': {
        {
          if (ignoredRequests.has(params.requestId)) {
            return;
          }

          let entry = entries.find(
            entry => entry._requestId === params.requestId
          );
          if (!entry) {
            entry = entriesWithoutPage.find(
              entry => entry._requestId === params.requestId
            );
          }
          if (!entry) {
            log(
              `Extra info sent for requestId ${params.requestId} with no matching request.`
            );
            return;
          }

          if (params.headers) {
            entry.request.headers = mergeHeaders(
              entry.request.headers,
              params.headers
            );
          }

          // These are the cookies Chrome sent, so they replace the cookies from the Cookie header
          if (params.associatedCookies) {
            entry.request.cookies = params.associatedCookies
              .filter(({ blockedReasons }) => blockedReasons.length === 0)
              .map(({ cookie }) => formatCookie(cookie));
          }
        }
        break;
      }

      case 'Network.responseReceivedExtraInfo': {
        {
          if (ignoredRequests.has(params.requestId)) {
            return;
          }

          let entry = entries.find(
            entry => entry._requestId === params.requestId
          );

          if (!entry) {
            entry = entriesWithoutPage.find(
              entry => entry._requestId === params.requestId
            );
          }

          if (!entry) {
            responseReceivedExtraInfos.push(params);
            return;
          }

          if (!entry.response) {
            // Extra info received before response
            entry.extraResponseInfo = params;
            responseReceivedExtraInfos.push(params);
            return;
          }

          addExtraResponseInfo(entry, params);
        }
        break;
      }

      case 'Network.responseReceived': {
        {
          if (pages.length === 0) {
            //we haven't loaded any pages yet.
            responsesWithoutPage.push(params);
            return;
          }

          if (ignoredRequests.has(params.requestId)) {
            return;
          }

          let entry = entries.find(
            entry => entry._requestId === params.requestId
          );

          if (!entry) {
            entry = entriesWithoutPage.find(
              entry => entry._requestId === params.requestId
            );
          }

          if (!entry) {
            log(
              `Received network response for requestId ${params.requestId} with no matching request.`
            );
            return;
          }

          const page =
            pages.find(page => page.id === entry.pageref) || pages.at(-1);
          if (!page) {
            log(
              `Received network response for requestId ${params.requestId} that can't be mapped to any page.`
            );
            return;
          }

          try {
            populateEntryFromResponse(entry, params.response, page, options);
          } catch (error) {
            log(
              `Error parsing response: ${JSON.stringify(params, undefined, 2)}`
            );
            throw error;
          }

          const responseReceivedExtraInfo = responseReceivedExtraInfos.find(
            responseReceivedExtraInfo =>
              responseReceivedExtraInfo.requestId == params.requestId
          );
          if (responseReceivedExtraInfo) {
            addExtraResponseInfo(entry, responseReceivedExtraInfo);
          }
        }
        break;
      }

      case 'Network.dataReceived': {
        {
          if (pages.length === 0) {
            //we haven't loaded any pages yet.
            return;
          }
          if (ignoredRequests.has(params.requestId)) {
            return;
          }

          const entry = entries.find(
            entry => entry._requestId === params.requestId
          );
          if (!entry) {
            log(
              `Received network data for requestId ${params.requestId} with no matching request.`
            );
            return;
          }
          // It seems that people sometimes have an entry without a response,
          // I wonder how that works
          // https://github.com/sitespeedio/sitespeed.io/issues/2645
          if (entry.response) {
            entry.response.content.size += params.dataLength;
          }

          const page = pages.find(page => page.id === entry.pageref);

          if (entry._chunks && page) {
            entry._chunks.push({
              ts: formatMillis((params.timestamp - page.__timestamp) * 1000),
              bytes: params.dataLength
            });
          } else if (page) {
            entry._chunks = [
              {
                ts: formatMillis((params.timestamp - page.__timestamp) * 1000),
                bytes: params.dataLength
              }
            ];
          }
        }
        break;
      }

      case 'Network.loadingFinished': {
        {
          if (pages.length === 0) {
            //we haven't loaded any pages yet.
            return;
          }
          if (ignoredRequests.has(params.requestId)) {
            ignoredRequests.delete(params.requestId);
            return;
          }

          const entry = entries.find(
            entry => entry._requestId === params.requestId
          );
          if (!entry) {
            log(
              `Network loading finished for requestId ${params.requestId} with no matching request.`
            );
            return;
          }

          finalizeEntry(entry, params);
        }
        break;
      }

      case 'Page.loadEventFired': {
        {
          if (pages.length === 0) {
            //we haven't loaded any pages yet.
            return;
          }

          const page = pages.at(-1);

          if (params.timestamp && page.__timestamp) {
            page.pageTimings.onLoad = formatMillis(
              (params.timestamp - page.__timestamp) * 1000
            );
          }
        }
        break;
      }

      case 'Page.domContentEventFired': {
        {
          if (pages.length === 0) {
            //we haven't loaded any pages yet.
            return;
          }

          const page = pages.at(-1);

          if (params.timestamp && page.__timestamp) {
            page.pageTimings.onContentLoad = formatMillis(
              (params.timestamp - page.__timestamp) * 1000
            );
          }
        }
        break;
      }

      case 'Page.frameAttached': {
        {
          const frameId = params.frameId,
            parentId = params.parentFrameId;

          rootFrameMappings.set(frameId, parentId);

          let grandParentId = rootFrameMappings.get(parentId);
          while (grandParentId) {
            rootFrameMappings.set(frameId, grandParentId);
            grandParentId = rootFrameMappings.get(grandParentId);
          }
        }
        break;
      }

      case 'Network.loadingFailed': {
        {
          if (ignoredRequests.has(params.requestId)) {
            ignoredRequests.delete(params.requestId);
            return;
          }

          const entry = entries.find(
            entry => entry._requestId === params.requestId
          );
          if (!entry) {
            log(
              `Network loading failed for requestId ${params.requestId} with no matching request.`
            );
            return;
          }

          if (params.errorText === 'net::ERR_ABORTED') {
            finalizeEntry(entry, params);
            log(
              `Loading was canceled due to Chrome or a user action for requestId ${params.requestId}.`
            );
            return;
          }

          // This could be due to incorrect domain name etc. Sad, but unfortunately not something that a HAR file can
          // represent.
          log(
            `Failed to load url '${entry.request.url}' (canceled: ${params.canceled})`
          );
          entries = entries.filter(
            entry => entry._requestId !== params.requestId
          );
        }
        break;
      }

      case 'Network.resourceChangedPriority': {
        {
          const entry = entries.find(
            entry => entry._requestId === params.requestId
          );

          if (!entry) {
            log(
              `Received resourceChangedPriority for requestId ${params.requestId} with no matching request.`
            );
            return;
          }

          entry._priority = message.params.newPriority;
        }
        break;
      }

      default: {
        // Keep the old functionallity and log unknown events
        ignoredEvents(method);
        break;
      }
    }
  }

  function build() {
    if (!options.includeResourcesFromDiskCache) {
      entries = entries.filter(
        entry => entry.cache.beforeRequest === undefined
      );
    }

    entries = entries
      .filter(entry => {
        if (!entry.response) {
          log(`Dropping incomplete request: ${entry.request.url}`);
        }
        return entry.response;
      })
      .map(element => deleteInternalProperties(element));
    pages = pages.map(element => deleteInternalProperties(element));
    pages = pages.reduce((result, page, index) => {
      const hasEntry = entries.some(entry => entry.pageref === page.id);
      if (hasEntry) {
        result.push(page);
      } else {
        log(`Skipping empty page: ${index + 1}`);
      }
      return result;
    }, []);
    const pagerefMapping = pages.reduce((result, page, index) => {
      result[page.id] = `page_${index + 1}`;
      return result;
    }, {});

    pages = pages.map(page => {
      page.id = pagerefMapping[page.id];
      return page;
    });
    entries = entries.map(entry => {
      entry.pageref = pagerefMapping[entry.pageref];
      return entry;
    });

    // FIXME sanity check if there are any pages/entries created
    return {
      log: {
        version: '1.2',
        creator: {
          name: 'chrome-har',
          version,
          comment: 'https://github.com/sitespeedio/chrome-har'
        },
        pages,
        entries
      }
    };
  }

  return { addMessage, build };
}

export function harFromMessages(messages, options) {
  const builder = createHarBuilder(options);
  for (const message of messages) {
    builder.addMessage(message);
  }
  return builder.build();
}

export async function harFromMessagesAsync(messages, options) {
  const builder = createHarBuilder(options);
  for await (const message of messages) {
    builder.addMessage(message);
  }
  return builder.build();
}
