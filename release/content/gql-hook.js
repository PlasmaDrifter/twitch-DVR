(function () {
  const LOG_PREFIX = "[Twitch DVR]";
  const origFetch = window.fetch.bind(window);
  const targetOrigin = window.location.origin && window.location.origin !== "null" ? window.location.origin : "*";

  function requestUrl(input) {
    if (typeof input === "string") return input;
    if (input instanceof Request) return input.url;
    return String(input);
  }

  const GQL_QUERIES_TO_MODIFY = [
    "ChannelRoot_AboutPanel",
    "TopNav_CurrentUser",
    "DVRVideoIDQuery",
    "DVRAvailabilityQuery",
  ];

  const RESERVED_PATHS = new Set([
    "directory",
    "videos",
    "p",
    "settings",
    "friends",
    "subscriptions",
    "inventory",
    "wallet",
    "messages",
    "u",
    "search",
    "downloads",
    "jobs",
    "turbo",
    "bits",
    "drops",
    "store",
  ]);

  const NON_LIVE_SUBPATHS = new Set(["videos", "clip", "clips"]);

  const keysToForceEnable = new Set(["hasActiveTurbo"]);

  let isExtensionEnabled = true;
  let enableInIncognitoMode = true;
  let preventHomeAutoplay = false;
  let isLoggedInUser = null;

  try {
    isExtensionEnabled = localStorage.getItem("twitch_rewind_enabled") !== "false";
    enableInIncognitoMode = localStorage.getItem("twitch_rewind_enable_in_incognito_mode") !== "false";
    preventHomeAutoplay = localStorage.getItem("twitch_rewind_prevent_home_autoplay") === "true";
  } catch (e) { }

  function isUserLoggedIn() {
    if (isLoggedInUser !== null) return isLoggedInUser;
    try {
      return document.cookie.includes("twilight-user=");
    } catch (e) {
      return false;
    }
  }

  function shouldForceDvr() {
    return isExtensionEnabled && (enableInIncognitoMode || isUserLoggedIn());
  }

  function getChannelFromUrl() {
    const parts = window.location.pathname.split("/").filter(Boolean);
    if (!parts.length) return "";
    const first = parts[0].toLowerCase();
    if (RESERVED_PATHS.has(first)) return "";
    if (parts[1] && NON_LIVE_SUBPATHS.has(parts[1].toLowerCase())) return "";
    return first;
  }

  let currentChannel = getChannelFromUrl();
  let currentVodId = null;
  let currentVodCreatedAt = null;
  let activeVodFetchPromise = null;
  let vodLookupController = null;

  /**
   * Proactively queries Twitch GraphQL for the channel's active recording VOD.
   * Ensures currentVodId is populated before Twitch's player checks
   * DVRAvailabilityQuery or content.dvrVideoID.
   *
   * @param {string} channel - Channel login name
   * @param {AbortController} controller - Cancellation controller for SPA navigation
   * @returns {Promise<string|null>} VOD ID if active recording exists
   */
  async function fetchVodForChannel(channel, controller) {
    if (!channel || !isExtensionEnabled) return null;
    let timeoutId = null;
    const onAbort = () => controller.abort();
    try {
      timeoutId = setTimeout(onAbort, 6000);

      const res = await origFetch("https://gql.twitch.tv/gql", {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Client-ID": "kimne78kx3ncx6brgo4mv6wki5h1ko",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: "query($login:String!){user(login:$login){stream{id archiveVideo{id status createdAt}} videos(first:5,sort:TIME,type:ARCHIVE){edges{node{id createdAt status}}}}}",
          variables: { login: channel },
        }),
      });

      if (controller.signal.aborted || channel !== currentChannel) return null;
      if (!res.ok) return null;

      const data = await res.json();
      if (controller.signal.aborted || channel !== currentChannel) return null;

      const liveArchive = data?.data?.user?.stream?.archiveVideo;
      const edges = data?.data?.user?.videos?.edges;
      let targetNode = null;
      if (liveArchive?.id && liveArchive?.status === "RECORDING") {
        targetNode = liveArchive;
      } else if (Array.isArray(edges)) {
        const recordingEdge = edges.find((e) => e?.node?.status === "RECORDING");
        if (recordingEdge?.node?.id) targetNode = recordingEdge.node;
      }

      if (targetNode?.id) {
        syncRecordingVodNode(targetNode);
        broadcastStatus();
        return targetNode.id;
      }
    } catch (e) {
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (vodLookupController === controller) {
        vodLookupController = null;
      }
    }
    return null;
  }

  function startVodLookup(channel) {
    if (!channel || !isExtensionEnabled) return;
    if (vodLookupController) {
      vodLookupController.abort();
    }
    const controller = new AbortController();
    vodLookupController = controller;
    const promise = fetchVodForChannel(channel, controller).finally(() => {
      if (activeVodFetchPromise === promise) {
        activeVodFetchPromise = null;
      }
    });
    activeVodFetchPromise = promise;
  }

  function syncRecordingVodNode(node) {
    if (!node?.id || !currentChannel) return false;
    const vodChanged = currentVodId !== node.id;
    currentVodId = node.id;
    try {
      document.documentElement.dataset.twitchDvrVodId = node.id;
    } catch (e) { }
    let createdChanged = false;
    if (node.createdAt) {
      createdChanged = currentVodCreatedAt !== node.createdAt;
      currentVodCreatedAt = node.createdAt;
      try {
        document.documentElement.dataset.twitchDvrCreatedAt = node.createdAt;
      } catch (e) { }
    }
    return vodChanged || createdChanged;
  }

  function broadcastStatus() {
    try {
      if (currentVodId) {
        document.documentElement.dataset.twitchDvrVodId = currentVodId;
      }
      if (currentVodCreatedAt) {
        document.documentElement.dataset.twitchDvrCreatedAt = currentVodCreatedAt;
      }
    } catch (e) { }
    window.dispatchEvent(
      new CustomEvent("TWITCH_REWIND_STATUS_UPDATE", {
        detail: {
          channel: currentChannel,
          vodId: currentVodId || null,
          vodCreatedAt: currentVodCreatedAt || null,
          hasDvr: Boolean(currentVodId),
          enabled: isExtensionEnabled,
        },
      })
    );
  }

  function handleUrlChange() {
    const newChannel = getChannelFromUrl();
    if (newChannel !== currentChannel) {
      currentChannel = newChannel;
      currentVodId = null;
      currentVodCreatedAt = null;
      if (vodLookupController) {
        vodLookupController.abort();
        vodLookupController = null;
      }
      activeVodFetchPromise = null;
      try {
        delete document.documentElement.dataset.twitchDvrCreatedAt;
        delete document.documentElement.dataset.twitchDvrVodId;
      } catch (e) { }
      broadcastStatus();
      if (newChannel && isExtensionEnabled) {
        startVodLookup(newChannel);
      }
    }
  }

  window.addEventListener("popstate", handleUrlChange);

  try {
    const origPushState = history.pushState;
    history.pushState = function (...args) {
      const ret = origPushState.apply(this, args);
      handleUrlChange();
      return ret;
    };
    const origReplaceState = history.replaceState;
    history.replaceState = function (...args) {
      const ret = origReplaceState.apply(this, args);
      handleUrlChange();
      return ret;
    };
  } catch (e) { }

  if (currentChannel) {
    broadcastStatus();
    if (isExtensionEnabled) {
      startVodLookup(currentChannel);
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data) return;
    if (event.data.type === "TWITCH_REWIND_CONFIG") {
      const wasEnabled = isExtensionEnabled;
      if (typeof event.data.enabled === "boolean") isExtensionEnabled = event.data.enabled;
      if (typeof event.data.enableInIncognitoMode === "boolean") enableInIncognitoMode = event.data.enableInIncognitoMode;
      if (typeof event.data.preventHomeAutoplay === "boolean") preventHomeAutoplay = event.data.preventHomeAutoplay;

      if (!wasEnabled && isExtensionEnabled && currentChannel && !currentVodId && !activeVodFetchPromise) {
        startVodLookup(currentChannel);
      }
    } else if (event.data.type === "TWITCH_REWIND_REQUEST_STATUS") {
      broadcastStatus();
    }
  });

  // -------------------------------------------------------------
  // Prevent Video Autoplay on Twitch Homepage
  // -------------------------------------------------------------
  function isTwitchHomepage() {
    const p = window.location.pathname;
    return p === "/" || p === "";
  }

  function isHomepageCarouselVideo(videoEl) {
    if (!isTwitchHomepage()) return false;
    if (!videoEl || !(videoEl instanceof Element)) return false;
    return Boolean(
      videoEl.closest(
        '[data-test-selector="featured-item-video"], [data-test-selector="featured-item-experiment-video-wrapper"], [data-a-target="channel-home-carousel"], [data-a-target="frontpage-carousel"], .featured-content-carousel, .channel-root__player--home-carousel, [data-test-selector="carousel-player"]'
      )
    );
  }

  document.addEventListener(
    "click",
    (e) => {
      if (!isExtensionEnabled || !preventHomeAutoplay || !isTwitchHomepage()) return;
      const target = e.target;
      if (!target || !(target instanceof Element)) return;
      const playerContainer = target.closest(
        '[data-test-selector="featured-item-video"], [data-test-selector="featured-item-experiment-video-wrapper"], [data-a-target="channel-home-carousel"], [data-a-target="frontpage-carousel"], .featured-content-carousel, [data-test-selector="video-player__video-layout"], .video-player'
      );
      if (playerContainer) {
        const video = playerContainer.querySelector("video");
        if (video) video.__twitch_rewind_user_play__ = true;
      }
    },
    true
  );

  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    if (
      isExtensionEnabled &&
      preventHomeAutoplay &&
      isTwitchHomepage() &&
      this instanceof HTMLVideoElement &&
      !this.__twitch_rewind_user_play__ &&
      isHomepageCarouselVideo(this)
    ) {
      try { this.pause(); } catch (err) { }
      const rejectedPromise = Promise.reject(
        new DOMException("Homepage autoplay prevented by Twitch DVR", "AbortError")
      );
      rejectedPromise.catch(() => { });
      return rejectedPromise;
    }
    return origPlay.apply(this, args);
  };

  document.addEventListener(
    "play",
    (e) => {
      const video = e.target;
      if (
        isExtensionEnabled &&
        preventHomeAutoplay &&
        isTwitchHomepage() &&
        video instanceof HTMLVideoElement &&
        !video.__twitch_rewind_user_play__ &&
        isHomepageCarouselVideo(video)
      ) {
        try { video.pause(); } catch (err) { }
      }
    },
    true
  );

  // -------------------------------------------------------------
  // Webpack Hooks for DVR Injection
  // -------------------------------------------------------------
  const dvrCallbackCache = new WeakMap();
  const reactProxyCache = new WeakMap();

  function checkAndWrapDvrCallback(cb) {
    if (typeof cb !== "function") return cb;
    const mapCached = dvrCallbackCache.get(cb);
    if (mapCached !== undefined) return mapCached || cb;

    let isTarget = false;
    try {
      const fnStr = Function.prototype.toString.call(cb);
      if (fnStr.includes("dvrVideoID")) isTarget = true;
    } catch (e) { }

    let resultCb = cb;
    if (isTarget) {
      const origCb = cb;
      resultCb = function (...args) {
        const content = origCb.apply(this, args);
        if (content && typeof content === "object") {
          attachDvrGetter(content);
        }
        return content;
      };
      dvrCallbackCache.set(resultCb, resultCb);
      dvrCallbackCache.set(cb, resultCb);
    } else {
      dvrCallbackCache.set(cb, false);
    }
    return resultCb;
  }

  function getOrCreateReactProxy(reactInstance) {
    if (reactProxyCache.has(reactInstance)) return reactProxyCache.get(reactInstance);

    let cachedHookedUseCallback = null;
    const proxy = new Proxy(reactInstance, {
      get(target, prop, receiver) {
        if (prop === "useCallback") {
          if (!cachedHookedUseCallback) {
            cachedHookedUseCallback = function hookedUseCallback(cb, deps) {
              const finalCb = checkAndWrapDvrCallback(cb);
              return target.useCallback.call(this === receiver ? target : this, finalCb, deps);
            };
          }
          return cachedHookedUseCallback;
        }
        if (prop === "default" && target.default && typeof target.default === "object") {
          return getOrCreateReactProxy(target.default);
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    reactProxyCache.set(reactInstance, proxy);
    return proxy;
  }

  const DVR_ATTACHED_TAG = Symbol("twitch_rewind_dvr_attached");

  function attachDvrGetter(obj) {
    if (!obj || typeof obj !== "object" || obj[DVR_ATTACHED_TAG]) return;
    try {
      obj[DVR_ATTACHED_TAG] = true;
      const desc = Object.getOwnPropertyDescriptor(obj, "dvrVideoID");
      if (desc && desc.get) return;
      if (desc && !desc.configurable) return;

      let storedFallback = desc && "value" in desc ? desc.value : undefined;
      Object.defineProperty(obj, "dvrVideoID", {
        get() {
          if (!shouldForceDvr()) return storedFallback;
          return (currentChannel && currentVodId) || storedFallback || undefined;
        },
        set(val) {
          storedFallback = val || undefined;
        },
        enumerable: true,
        configurable: true,
      });
    } catch (e) { }
  }

  function patchModulesForDvr(modules) {
    if (!modules || typeof modules !== "object") return;
    if (!isExtensionEnabled) return;

    for (const moduleId in modules) {
      if (!Object.prototype.hasOwnProperty.call(modules, moduleId)) continue;
      const origFn = modules[moduleId];
      if (typeof origFn !== "function" || origFn.__twitch_rewind_wrapped__) continue;

      let fnStr;
      try {
        fnStr = origFn.toString();
      } catch (e) { continue; }

      if (!fnStr.includes("dvrVideoID")) continue;
      origFn.__twitch_rewind_wrapped__ = true;

      if (fnStr.includes("isDVR")) {
        modules[moduleId] = function (module, exports, require) {
          const res = origFn.apply(this, arguments);
          if (exports && typeof exports === "object") {
            for (const key of Object.keys(exports)) {
              try {
                const desc = Object.getOwnPropertyDescriptor(exports, key);
                if (desc && typeof desc.value === "function") {
                  if (/^class\s/.test(Function.prototype.toString.call(desc.value))) continue;
                  const origVal = desc.value;
                  exports[key] = function (content, ...args) {
                    if (content && typeof content === "object") attachDvrGetter(content);
                    return origVal.call(this, content, ...args);
                  };
                } else if (desc && typeof desc.get === "function") {
                  const origGetter = desc.get;
                  Object.defineProperty(exports, key, {
                    get() {
                      const fn = origGetter.call(this);
                      if (typeof fn !== "function" || /^class\s/.test(Function.prototype.toString.call(fn))) return fn;
                      return function (content, ...args) {
                        if (content && typeof content === "object") attachDvrGetter(content);
                        return fn.call(this, content, ...args);
                      };
                    },
                    enumerable: desc.enumerable,
                    configurable: true,
                  });
                }
              } catch (e) { }
            }
          }
          return res;
        };
      } else if (fnStr.includes("useCallback")) {
        modules[moduleId] = function (module, exports, require) {
          const wrappedRequire = new Proxy(require, {
            apply(target, thisArg, argArray) {
              const imported = Reflect.apply(target, thisArg, argArray);
              if (!imported || typeof imported !== "object") return imported;
              if (typeof imported.useCallback === "function") {
                return getOrCreateReactProxy(imported);
              }
              return imported;
            },
            construct(target, argArray, newTarget) {
              return Reflect.construct(target, argArray, newTarget);
            },
          });
          return origFn.call(this, module, exports, wrappedRequire);
        };
      }
    }
  }

  function hookWebpackGlobal(globalName) {
    function patchChunks(chunks) {
      for (const chunk of chunks) {
        try {
          if (Array.isArray(chunk) && chunk[1]) patchModulesForDvr(chunk[1]);
        } catch (e) { }
      }
    }

    function installHook(arr) {
      if (!arr || arr.__twitch_rewind_hooked__) return;
      arr.__twitch_rewind_hooked__ = true;

      if (Array.isArray(arr)) {
        patchChunks(arr);
      }

      const origPush = arr.push.bind(arr);
      let currentPush = function (...chunks) {
        patchChunks(chunks);
        return origPush(...chunks);
      };
      try {
        Object.defineProperty(arr, "push", {
          configurable: true,
          enumerable: true,
          get() { return currentPush; },
          set(newPush) {
            currentPush = function (...chunks) {
              patchChunks(chunks);
              return newPush.apply(this, chunks);
            };
          },
        });
      } catch (e) {
        arr.push = function (...chunks) {
          patchChunks(chunks);
          return origPush(...chunks);
        };
      }
    }

    let chunkArr = window[globalName];
    if (chunkArr && Array.isArray(chunkArr)) installHook(chunkArr);

    try {
      Object.defineProperty(window, globalName, {
        configurable: true,
        get() { return chunkArr; },
        set(val) {
          chunkArr = val;
          if (Array.isArray(val)) installHook(val);
        },
      });
    } catch (e) { }
  }

  hookWebpackGlobal("webpackChunktwitch_twilight");
  hookWebpackGlobal("webpackChunkclient_web_root");

  function shouldModifyRequest(args) {
    if (!isExtensionEnabled) return false;
    try {
      const body = args[1]?.body;
      if (typeof body !== "string" || body.length === 0) return false;
      const href = requestUrl(args[0]);
      if (!href.includes("/gql")) return false;
      if (!GQL_QUERIES_TO_MODIFY.some((q) => body.includes(q))) return false;
      const u = new URL(href, location.href);
      return u.pathname.includes("/gql");
    } catch {
      return false;
    }
  }

  const DVR_WAIT_QUERIES = ["DVRVideoIDQuery", "DVRAvailabilityQuery"];

  function shouldWaitForVodLookup(body) {
    return typeof body === "string" && DVR_WAIT_QUERIES.some((q) => body.includes(q));
  }

  function extractRequestLogin(reqItem) {
    const vars = reqItem?.variables;
    if (!vars || typeof vars !== "object") return null;
    const raw = vars.channelLogin || vars.login || vars.channel;
    return typeof raw === "string" && raw.trim() ? raw.trim().toLowerCase() : null;
  }

  function syncVodFromEntry(entry, expectedChannel, reqLogin) {
    if (!entry || typeof entry !== "object" || !expectedChannel) return false;
    if (reqLogin && reqLogin !== expectedChannel) return false;

    let changed = false;
    const seen = new Set();

    function walk(val, inheritedLogin) {
      if (!val || typeof val !== "object" || seen.has(val)) return;
      seen.add(val);

      if (Array.isArray(val)) {
        for (const item of val) walk(item, inheritedLogin);
        return;
      }

      const objLogin = typeof val.login === "string" ? val.login.toLowerCase() : inheritedLogin;
      const loginMatches = !objLogin || objLogin === expectedChannel;

      if (loginMatches && val.archiveVideo?.id && val.archiveVideo?.status === "RECORDING") {
        if (syncRecordingVodNode(val.archiveVideo)) changed = true;
      }
      if (loginMatches && val.__typename === "VideoConnection" && Array.isArray(val.edges)) {
        const recordingNode = val.edges.find((e) => e?.node?.status === "RECORDING")?.node;
        if (syncRecordingVodNode(recordingNode)) changed = true;
      }

      for (const k of Object.keys(val)) {
        walk(val[k], objLogin);
      }
    }

    walk(entry, reqLogin || null);
    return changed;
  }

  // Exact robust GQL parsing that guarantees Twitch DVR activates
  window.fetch = async function (...args) {
    const shouldMod = shouldModifyRequest(args);
    const reqBody = shouldMod ? args[1]?.body : null;
    const reqChannel = currentChannel;

    if (shouldMod && reqChannel && !currentVodId && activeVodFetchPromise && shouldWaitForVodLookup(reqBody)) {
      let timerId = null;
      try {
        await Promise.race([
          activeVodFetchPromise,
          new Promise((resolve) => {
            timerId = setTimeout(resolve, 800);
          }),
        ]);
      } catch (e) {
      } finally {
        if (timerId) clearTimeout(timerId);
      }
    }

    const response = await origFetch(...args);
    if (!shouldMod) return response;

    const text = await response.text();
    let parsed;
    try {
      parsed = JSON.parse(text, (_, val) => {
        if (val && typeof val === "object" && "currentUser" in val && !Array.isArray(val)) {
          if (val.currentUser === null) isLoggedInUser = false;
          else if (typeof val.currentUser === "object") isLoggedInUser = true;
        }
        return val;
      });
    } catch {
      return new Response(text, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    let vodChanged = false;
    if (reqChannel && reqChannel === currentChannel) {
      let reqParsed = null;
      try {
        reqParsed = JSON.parse(reqBody);
      } catch (e) { }

      if (Array.isArray(parsed) && Array.isArray(reqParsed)) {
        for (let i = 0; i < parsed.length; i++) {
          if (syncVodFromEntry(parsed[i], reqChannel, extractRequestLogin(reqParsed[i]))) {
            vodChanged = true;
          }
        }
      } else {
        const reqLogin = !Array.isArray(reqParsed) ? extractRequestLogin(reqParsed) : null;
        if (syncVodFromEntry(parsed, reqChannel, reqLogin)) {
          vodChanged = true;
        }
      }
    }

    if (vodChanged) {
      broadcastStatus();
    }

    if (!shouldForceDvr()) {
      return new Response(text, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    const body = JSON.stringify(parsed, (key, val) =>
      keysToForceEnable.has(key)
        ? true
        : key === "vodID"
          ? (currentChannel && currentVodId ? currentVodId : val)
          : val
    );

    const headers = new Headers(response.headers);
    headers.set("Content-Type", "application/json; charset=utf-8");
    headers.delete("Content-Length");
    headers.delete("Content-Encoding");

    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };

  // -------------------------------------------------------------
  // CORS-Compliant Server DVR Clip Downloader (runs in MAIN world)
  // -------------------------------------------------------------
  let activeClipDownload = false;
  let activeClipRequestId = null;
  let clipAbortController = null;

  async function fetchSegmentWithRetry(url, attempts = 3, timeoutMs = 15000, externalSignal = null) {
    let lastErr = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (externalSignal?.aborted) {
        throw new DOMException("Download cancelled", "AbortError");
      }
      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      if (externalSignal) {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await origFetch(url, {
          mode: "cors",
          credentials: "omit",
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.arrayBuffer();
      } catch (err) {
        lastErr = err;
        if (externalSignal?.aborted) {
          throw new DOMException("Download cancelled", "AbortError");
        }
        if (attempt < attempts - 1) {
          await new Promise((r) => setTimeout(r, 400));
        }
      } finally {
        clearTimeout(timer);
        if (externalSignal) {
          externalSignal.removeEventListener("abort", onExternalAbort);
        }
      }
    }
    throw new Error(`Segment fetch error: ${lastErr?.message || "timeout"}`);
  }

  function resolveHttpsUrls(baseUrl, segmentFiles, segmentUrls) {
    let urls = [];
    if (Array.isArray(segmentFiles) && baseUrl) {
      urls = segmentFiles.map((file) => new URL(file, baseUrl).href);
    } else if (Array.isArray(segmentUrls)) {
      urls = segmentUrls;
    }
    return urls.filter((u) => typeof u === "string" && u.startsWith("https://"));
  }

  function buildPartFilename(baseFilename, partIndex, totalParts, fallbackName) {
    const name = baseFilename || fallbackName;
    if (totalParts <= 1) return name;
    const dotIdx = name.lastIndexOf(".");
    const suffix = `_Part${partIndex + 1}of${totalParts}`;
    if (dotIdx > 0) {
      return `${name.slice(0, dotIdx)}${suffix}${name.slice(dotIdx)}`;
    }
    return `${name}${suffix}`;
  }

  async function handleServerClipDownload(clipData) {
    const requestId = clipData?.requestId || null;
    if (activeClipDownload) {
      window.postMessage(
        { type: "TDVR_CLIP_ERROR", error: "A clip download is already in progress", rejected: true, requestId },
        targetOrigin
      );
      return;
    }

    const { baseUrl, initMapUrl, filename, mimeType, actualDuration, isRecording, fromStart } = clipData || {};
    const rawParts = (Array.isArray(clipData?.parts) && clipData.parts.length > 0)
      ? clipData.parts
      : [{ segmentFiles: clipData?.segmentFiles, segmentUrls: clipData?.segmentUrls, initMapUrl }];

    const resolvedParts = rawParts
      .map((part) => ({
        urls: resolveHttpsUrls(baseUrl, part.segmentFiles, part.segmentUrls),
        initMapUrl: part.initMapUrl || initMapUrl || null,
      }))
      .filter((part) => part.urls.length > 0);

    if (resolvedParts.length === 0) {
      window.postMessage({ type: "TDVR_CLIP_ERROR", error: "No segments found in clip metadata", requestId }, targetOrigin);
      return;
    }

    activeClipDownload = true;
    activeClipRequestId = requestId;
    clipAbortController = new AbortController();
    const signal = clipAbortController.signal;
    const totalParts = resolvedParts.length;
    const durLabel = actualDuration >= 60 ? `${Math.round(actualDuration / 60)}m` : `${actualDuration}s`;
    const defaultExt = mimeType === "video/mp2t" ? "ts" : "mp4";
    const defaultName = fromStart
      ? `TwitchDVR_Full_${durLabel}.${defaultExt}`
      : (isRecording ? `TwitchDVR_Recording_${durLabel}.${defaultExt}` : `TwitchDVR_Clip_${durLabel}.${defaultExt}`);
    const initCache = new Map();

    try {
      for (let partIdx = 0; partIdx < totalParts; partIdx++) {
        if (signal.aborted) {
          throw new DOMException("Download cancelled", "AbortError");
        }

        const part = resolvedParts[partIdx];
        let initBuffer = null;
        if (part.initMapUrl) {
          if (typeof part.initMapUrl !== "string" || !part.initMapUrl.startsWith("https://")) {
            throw new Error("Invalid init segment URL");
          }
          if (initCache.has(part.initMapUrl)) {
            initBuffer = initCache.get(part.initMapUrl);
          } else {
            initBuffer = await fetchSegmentWithRetry(part.initMapUrl, 3, 15000, signal);
            initCache.set(part.initMapUrl, initBuffer);
          }
        }

        const totalSegments = part.urls.length;
        const buffers = new Array(totalSegments);
        let nextIdx = 0;
        let completed = 0;
        let lastReportedPct = -1;
        const concurrency = Math.min(6, totalSegments);

        async function worker() {
          while (nextIdx < totalSegments) {
            if (signal.aborted) {
              throw new DOMException("Download cancelled", "AbortError");
            }
            const idx = nextIdx++;
            buffers[idx] = await fetchSegmentWithRetry(part.urls[idx], 3, 15000, signal);
            completed++;
            const pct = Math.round((completed / totalSegments) * 100);
            if (!signal.aborted && pct !== lastReportedPct) {
              lastReportedPct = pct;
              window.postMessage({
                type: "TDVR_CLIP_PROGRESS",
                requestId,
                percent: pct,
                partIndex: partIdx + 1,
                totalParts,
                isRecording: Boolean(isRecording),
                fromStart: Boolean(fromStart),
              }, targetOrigin);
            }
          }
        }

        await Promise.all(Array.from({ length: concurrency }, () => worker()));

        const blobParts = initBuffer ? [initBuffer, ...buffers] : buffers;
        const blob = new Blob(blobParts, { type: mimeType || "video/mp4" });
        buffers.length = 0;

        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = blobUrl;
        a.download = buildPartFilename(filename, partIdx, totalParts, defaultName);
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
          a.remove();
          URL.revokeObjectURL(blobUrl);
        }, 15000);

        if (partIdx < totalParts - 1) {
          await new Promise((r) => setTimeout(r, 1200));
        }
      }

      window.postMessage({
        type: "TDVR_CLIP_COMPLETE",
        requestId,
        filename: filename || defaultName,
        actualDuration,
        totalParts,
        isRewound: Boolean(clipData?.isRewound),
        targetEndTime: clipData?.targetEndTime || null,
        isRecording: Boolean(isRecording),
        fromStart: Boolean(fromStart),
      }, targetOrigin);
    } catch (err) {
      const cancelled = Boolean(signal.aborted);
      if (!cancelled && clipAbortController) {
        clipAbortController.abort();
      }
      if (!cancelled) {
        console.error(LOG_PREFIX, "Server segment download error:", err);
      }
      window.postMessage({
        type: "TDVR_CLIP_ERROR",
        requestId,
        error: cancelled ? "Download cancelled" : (err?.message || String(err)),
        cancelled,
        fromStart: Boolean(fromStart),
      }, targetOrigin);
    } finally {
      activeClipDownload = false;
      activeClipRequestId = null;
      clipAbortController = null;
    }
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data) return;
    if (e.data.type === "TDVR_DOWNLOAD_SERVER_CLIP") {
      handleServerClipDownload(e.data.clipData);
    } else if (e.data.type === "TDVR_CANCEL_SERVER_CLIP") {
      if (clipAbortController && (!e.data.requestId || e.data.requestId === activeClipRequestId)) {
        clipAbortController.abort();
      }
    }
  });
})();
