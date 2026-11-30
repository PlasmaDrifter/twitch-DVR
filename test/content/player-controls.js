// player-controls.js
// Twitch DVR - In-player controls:
// - All DVR controls (Rewind buttons, Live badge, Forward buttons, Clip, REC, Speed) centered in player controls bar
// - Compact speed control with popup flyout (fullscreen-aware)
// - Clean LIVE / GO LIVE badge without timestamps
(function () {
  const QUICK_SEEK_INTERVALS = [
    { key: "30s", seconds: 30, label: "30s", title: "30s" },
    { key: "1m", seconds: 60, label: "1m", title: "1 min" },
    { key: "3m", seconds: 180, label: "3m", title: "3 min" },
    { key: "5m", seconds: 300, label: "5m", title: "5 min" },
    { key: "10m", seconds: 600, label: "10m", title: "10 min" },
    { key: "30m", seconds: 1800, label: "30m", title: "30 min" },
  ];

  const DEFAULT_SEEK_BUTTONS = { "30s": false, "1m": true, "3m": false, "5m": true, "10m": false, "30m": false };

  const UI_CONTROL_KEYS = new Set([
    "enabled",
    "enablePlayerButtons",
    "enableSpeedButton",
    "enableClipButton",
    "enableRecordButton",
    "enableFullStreamButton",
    "clipDurationSeconds",
    "rewindButtons",
    "forwardButtons",
  ]);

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
  const SPEED_OPTIONS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
  const SVG_NS = "http://www.w3.org/2000/svg";
  const targetOrigin = window.location.origin && window.location.origin !== "null" ? window.location.origin : "*";

  let settings = {
    enabled: true,
    enablePlayerButtons: true,
    enableSpeedButton: true,
    enableClipButton: true,
    enableRecordButton: true,
    enableFullStreamButton: false,
    clipDurationSeconds: 120,
    recordingBitrate: 8500000,
    enableHotkeys: true,
    seekStepSeconds: 10,
    continueVodOnOffline: true,
    rewindButtons: { ...DEFAULT_SEEK_BUTTONS },
    forwardButtons: { ...DEFAULT_SEEK_BUTTONS },
  };

  let targetSpeed = 1.0;
  let hudTimeout = null;
  let lastRewoundState = null;
  let activeChannel = getChannelName();
  let controlsWereInjected = false;
  let injectionScheduled = false;
  const OFFLINE_RETRY_DELAYS_MS = [2000, 3000, 3000, 4000, 4000, 5000];
  let lastDvrSnapshot = null;
  let lastDvrVideoEl = null;
  let liveEdgeClearTicks = 0;
  let offlineCheckTimer = null;
  let offlineCheckInFlight = false;
  let offlineContinuationHandledForVod = null;
  let continuationCountdownTimer = null;
  let lastSeekTransitionAt = 0;

  function getChannelName() {
    const parts = window.location.pathname.split("/").filter(Boolean);
    if (!parts.length) return "";
    const first = parts[0].toLowerCase();
    if (RESERVED_PATHS.has(first)) return "";
    if (parts[1] && NON_LIVE_SUBPATHS.has(parts[1].toLowerCase())) return "";
    return first;
  }

  function isLiveChannelPage() {
    return Boolean(getChannelName());
  }

  function loadInitialSettings() {
    chrome.storage.local.get(
      {
        enabled: true,
        enablePlayerButtons: true,
        enableSpeedButton: true,
        enableClipButton: true,
        enableRecordButton: true,
        enableFullStreamButton: false,
        clipDurationSeconds: 120,
        recordingBitrate: 8500000,
        enableHotkeys: true,
        seekStepSeconds: 10,
        continueVodOnOffline: true,
        rewindButtons: { ...DEFAULT_SEEK_BUTTONS },
        forwardButtons: { ...DEFAULT_SEEK_BUTTONS },
      },
      (res) => {
        settings = { ...settings, ...res };
        if (settings.enabled && isLiveChannelPage()) {
          const video = getActiveVideo();
          if (video) bindVideoEvents(video);
        }
        if (!settings.enabled || !settings.enablePlayerButtons || !isLiveChannelPage()) {
          removeInjectedControls();
        } else {
          removeInjectedControls();
          scheduleInjection();
        }
      }
    );
  }

  loadInitialSettings();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;

    let uiNeedsRebuild = false;
    for (const [key, change] of Object.entries(changes)) {
      if (!(key in settings)) continue;
      settings[key] = change.newValue;
      if (UI_CONTROL_KEYS.has(key)) {
        uiNeedsRebuild = true;
      }
    }

    if (!settings.enabled) {
      targetSpeed = 1.0;
      const video = getActiveVideo();
      if (video && video.playbackRate !== 1.0) {
        video.playbackRate = 1.0;
      }
      resetOfflineTracking();
      removeInjectedControls();
      return;
    }

    if (settings.continueVodOnOffline === false) {
      resetOfflineTracking();
    }

    if (uiNeedsRebuild) {
      removeInjectedControls();
      if (settings.enablePlayerButtons && isLiveChannelPage()) {
        scheduleInjection();
      }
    }
  });

  function getActiveVideo() {
    return document.querySelector(".video-player video, [data-a-target='video-player'] video, video");
  }

  function getPlayerRoot(video) {
    return (
      video?.closest('.video-player, [data-a-target="video-player"]') ||
      document.querySelector('.video-player, [data-a-target="video-player"]') ||
      document
    );
  }

  function getLiveEdge(video) {
    if (!video) return null;
    try {
      let maxEdge = null;
      if (video.seekable && video.seekable.length > 0) {
        const end = video.seekable.end(video.seekable.length - 1);
        if (isFinite(end) && end > 0 && end < 1e7) {
          maxEdge = end;
        }
      }
      if (isFinite(video.duration) && video.duration > 0 && video.duration < 1e7) {
        maxEdge = maxEdge !== null ? Math.max(maxEdge, video.duration) : video.duration;
      }
      return maxEdge;
    } catch (e) { }
    return null;
  }

  function getBroadcastElapsedSeconds() {
    const createdAt = document.documentElement.dataset.twitchDvrCreatedAt;
    if (!createdAt) return null;
    const createdAtMs = Date.parse(createdAt);
    if (!isFinite(createdAtMs) || createdAtMs <= 0) return null;
    const elapsed = (Date.now() - createdAtMs) / 1000;
    return elapsed > 0 ? elapsed : null;
  }

  function createSvgElement(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [key, val] of Object.entries(attrs)) {
      el.setAttribute(key, val);
    }
    return el;
  }

  function showHud(text, durationMs) {
    let hud = document.getElementById("twitch-dvr-hud");
    const targetContainer =
      document.querySelector(".video-player, [data-a-target='video-player']") || document.body;

    if (!hud) {
      hud = document.createElement("div");
      hud.id = "twitch-dvr-hud";
      hud.className = "twitch-dvr-hud";
      targetContainer.appendChild(hud);
    } else if (hud.parentElement !== targetContainer) {
      targetContainer.appendChild(hud);
    }

    hud.textContent = text;
    hud.classList.add("visible");

    if (hudTimeout) clearTimeout(hudTimeout);
    const timeout = durationMs || (text.includes("failed") || text.includes("unavailable") ? 3500 : 1800);
    hudTimeout = setTimeout(() => {
      hud.classList.remove("visible");
    }, timeout);
  }

  function getSeekbarElement(playerRoot) {
    const root = playerRoot || document;
    const selectors = [
      '[data-test-selector="seekbar-interaction-area__interactionArea"]',
      '[data-a-target="player-seekbar"]',
      '[role="slider"]',
      '.player-seek-bar',
    ];
    for (const sel of selectors) {
      const el = root.querySelector(sel);
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width > 10 && r.height > 0) return { el, rect: r };
      }
    }
    return null;
  }

  function dispatchSeekbarClick(seekbar, clientX, clientY) {
    const opts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX,
      clientY,
      button: 0,
      buttons: 1,
    };
    try {
      seekbar.dispatchEvent(new PointerEvent("pointerdown", { ...opts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
      seekbar.dispatchEvent(new MouseEvent("mousedown", opts));
      seekbar.dispatchEvent(new PointerEvent("pointerup", { ...opts, buttons: 0 }));
      seekbar.dispatchEvent(new MouseEvent("mouseup", { ...opts, buttons: 0 }));
      seekbar.dispatchEvent(new MouseEvent("click", { ...opts, buttons: 0 }));
    } catch (e) { }
  }

  function formatDeltaText(deltaSeconds) {
    const symbol = deltaSeconds < 0 ? "«" : "»";
    const abs = Math.abs(deltaSeconds);
    if (abs >= 60 && abs % 60 === 0) {
      return `${symbol} ${abs / 60}m`;
    }
    return `${symbol} ${abs}s`;
  }

  function hasSkipToLiveButton(playerRoot) {
    const root = playerRoot || document;
    if (
      root.querySelector('button[aria-label="Skip to Live"]') ||
      root.querySelector('button[data-a-target="player-skip-to-live-button"]')
    ) {
      return true;
    }
    const candidateBtns = root.querySelectorAll('.live-indicator-container button, button[data-a-target="player-live-button"]');
    for (const btn of candidateBtns) {
      if (btn.disabled || btn.getAttribute("aria-disabled") === "true") continue;
      const label = (btn.getAttribute("aria-label") || btn.textContent || "").trim();
      if (/skip\s*to\s*live|go\s*live/i.test(label)) return true;
    }
    return false;
  }

  function isInDvrMode(video, playerRoot) {
    if (hasSkipToLiveButton(playerRoot)) return true;
    if (video && isFinite(video.duration) && video.duration > 0 && video.duration < 1e7) {
      return true;
    }
    return false;
  }

  function checkIfRewound(video) {
    const playerRoot = getPlayerRoot(video);
    if (hasSkipToLiveButton(playerRoot)) return true;
    if (video && isFinite(video.currentTime)) {
      const liveEdge = getLiveEdge(video);
      if (liveEdge !== null) {
        return (liveEdge - video.currentTime) > 4;
      }
    }
    return false;
  }

  function seekRelative(deltaSeconds) {
    const video = getActiveVideo();
    const playerRoot = getPlayerRoot(video);
    const inDvr = isInDvrMode(video, playerRoot);

    if (inDvr && video && isFinite(video.currentTime)) {
      const liveEdge = getLiveEdge(video);
      const maxTime = liveEdge !== null ? liveEdge : (isFinite(video.duration) && video.duration < 1e7 ? video.duration : null);

      if (deltaSeconds > 0 && maxTime && video.currentTime + deltaSeconds >= maxTime - 2) {
        jumpToLive();
        return;
      }

      const clampMax = maxTime || (video.currentTime + Math.max(0, deltaSeconds));
      const minTime = (video.seekable && video.seekable.length > 0 && isFinite(video.seekable.start(0)))
        ? Math.min(video.seekable.start(0), video.currentTime)
        : 0;
      video.currentTime = Math.max(minTime, Math.min(clampMax, video.currentTime + deltaSeconds));
      setTimeout(() => updateLiveBadge(video), 50);

      showHud(formatDeltaText(deltaSeconds));
      return;
    }

    if (deltaSeconds > 0) {
      if (checkIfRewound(video)) {
        jumpToLive();
      } else {
        showHud("Live");
      }
      return;
    }

    // In live MSE mode and seeking backward: reveal controls if collapsed and click seekbar into DVR mode
    let seekbarHit = getSeekbarElement(playerRoot);
    if (!seekbarHit && playerRoot && playerRoot !== document) {
      try {
        playerRoot.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true }));
      } catch (e) { }
      seekbarHit = getSeekbarElement(playerRoot);
    }

    if (seekbarHit) {
      const { el: seekbar, rect } = seekbarHit;
      let streamDuration = null;

      const createdAt = document.documentElement.dataset.twitchDvrCreatedAt;
      if (createdAt) {
        const startMs = new Date(createdAt).getTime();
        if (!isNaN(startMs) && startMs > 0) {
          const elSec = (Date.now() - startMs) / 1000;
          if (elSec > 10) streamDuration = elSec;
        }
      }

      if (!streamDuration) {
        const liveEdge = getLiveEdge(video);
        if (liveEdge !== null && liveEdge > 10) {
          streamDuration = liveEdge;
        }
      }

      // If paused slightly behind live in MSE mode, factor offsetFromLive into rewind target
      let effectiveDelta = deltaSeconds;
      if (video && isFinite(video.currentTime)) {
        const liveEdge = getLiveEdge(video);
        if (liveEdge !== null && liveEdge > video.currentTime) {
          effectiveDelta -= (liveEdge - video.currentTime);
        }
      }

      let clientX;
      if (streamDuration && streamDuration > 10) {
        const targetTime = Math.max(0, streamDuration + effectiveDelta);
        const fraction = Math.max(0.005, Math.min(0.998, targetTime / streamDuration));
        clientX = Math.max(rect.left + 1, Math.min(rect.right - 2, Math.round(rect.left + fraction * rect.width)));
      } else {
        const pxOffset = Math.min(rect.width * 0.8, Math.max(25, Math.abs(effectiveDelta) * 2));
        clientX = Math.max(rect.left + 1, Math.round(rect.right - pxOffset));
      }

      const clientY = Math.round(rect.top + rect.height / 2);
      lastSeekTransitionAt = Date.now();
      dispatchSeekbarClick(seekbar, clientX, clientY);

      setTimeout(() => {
        const vid = getActiveVideo();
        if (vid && isFinite(vid.currentTime)) {
          if (!vid.__twitch_dvr_bound__) bindVideoEvents(vid);
          updateLiveBadge(vid);
          updateDvrSnapshot(vid, { fromPause: Boolean(vid.paused) });
        }
      }, 300);

      showHud(formatDeltaText(deltaSeconds));
      return;
    }

    if (video && isFinite(video.currentTime) && video.seekable && video.seekable.length > 0) {
      const start = video.seekable.start(0);
      if (video.currentTime + deltaSeconds >= start) {
        video.currentTime = Math.max(start, video.currentTime + deltaSeconds);
        showHud(formatDeltaText(deltaSeconds));
        return;
      }
    }

    showHud("Move mouse over player to unlock seekbar");
  }

  function renderLiveBadgeDOM(btn, isRewound) {
    btn.textContent = "";
    if (isRewound) {
      btn.className = "tdvr-live-badge rewound";
      const icon = document.createElement("span");
      icon.className = "tdvr-live-icon";
      icon.textContent = "↺";
      const label = document.createElement("span");
      label.className = "tdvr-live-label";
      label.textContent = "GO LIVE";
      btn.append(icon, label);
      btn.title = "Behind live stream. Click to jump to live edge!";
    } else {
      btn.className = "tdvr-live-badge in-sync";
      const dot = document.createElement("span");
      dot.className = "tdvr-radar-dot";
      const label = document.createElement("span");
      label.className = "tdvr-live-label";
      label.textContent = "LIVE";
      btn.append(dot, label);
      btn.title = "Live Edge (In Sync)";
    }
  }

  function jumpToLive() {
    const video = getActiveVideo();
    const playerRoot = getPlayerRoot(video);

    const nativeSkipBtn =
      playerRoot.querySelector('button[aria-label="Skip to Live"]') ||
      playerRoot.querySelector('button[data-a-target="player-skip-to-live-button"]') ||
      (hasSkipToLiveButton(playerRoot)
        ? playerRoot.querySelector('.live-indicator-container button, button[data-a-target="player-live-button"]')
        : null);

    if (nativeSkipBtn) {
      try { nativeSkipBtn.click(); } catch (e) { }
    } else {
      const seekbarHit = getSeekbarElement(playerRoot);
      if (seekbarHit) {
        const { el: seekbar, rect } = seekbarHit;
        dispatchSeekbarClick(seekbar, Math.round(rect.right - 1), Math.round(rect.top + rect.height / 2));
      } else if (video) {
        const liveEdge = getLiveEdge(video);
        if (liveEdge !== null) {
          video.currentTime = liveEdge;
        }
      }
    }

    setPlaybackSpeed(1.0, { silent: true });
    resetOfflineTracking();

    const liveBtn = document.getElementById("tdvr-live-badge");
    if (liveBtn) {
      lastRewoundState = false;
      renderLiveBadgeDOM(liveBtn, false);
    }

    showHud("Live");
  }

  function setPlaybackSpeed(speed, { silent = false } = {}) {
    targetSpeed = speed;
    const video = getActiveVideo();
    if (video && video.playbackRate !== speed) {
      video.playbackRate = speed;
    }

    const triggerText = document.getElementById("tdvr-speed-trigger-text");
    if (triggerText) {
      triggerText.textContent = `${speed}x`;
    }

    document.querySelectorAll(".tdvr-speed-menu-item").forEach((item) => {
      const s = parseFloat(item.dataset.speed);
      if (Math.abs(s - speed) < 0.05) {
        item.classList.add("active");
      } else {
        item.classList.remove("active");
      }
    });

    const twitchMenuItemVal = document.getElementById("tdvr-twitch-settings-speed-val");
    if (twitchMenuItemVal) {
      twitchMenuItemVal.textContent = `${speed}x`;
    }

    if (!silent) {
      showHud(`Speed: ${speed}x`);
    }
  }

  function bindVideoEvents(video) {
    if (!video || video.__twitch_dvr_bound__) return;
    video.__twitch_dvr_bound__ = true;

    video.addEventListener("ratechange", () => {
      if (targetSpeed !== 1.0 && video.playbackRate !== targetSpeed) {
        const playerRoot = getPlayerRoot(video);
        const liveEdge = getLiveEdge(video);
        const atLive = !isInDvrMode(video, playerRoot) || (liveEdge !== null && liveEdge - video.currentTime < 2);
        if (atLive) {
          setPlaybackSpeed(1.0);
        } else {
          video.playbackRate = targetSpeed;
        }
      }
    });

    let lastUpdateTick = 0;
    video.addEventListener("timeupdate", () => {
      const now = performance.now();
      if (now - lastUpdateTick < 1000) return;
      lastUpdateTick = now;
      updateLiveBadge(video);
      updateDvrSnapshot(video);

      if (targetSpeed !== 1.0) {
        const playerRoot = getPlayerRoot(video);
        const liveEdge = getLiveEdge(video);
        const atLive = !isInDvrMode(video, playerRoot) || (liveEdge !== null && liveEdge - video.currentTime < 2);
        if (atLive) {
          setPlaybackSpeed(1.0);
        }
      }
    });

    video.addEventListener("seeked", () => {
      updateDvrSnapshot(video);
    });

    video.addEventListener("pause", () => {
      updateDvrSnapshot(video, { fromPause: true });
    });

    const onVideoDrop = (e) => {
      if (
        e?.type === "emptied" &&
        Date.now() - lastSeekTransitionAt < 2500 &&
        !hasOfflineOrRaidOverlay()
      ) {
        return;
      }
      if (
        settings.enabled &&
        ((settings.continueVodOnOffline !== false && lastDvrSnapshot) ||
          (isRecordingLive && recordingChannel === activeChannel))
      ) {
        maybeScheduleOfflineCheck();
      }
    };
    video.addEventListener("ended", onVideoDrop);
    video.addEventListener("emptied", onVideoDrop);
    video.addEventListener("error", onVideoDrop);
    video.addEventListener("abort", onVideoDrop);

    if (settings.enabled && isLiveChannelPage()) {
      updateDvrSnapshot(video, { fromPause: Boolean(video.paused) });
    }
  }

  function updateLiveBadge(video) {
    const liveBtn = document.getElementById("tdvr-live-badge");
    if (!liveBtn) return;

    if (!video) {
      if (liveBtn.style.display !== "none") liveBtn.style.display = "none";
      return;
    }

    if (liveBtn.style.display !== "inline-flex") liveBtn.style.display = "inline-flex";

    const isRewound = checkIfRewound(video);

    if (isRewound !== lastRewoundState) {
      lastRewoundState = isRewound;
      renderLiveBadgeDOM(liveBtn, isRewound);
    }
  }

  function removeInjectedControls() {
    const centerControls = document.getElementById("tdvr-center-controls");
    if (centerControls) centerControls.remove();

    const speedMenu = document.getElementById("tdvr-speed-flyout");
    if (speedMenu) speedMenu.remove();

    const settingsRow = document.getElementById("tdvr-twitch-settings-speed-row");
    if (settingsRow) settingsRow.remove();

    const hud = document.getElementById("twitch-dvr-hud");
    if (hud) hud.remove();

    controlsWereInjected = false;
    lastRewoundState = null;
  }

  // -------------------------------------------------------------
  // Offline VOD Continuation (Option 2)
  // -------------------------------------------------------------
  function formatVodQueryTimestamp(totalSec) {
    const sec = Math.max(0, Math.floor(totalSec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}h${m}m${s}s`;
    if (m > 0) return `${m}m${s}s`;
    return `${s}s`;
  }

  function hasOfflineOrRaidOverlay() {
    return Boolean(
      document.querySelector(
        '[data-a-target="player-overlay-offline"], [data-test-selector="channel-offline-banner"], [data-a-target="raid-banner"], [data-a-target="home-offline-hero"], [data-a-target="stream-offline-indicator"], .channel-status-info--offline, .home-offline-hero, .offline-embeds--wrapper'
      )
    );
  }

  function hasOfflineDropSignal(video, snapshot) {
    if (!video || video.ended || Boolean(video.error) || hasOfflineOrRaidOverlay()) {
      return true;
    }
    if (controlsWereInjected && !document.getElementById("tdvr-center-controls")) {
      return true;
    }
    if (snapshot?.isDvrMode) {
      if (lastDvrVideoEl && video !== lastDvrVideoEl) return true;
      if (!isInDvrMode(video, getPlayerRoot(video))) return true;
    }
    return false;
  }

  function cancelOfflineContinuationBanner() {
    if (continuationCountdownTimer) {
      clearInterval(continuationCountdownTimer);
      continuationCountdownTimer = null;
    }
    const banner = document.getElementById("tdvr-vod-continue-banner");
    if (banner) banner.remove();
  }

  function clearOfflineCheckTimer() {
    if (offlineCheckTimer) {
      clearTimeout(offlineCheckTimer);
      offlineCheckTimer = null;
    }
  }

  function resetOfflineTracking() {
    clearOfflineCheckTimer();
    offlineCheckInFlight = false;
    lastDvrSnapshot = null;
    lastDvrVideoEl = null;
    liveEdgeClearTicks = 0;
    cancelOfflineContinuationBanner();
  }

  function updateDvrSnapshot(video, { fromPause = false } = {}) {
    if (!settings.enabled || settings.continueVodOnOffline === false || !isLiveChannelPage() || !video) return;
    if (!activeChannel) return;

    const vodId = document.documentElement.dataset.twitchDvrVodId || null;
    const playerRoot = getPlayerRoot(video);
    const inDvr = isInDvrMode(video, playerRoot);
    const skipToLiveActive = hasSkipToLiveButton(playerRoot);
    const liveEdge = getLiveEdge(video);
    const finiteDuration =
      isFinite(video.duration) && video.duration > 0 && video.duration < 1e7 ? video.duration : null;
    const curr = isFinite(video.currentTime) ? video.currentTime : null;
    if (curr === null) return;

    const playerHealthyForClear =
      !video.paused &&
      !video.ended &&
      !video.error &&
      video.readyState >= 3 &&
      !hasOfflineOrRaidOverlay() &&
      (!lastDvrVideoEl || video === lastDvrVideoEl);

    if (inDvr) {
      let referenceEdge = liveEdge;
      if (finiteDuration === null && skipToLiveActive) {
        const elapsed = getBroadcastElapsedSeconds();
        if (elapsed !== null && elapsed >= curr) {
          referenceEdge = referenceEdge !== null ? Math.max(referenceEdge, elapsed) : elapsed;
        }
      }

      const offsetFromLive = referenceEdge !== null ? Math.max(0, referenceEdge - curr) : null;
      const clearlyAtDvrEdge =
        !skipToLiveActive &&
        ((finiteDuration !== null && finiteDuration - curr <= 4) ||
          (offsetFromLive !== null && offsetFromLive <= 5));

      if (clearlyAtDvrEdge) {
        if (playerHealthyForClear && lastDvrSnapshot) {
          liveEdgeClearTicks += 1;
          if (liveEdgeClearTicks >= 3) {
            lastDvrSnapshot = null;
            lastDvrVideoEl = null;
            liveEdgeClearTicks = 0;
          }
        }
      } else if (skipToLiveActive || (curr > 0 && (offsetFromLive === null || offsetFromLive > 6))) {
        liveEdgeClearTicks = 0;
        lastDvrVideoEl = video;
        lastDvrSnapshot = {
          channel: activeChannel,
          vodId,
          positionSec: Math.floor(curr),
          offsetFromLive,
          isDvrMode: true,
        };
      }
      return;
    }

    // Live MSE mode: snapshot paused timestamp so long pauses before offline can still continue
    if (fromPause) {
      const broadcastElapsed = getBroadcastElapsedSeconds();
      if (broadcastElapsed !== null) {
        const mseOffset = liveEdge !== null ? Math.max(0, liveEdge - curr) : 0;
        const approxPos = Math.max(0, Math.floor(broadcastElapsed - mseOffset));
        if (approxPos > 15) {
          liveEdgeClearTicks = 0;
          lastDvrVideoEl = video;
          lastDvrSnapshot = {
            channel: activeChannel,
            vodId,
            positionSec: approxPos,
            offsetFromLive: mseOffset,
            isDvrMode: false,
            pausedAtMs: Date.now(),
          };
        }
      }
    } else if (playerHealthyForClear && lastDvrSnapshot) {
      const offsetFromLive = liveEdge !== null ? Math.max(0, liveEdge - curr) : 0;
      if (offsetFromLive <= 8) {
        liveEdgeClearTicks += 1;
        if (liveEdgeClearTicks >= 3) {
          lastDvrSnapshot = null;
          lastDvrVideoEl = null;
          liveEdgeClearTicks = 0;
        }
      }
    }
  }

  function showVodContinuationBanner(snapshotChannel, vodId, resumeSec) {
    cancelOfflineContinuationBanner();
    const timeParam = formatVodQueryTimestamp(resumeSec);
    const targetUrl = `https://www.twitch.tv/videos/${encodeURIComponent(vodId)}?t=${timeParam}`;
    const host = document.fullscreenElement || document.body;
    if (!host) return;

    let secondsLeft = 3;
    const banner = document.createElement("div");
    banner.id = "tdvr-vod-continue-banner";
    banner.className = "tdvr-vod-continue-banner";

    const messageSpan = document.createElement("span");
    const updateMsg = () => {
      messageSpan.textContent = `Stream went offline. Continuing VOD at ${timeParam} in ${secondsLeft}s`;
    };
    updateMsg();

    const actions = document.createElement("div");
    actions.className = "tdvr-vod-continue-actions";

    const continueBtn = document.createElement("button");
    continueBtn.type = "button";
    continueBtn.className = "tdvr-vod-continue-btn primary";
    continueBtn.textContent = "Continue Now";
    continueBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cancelOfflineContinuationBanner();
      window.location.assign(targetUrl);
    });

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "tdvr-vod-continue-btn";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cancelOfflineContinuationBanner();
    });

    actions.append(continueBtn, cancelBtn);
    banner.append(messageSpan, actions);
    host.appendChild(banner);

    continuationCountdownTimer = setInterval(() => {
      if (
        getChannelName() !== snapshotChannel ||
        !settings.enabled ||
        settings.continueVodOnOffline === false ||
        isRecordingLive ||
        activeServerDownloadPromise
      ) {
        cancelOfflineContinuationBanner();
        return;
      }
      secondsLeft -= 1;
      if (secondsLeft <= 0) {
        cancelOfflineContinuationBanner();
        window.location.assign(targetUrl);
      } else {
        updateMsg();
      }
    }, 1000);
  }

  function queryVodContinuation(channel, vodId) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "CHECK_VOD_CONTINUATION", channel, vodId }, (res) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(res || null);
      });
    });
  }

  async function waitForActiveDownloadWithGrace() {
    if (!activeServerDownloadPromise) return;
    try {
      await activeServerDownloadPromise;
      await new Promise((r) => setTimeout(r, 1000));
    } catch (e) { }
  }

  async function runOfflineContinuationCheck(snapshot, offlineAttempt = 0, vodAttempt = 0) {
    const handledKey = snapshot.vodId || `live:${snapshot.channel}`;
    let scheduledRetry = false;
    clearOfflineCheckTimer();
    try {
      if (
        !settings.enabled ||
        getChannelName() !== snapshot.channel ||
        offlineContinuationHandledForVod === handledKey
      ) {
        return;
      }

      const res = await queryVodContinuation(snapshot.channel, snapshot.vodId);
      if (
        !res ||
        !res.success ||
        getChannelName() !== snapshot.channel ||
        offlineContinuationHandledForVod === handledKey
      ) {
        return;
      }

      let currentRes = res;
      if (!currentRes.isOffline) {
        if (snapshot.hasDvrSnapshot && (!lastDvrSnapshot || lastDvrSnapshot.channel !== snapshot.channel)) {
          return;
        }
        const v = getActiveVideo();
        const stillInterrupted = hasOfflineDropSignal(v, snapshot) || (v && v.readyState < 2);
        if (stillInterrupted && offlineAttempt < OFFLINE_RETRY_DELAYS_MS.length) {
          const delayMs = OFFLINE_RETRY_DELAYS_MS[offlineAttempt];
          scheduledRetry = true;
          offlineCheckTimer = setTimeout(() => {
            offlineCheckTimer = null;
            runOfflineContinuationCheck(snapshot, offlineAttempt + 1, vodAttempt);
          }, delayMs);
          return;
        }
        return;
      }

      const targetVodId = currentRes.resolvedVodId || snapshot.vodId || document.documentElement.dataset.twitchDvrVodId || null;

      // 1. Auto-stop and finish saving any active recording (or wait for in-flight download) before continuing
      if (isRecordingLive && recordingChannel === snapshot.channel) {
        await stopLiveRecording();
        await new Promise((r) => setTimeout(r, 1000));
        if (snapshot.hasDvrSnapshot && targetVodId && !currentRes.vodReady) {
          const refreshed = await queryVodContinuation(snapshot.channel, targetVodId);
          if (refreshed?.success) currentRes = refreshed;
        }
      } else if (activeServerDownloadPromise) {
        await waitForActiveDownloadWithGrace();
      }

      if (
        !settings.enabled ||
        getChannelName() !== snapshot.channel ||
        offlineContinuationHandledForVod === handledKey
      ) {
        return;
      }

      const finalVodId = currentRes.resolvedVodId || targetVodId;
      if (!snapshot.hasDvrSnapshot || settings.continueVodOnOffline === false || !finalVodId) {
        offlineContinuationHandledForVod = handledKey;
        return;
      }

      if (!currentRes.vodReady) {
        if (vodAttempt < 3) {
          scheduledRetry = true;
          offlineCheckTimer = setTimeout(() => {
            offlineCheckTimer = null;
            runOfflineContinuationCheck({ ...snapshot, vodId: finalVodId }, offlineAttempt, vodAttempt + 1);
          }, 2500);
          return;
        }
        offlineContinuationHandledForVod = handledKey;
        showHud("Stream ended (VOD unavailable for continuation)", 3500);
        return;
      }

      const clearlyRewound = typeof snapshot.offsetFromLive === "number" && snapshot.offsetFromLive > 20;
      if (
        !clearlyRewound &&
        typeof currentRes.lengthSeconds === "number" &&
        currentRes.lengthSeconds > 0 &&
        snapshot.positionSec >= currentRes.lengthSeconds - 10
      ) {
        offlineContinuationHandledForVod = handledKey;
        showHud("Reached end of stream");
        return;
      }

      offlineContinuationHandledForVod = handledKey;
      const resumeSec = Math.max(0, snapshot.positionSec - 2);
      showVodContinuationBanner(snapshot.channel, finalVodId, resumeSec);
    } catch (err) {
      console.error("[Twitch DVR] Offline check error:", err);
    } finally {
      if (!scheduledRetry) {
        offlineCheckInFlight = false;
      }
    }
  }

  function maybeScheduleOfflineCheck() {
    if (!settings.enabled) return;

    const hasRewoundSnapshot = Boolean(
      settings.continueVodOnOffline !== false &&
      lastDvrSnapshot &&
      lastDvrSnapshot.channel === activeChannel
    );
    const hasActiveRec = Boolean(isRecordingLive && recordingChannel === activeChannel);
    if (!hasRewoundSnapshot && !hasActiveRec) return;

    if (
      hasRewoundSnapshot &&
      !lastDvrSnapshot.isDvrMode &&
      !hasOfflineOrRaidOverlay() &&
      Date.now() - (lastDvrSnapshot.pausedAtMs || 0) <= 12000 &&
      !hasActiveRec
    ) {
      return;
    }

    const snapshot = hasRewoundSnapshot
      ? { ...lastDvrSnapshot, hasDvrSnapshot: true }
      : {
          channel: recordingChannel,
          vodId: recordingVodId || document.documentElement.dataset.twitchDvrVodId || null,
          positionSec: 0,
          hasDvrSnapshot: false,
        };
    const handledKey = snapshot.vodId || `live:${snapshot.channel}`;
    if (offlineContinuationHandledForVod === handledKey) return;
    if (offlineCheckInFlight || offlineCheckTimer || document.getElementById("tdvr-vod-continue-banner")) return;

    offlineCheckTimer = setTimeout(() => {
      offlineCheckTimer = null;
      if (!settings.enabled || getChannelName() !== snapshot.channel) {
        return;
      }

      const v = getActiveVideo();
      const playerStillHealthy =
        Boolean(v) &&
        !v.paused &&
        v.readyState >= 3 &&
        !hasOfflineDropSignal(v, snapshot);

      if (playerStillHealthy) return;

      offlineCheckInFlight = true;
      runOfflineContinuationCheck(snapshot, 0, 0);
    }, 800);
  }

  // -------------------------------------------------------------
  // Speed Popup Flyout (fullscreen-compatible)
  // -------------------------------------------------------------
  function closeSpeedFlyout() {
    const flyout = document.getElementById("tdvr-speed-flyout");
    if (flyout) flyout.classList.remove("visible");
  }

  function toggleSpeedFlyout(e) {
    if (e) e.stopPropagation();
    const host = document.fullscreenElement || document.body;
    let flyout = document.getElementById("tdvr-speed-flyout");
    if (!flyout) {
      flyout = createSpeedFlyout();
      host.appendChild(flyout);
    } else if (flyout.parentElement !== host) {
      host.appendChild(flyout);
    }

    const anchorEl =
      document.getElementById("tdvr-speed-trigger-btn") ||
      (e?.currentTarget instanceof Element ? e.currentTarget : null);

    if (anchorEl) {
      const rect = anchorEl.getBoundingClientRect();
      const clampedLeft = Math.max(10, Math.min(window.innerWidth - 175, rect.left + rect.width / 2 - 82));
      const clampedBottom = Math.max(10, window.innerHeight - rect.top + 8);
      flyout.style.left = `${clampedLeft}px`;
      flyout.style.bottom = `${clampedBottom}px`;
    } else {
      flyout.style.left = "20px";
      flyout.style.bottom = "60px";
    }

    flyout.classList.toggle("visible");
  }

  function createSpeedFlyout() {
    const flyout = document.createElement("div");
    flyout.id = "tdvr-speed-flyout";
    flyout.className = "tdvr-speed-flyout";

    const header = document.createElement("div");
    header.className = "tdvr-flyout-header";
    const headerTitle = document.createElement("span");
    headerTitle.textContent = "Playback Speed";
    const closeBtn = document.createElement("span");
    closeBtn.className = "tdvr-flyout-close";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", closeSpeedFlyout);
    header.append(headerTitle, closeBtn);
    flyout.appendChild(header);

    const list = document.createElement("div");
    list.className = "tdvr-flyout-list";

    SPEED_OPTIONS.forEach((spd) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = `tdvr-speed-menu-item ${Math.abs(spd - targetSpeed) < 0.05 ? "active" : ""}`;
      item.dataset.speed = String(spd);
      const textSpan = document.createElement("span");
      textSpan.className = "tdvr-speed-text";
      textSpan.textContent = spd === 1.0 ? "Normal (1x)" : `${spd}x`;
      const checkSpan = document.createElement("span");
      checkSpan.className = "tdvr-speed-check";
      checkSpan.textContent = "✓";
      item.append(textSpan, checkSpan);
      item.addEventListener("click", (ev) => {
        ev.stopPropagation();
        setPlaybackSpeed(spd);
        closeSpeedFlyout();
      });
      list.appendChild(item);
    });

    flyout.appendChild(list);
    return flyout;
  }

  document.addEventListener("click", (e) => {
    if (
      e.target instanceof Element &&
      !e.target.closest("#tdvr-speed-flyout") &&
      !e.target.closest("#tdvr-speed-trigger-btn") &&
      !e.target.closest("#tdvr-twitch-settings-speed-row")
    ) {
      closeSpeedFlyout();
    }
  });

  document.addEventListener(
    "click",
    (e) => {
      if (!settings.enabled || settings.enableSpeedButton === false || !isLiveChannelPage()) return;
      if (!(e.target instanceof Element)) return;
      const gearBtn = e.target.closest('[data-a-target="player-settings-button"], .player-settings-button');
      if (gearBtn) {
        setTimeout(injectIntoTwitchSettingsMenu, 80);
      }
    },
    true
  );

  function injectIntoTwitchSettingsMenu() {
    if (!settings.enabled || settings.enableSpeedButton === false || !isLiveChannelPage()) return;
    const twitchMenu = document.querySelector('[data-a-target="player-settings-menu"], .player-settings-menu');
    if (!twitchMenu || document.getElementById("tdvr-twitch-settings-speed-row")) return;

    if (twitchMenu.querySelector('[data-a-target="player-settings-menu-item-speed"]')) return;

    const speedRow = document.createElement("div");
    speedRow.id = "tdvr-twitch-settings-speed-row";
    speedRow.className = "tdvr-twitch-menu-row";

    const menuBtn = document.createElement("div");
    menuBtn.className = "tdvr-twitch-menu-btn";

    const menuLeft = document.createElement("div");
    menuLeft.className = "tdvr-twitch-menu-left";

    const clockSvg = createSvgElement("svg", {
      width: "15",
      height: "15",
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    });
    const circle = createSvgElement("circle", { cx: "12", cy: "12", r: "10" });
    const polyline = createSvgElement("polyline", { points: "12 6 12 12 16 14" });
    clockSvg.append(circle, polyline);

    const titleSpan = document.createElement("span");
    titleSpan.textContent = "Playback Speed (DVR)";
    menuLeft.append(clockSvg, titleSpan);

    const menuRight = document.createElement("div");
    menuRight.className = "tdvr-twitch-menu-right";

    const valSpan = document.createElement("span");
    valSpan.id = "tdvr-twitch-settings-speed-val";
    valSpan.textContent = `${targetSpeed}x`;

    const chevronSvg = createSvgElement("svg", {
      width: "14",
      height: "14",
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
    });
    const chevronPolyline = createSvgElement("polyline", { points: "9 18 15 12 9 6" });
    chevronSvg.append(chevronPolyline);

    menuRight.append(valSpan, chevronSvg);
    menuBtn.append(menuLeft, menuRight);
    speedRow.appendChild(menuBtn);

    speedRow.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleSpeedFlyout(e);
    });

    const qualityItem = twitchMenu.querySelector('[data-a-target="player-settings-menu-item-quality"]')?.parentElement;
    if (qualityItem && qualityItem.parentElement) {
      qualityItem.parentElement.insertBefore(speedRow, qualityItem.nextSibling);
    } else {
      twitchMenu.appendChild(speedRow);
    }
  }

  // -------------------------------------------------------------
  // Stream Recording & Quick Clip Engine (Server DVR & On-Demand Fallback)
  // -------------------------------------------------------------
  let recordingStartTime = 0;
  let recordingTimerInterval = null;
  let isRecordingLive = false;
  let recordingChannel = "";
  let recordingVodId = null;

  let liveSessionRecorder = null;
  let liveSessionChunks = [];
  let liveSessionStream = null;
  let recorderStopPromise = null;
  let activeServerDownloadPromise = null;
  let resolveActiveServerDownload = null;
  let isDownloadingFullStream = false;

  function updateFullStreamButtonState() {
    const btn = document.getElementById("tdvr-full-stream-button");
    const text = document.getElementById("tdvr-full-stream-text");
    if (!btn || !text) return;

    if (isDownloadingFullStream) {
      btn.classList.add("downloading");
      btn.title = "Cancel Full Stream Download";
      text.textContent = "Cancel";
    } else {
      btn.classList.remove("downloading");
      btn.title = "Full VOD: Download the entire broadcast from start (00:00) up to now, auto-split into safe parts on long streams.";
      text.textContent = "Full";
    }
  }

  function beginServerDownloadWaiter() {
    if (!activeServerDownloadPromise) {
      activeServerDownloadPromise = new Promise((resolve) => {
        resolveActiveServerDownload = resolve;
      });
    }
    return activeServerDownloadPromise;
  }

  function finishServerDownloadWaiter() {
    if (resolveActiveServerDownload) {
      const resolveFn = resolveActiveServerDownload;
      resolveActiveServerDownload = null;
      activeServerDownloadPromise = null;
      resolveFn();
    }
  }

  function getVideoStream(video) {
    if (!video) return null;
    if (typeof video.captureStream === "function") {
      try {
        return video.captureStream(30);
      } catch (e) { }
    }
    if (typeof video.mozCaptureStream === "function") {
      try {
        return video.mozCaptureStream(30);
      } catch (e) { }
    }
    return null;
  }

  function getSupportedMimeType() {
    const types = [
      "video/webm;codecs=vp8,opus",
      "video/webm;codecs=h264,opus",
      "video/webm",
      "video/mp4",
    ];
    for (const t of types) {
      if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t)) {
        return t;
      }
    }
    return "";
  }

  function getRecordingElapsedText() {
    if (!recordingStartTime) return "REC";
    const elapsedSec = Math.floor((Date.now() - recordingStartTime) / 1000);
    const mins = String(Math.floor(elapsedSec / 60)).padStart(2, "0");
    const secs = String(elapsedSec % 60).padStart(2, "0");
    return `${mins}:${secs}`;
  }

  function broadcastRecordingStatus(isRecording, elapsed) {
    try {
      const p = chrome.runtime.sendMessage({
        type: "TDVR_RECORD_STATUS",
        isRecording,
        elapsed: elapsed || getRecordingElapsedText(),
      });
      if (p && typeof p.catch === "function") p.catch(() => { });
    } catch (e) { }
  }

  function updateRecButtonState() {
    const recBtn = document.getElementById("tdvr-record-button");
    const recText = document.getElementById("tdvr-rec-text");
    if (!recBtn || !recText) return;

    if (isRecordingLive) {
      recBtn.classList.add("recording");
      recBtn.title = "Stop Live Recording";
      recText.textContent = getRecordingElapsedText();
    } else {
      recBtn.classList.remove("recording");
      recBtn.title = "Start Live Recording: Records the live broadcast edge from Start until Stop, even while watching behind live.";
      recText.textContent = "REC";
    }
  }

  function startDedicatedLiveRecorder(video) {
    cleanupDedicatedLiveRecorder();
    const v = video || getActiveVideo();
    if (!v) return;

    const stream = getVideoStream(v);
    if (!stream) return;
    liveSessionStream = stream;

    const mime = getSupportedMimeType();
    const videoBps = settings.recordingBitrate || 8500000;
    const options = {
      videoBitsPerSecond: videoBps,
      audioBitsPerSecond: 160000,
    };
    if (mime) options.mimeType = mime;

    try {
      liveSessionRecorder = new MediaRecorder(stream, options);
    } catch (e) {
      try {
        liveSessionRecorder = new MediaRecorder(stream);
      } catch (err) {
        cleanupDedicatedLiveRecorder();
        return;
      }
    }

    liveSessionChunks = [];
    liveSessionRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        liveSessionChunks.push(e.data);
      }
    };

    recorderStopPromise = new Promise((resolve) => {
      liveSessionRecorder.onstop = () => resolve();
    });

    liveSessionRecorder.start(1000);
  }

  function cleanupDedicatedLiveRecorder() {
    if (liveSessionRecorder) {
      liveSessionRecorder.ondataavailable = null;
      liveSessionRecorder.onstop = null;
      if (liveSessionRecorder.state !== "inactive") {
        try { liveSessionRecorder.stop(); } catch (e) { }
      }
    }
    liveSessionRecorder = null;
    recorderStopPromise = null;
    if (liveSessionStream) {
      try {
        liveSessionStream.getTracks().forEach((t) => t.stop());
      } catch (e) { }
      liveSessionStream = null;
    }
    liveSessionChunks = [];
  }

  async function stopAndFinalizeLocalRecorder() {
    if (!liveSessionRecorder) return;
    if (liveSessionRecorder.state === "recording") {
      const waitStop = recorderStopPromise || Promise.resolve();
      try {
        liveSessionRecorder.stop();
      } catch (e) { }
      await Promise.race([
        waitStop,
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
    }
  }

  function saveDedicatedLiveRecording(elapsedSec, targetChannel) {
    if (!liveSessionChunks || liveSessionChunks.length === 0) {
      showHud("Recording empty");
      cleanupDedicatedLiveRecorder();
      return;
    }

    const durLabel = elapsedSec >= 60 ? `${Math.round(elapsedSec / 60)}m` : `${elapsedSec}s`;
    const mime = liveSessionRecorder?.mimeType || getSupportedMimeType() || "video/webm";
    const blob = new Blob(liveSessionChunks, { type: mime });
    liveSessionChunks = [];

    const url = URL.createObjectURL(blob);
    const channel = (targetChannel || getChannelName() || "twitch").replace(/[^a-z0-9_-]/gi, "_");
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const ext = mime.includes("mp4") ? "mp4" : "webm";
    const filename = `TwitchDVR_${channel}_Recording_${durLabel}_${timestamp}.${ext}`;

    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 15000);

    showHud(`Saved ${durLabel} Recording`);
    cleanupDedicatedLiveRecorder();
  }

  function formatTimeLabel(sec) {
    if (!sec || !isFinite(sec)) return "0s";
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) return `${h}h${m.toString().padStart(2, "0")}m`;
    if (m > 0) return `${m}m${s.toString().padStart(2, "0")}s`;
    return `${s}s`;
  }

  function buildPlayheadInfo(video) {
    const playerRoot = getPlayerRoot(video);
    const isRewound = checkIfRewound(video);
    const isDvrMode = isInDvrMode(video, playerRoot);
    const liveEdge = getLiveEdge(video);
    const curr = (video && isFinite(video.currentTime)) ? video.currentTime : null;

    let offsetFromLive = null;
    if (curr !== null && liveEdge !== null) {
      offsetFromLive = Math.max(0, liveEdge - curr);
    }

    return {
      isRewound,
      isDvrMode,
      currentTime: curr,
      liveEdge,
      offsetFromLive,
    };
  }

  function hasClipSegments(res) {
    return (
      res &&
      res.success &&
      ((Array.isArray(res.parts) && res.parts.length > 0 && res.baseUrl) ||
        (Array.isArray(res.segmentFiles) && res.segmentFiles.length > 0 && res.baseUrl) ||
        (Array.isArray(res.segmentUrls) && res.segmentUrls.length > 0))
    );
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data) return;
    if (e.data.type === "TDVR_CLIP_PROGRESS") {
      const label = e.data.fromStart ? "full stream" : (e.data.isRecording ? "recording" : "clip");
      const partLabel = e.data.totalParts > 1 ? ` (Part ${e.data.partIndex}/${e.data.totalParts})` : "";
      showHud(`Downloading ${label}${partLabel}: ${e.data.percent}%`);
    } else if (e.data.type === "TDVR_CLIP_COMPLETE") {
      const durSec = e.data.actualDuration || settings.clipDurationSeconds || 120;
      const durLabel = durSec >= 60 ? `${Math.round(durSec / 60)}m` : `${durSec}s`;
      if (e.data.fromStart) {
        isDownloadingFullStream = false;
        updateFullStreamButtonState();
        const partsNote = e.data.totalParts > 1 ? ` (${e.data.totalParts} parts)` : "";
        showHud(`Saved Full Stream${partsNote}`);
      } else if (e.data.isRecording) {
        showHud(`Saved ${durLabel} Recording`);
      } else if (e.data.isRewound && e.data.targetEndTime) {
        showHud(`Saved ${durLabel} Clip at ${formatTimeLabel(e.data.targetEndTime)}`);
      } else {
        showHud(`Saved Last ${durLabel} Clip`);
      }
      finishServerDownloadWaiter();
    } else if (e.data.type === "TDVR_CLIP_ERROR") {
      if (e.data.fromStart || isDownloadingFullStream) {
        isDownloadingFullStream = false;
        updateFullStreamButtonState();
      }
      if (e.data.cancelled) {
        showHud("Download cancelled");
      } else {
        showHud(`Download failed: ${e.data.error || "Download error"}`, 4000);
      }
      finishServerDownloadWaiter();
    }
  });

  function triggerFullStreamDownload() {
    if (isDownloadingFullStream) {
      window.postMessage({ type: "TDVR_CANCEL_SERVER_CLIP" }, targetOrigin);
      return;
    }

    if (activeServerDownloadPromise) {
      showHud("Another download is already in progress");
      return;
    }

    const channel = getChannelName();
    if (!channel) {
      showHud("Open a live channel to save full stream");
      return;
    }

    const vodId = document.documentElement.dataset.twitchDvrVodId;
    isDownloadingFullStream = true;
    updateFullStreamButtonState();
    showHud("Preparing full stream from start...");

    chrome.runtime.sendMessage(
      {
        type: "FETCH_DVR_CLIP",
        channel,
        vodId: vodId || undefined,
        fromStart: true,
      },
      (res) => {
        if (chrome.runtime.lastError) {
          console.error("[Twitch DVR] Runtime error fetching full stream:", chrome.runtime.lastError);
        }

        if (hasClipSegments(res)) {
          beginServerDownloadWaiter();
          window.postMessage(
            {
              type: "TDVR_DOWNLOAD_SERVER_CLIP",
              clipData: res,
            },
            targetOrigin
          );
          return;
        }

        isDownloadingFullStream = false;
        updateFullStreamButtonState();
        const errDetail = res?.error ? `Full stream unavailable: ${res.error}` : "Stream archive unavailable on Twitch";
        showHud(errDetail, 4000);
      }
    );
  }

  function triggerQuickClip(durationSeconds) {
    const channel = getChannelName();
    if (!channel) {
      showHud("Open a live channel to clip");
      return;
    }

    const durSec = durationSeconds || settings.clipDurationSeconds || 120;
    const durLabel = durSec >= 60 ? `${Math.round(durSec / 60)}m` : `${durSec}s`;
    const vodId = document.documentElement.dataset.twitchDvrVodId;
    const video = getActiveVideo();
    const playheadInfo = buildPlayheadInfo(video);

    if (playheadInfo.isDvrMode && playheadInfo.currentTime !== null && playheadInfo.currentTime > 0) {
      showHud(`Clipping ${durLabel} at ${formatTimeLabel(playheadInfo.currentTime)}...`);
    } else {
      showHud(`Clipping last ${durLabel}...`);
    }

    chrome.runtime.sendMessage(
      {
        type: "FETCH_DVR_CLIP",
        channel,
        vodId: vodId || undefined,
        durationSeconds: durSec,
        playheadInfo,
      },
      (res) => {
        if (chrome.runtime.lastError) {
          console.error("[Twitch DVR] Runtime error fetching DVR clip:", chrome.runtime.lastError);
        }

        if (hasClipSegments(res)) {
          beginServerDownloadWaiter();
          window.postMessage(
            {
              type: "TDVR_DOWNLOAD_SERVER_CLIP",
              clipData: res,
            },
            targetOrigin
          );
          return;
        }

        const errDetail = res?.error ? `Clip unavailable: ${res.error}` : "Stream archive unavailable on Twitch";
        showHud(errDetail, 4000);
      }
    );
  }

  function startLiveRecording() {
    if (isRecordingLive) return;
    const channel = getChannelName();
    if (!channel) {
      showHud("Open a live channel to record");
      return;
    }

    const v = getActiveVideo();
    recordingChannel = channel;
    recordingVodId = document.documentElement.dataset.twitchDvrVodId || null;
    isRecordingLive = true;
    recordingStartTime = Date.now();
    updateRecButtonState();

    // Only allocate local MediaRecorder fallback when VOD archive is not available
    if (!recordingVodId) {
      startDedicatedLiveRecorder(v);
    }

    if (recordingTimerInterval) clearInterval(recordingTimerInterval);
    recordingTimerInterval = setInterval(() => {
      if (!isRecordingLive) return;
      updateRecButtonState();
      broadcastRecordingStatus(true, getRecordingElapsedText());
    }, 1000);

    broadcastRecordingStatus(true, "00:00");
    showHud("Live Recording Started");
  }

  function stopLiveRecording() {
    if (!isRecordingLive) return Promise.resolve();

    const startTime = recordingStartTime;
    const elapsedSec = Math.max(1, Math.round((Date.now() - startTime) / 1000));
    const durLabel = elapsedSec >= 60 ? `${Math.round(elapsedSec / 60)}m` : `${elapsedSec}s`;
    const targetChannel = recordingChannel || getChannelName();
    const targetVodId = recordingVodId || document.documentElement.dataset.twitchDvrVodId || undefined;

    isRecordingLive = false;
    recordingStartTime = 0;
    recordingChannel = "";
    recordingVodId = null;

    if (recordingTimerInterval) {
      clearInterval(recordingTimerInterval);
      recordingTimerInterval = null;
    }

    updateRecButtonState();
    broadcastRecordingStatus(false, "00:00");

    const localFlushPromise = stopAndFinalizeLocalRecorder();

    if (!targetChannel) {
      return localFlushPromise.then(() => saveDedicatedLiveRecording(elapsedSec, "twitch"));
    }

    // Live recordings always target the live broadcast edge (even if the viewer is watching behind)
    const liveEdgePlayheadInfo = {
      isRewound: false,
      isDvrMode: false,
      currentTime: null,
      liveEdge: null,
      offsetFromLive: 0,
    };

    showHud(`Saving ${durLabel} Recording...`);

    return new Promise((resolve) => {
      chrome.runtime.sendMessage(
        {
          type: "FETCH_DVR_CLIP",
          channel: targetChannel,
          vodId: targetVodId,
          durationSeconds: elapsedSec,
          playheadInfo: liveEdgePlayheadInfo,
          isRecording: true,
        },
        async (res) => {
          if (chrome.runtime.lastError) {
            console.error("[Twitch DVR] Runtime error fetching DVR recording:", chrome.runtime.lastError);
          }

          if (hasClipSegments(res)) {
            cleanupDedicatedLiveRecorder();
            const downloadDone = beginServerDownloadWaiter();
            window.postMessage(
              {
                type: "TDVR_DOWNLOAD_SERVER_CLIP",
                clipData: res,
              },
              targetOrigin
            );
            await downloadDone;
            resolve();
            return;
          }

          await localFlushPromise;
          saveDedicatedLiveRecording(elapsedSec, targetChannel);
          resolve();
        }
      );
    });
  }

  // -------------------------------------------------------------
  // Centered Controls Injection
  // -------------------------------------------------------------
  function scheduleInjection() {
    if (injectionScheduled) return;
    injectionScheduled = true;
    setTimeout(() => {
      injectionScheduled = false;
      injectControls();
    }, 250);
  }

  function createSeekButton(item, isForward) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tdvr-icon-btn";
    btn.title = `${isForward ? "Forward" : "Rewind"} ${item.title}`;

    const svg = createSvgElement("svg", {
      width: "13",
      height: "13",
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2.4",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    });

    if (isForward) {
      svg.append(
        createSvgElement("polygon", { points: "2 19 11 12 2 5 2 19" }),
        createSvgElement("polygon", { points: "13 19 22 12 13 5 13 19" })
      );
    } else {
      svg.append(
        createSvgElement("polygon", { points: "11 19 2 12 11 5 11 19" }),
        createSvgElement("polygon", { points: "22 19 13 12 22 5 22 19" })
      );
    }

    const label = document.createElement("span");
    label.className = "tdvr-btn-label";
    label.textContent = item.label;

    if (isForward) {
      btn.append(label, svg);
    } else {
      btn.append(svg, label);
    }

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      seekRelative(isForward ? item.seconds : -item.seconds);
    });

    return btn;
  }

  function injectControls() {
    if (!settings.enabled || !settings.enablePlayerButtons || !isLiveChannelPage()) return;

    const video = getActiveVideo();
    if (video) bindVideoEvents(video);

    const leftGroup = document.querySelector(".player-controls__left-control-group");
    const controlsRow =
      leftGroup?.parentElement ||
      document.querySelector('[data-a-target="player-controls"]') ||
      document.querySelector(".player-controls");

    if (controlsRow && !document.getElementById("tdvr-center-controls")) {
      if (getComputedStyle(controlsRow).position === "static") {
        controlsRow.style.position = "relative";
      }

      const centerWrap = document.createElement("div");
      centerWrap.id = "tdvr-center-controls";
      centerWrap.className = "tdvr-center-controls";

      // Dynamic Rewind Buttons
      const rewindConfig = settings.rewindButtons || { "1m": true, "5m": true };
      QUICK_SEEK_INTERVALS.filter((item) => rewindConfig[item.key]).forEach((item) => {
        centerWrap.appendChild(createSeekButton(item, false));
      });

      // Live / Go Live Badge
      const liveBadge = document.createElement("button");
      liveBadge.type = "button";
      liveBadge.id = "tdvr-live-badge";
      renderLiveBadgeDOM(liveBadge, false);
      liveBadge.addEventListener("click", (e) => {
        e.stopPropagation();
        jumpToLive();
      });
      centerWrap.appendChild(liveBadge);

      // Dynamic Forward Buttons
      const forwardConfig = settings.forwardButtons || { "1m": true, "5m": true };
      QUICK_SEEK_INTERVALS.filter((item) => forwardConfig[item.key]).forEach((item) => {
        centerWrap.appendChild(createSeekButton(item, true));
      });

      // Capture Group (Clip + REC)
      let firstCaptureButton = null;
      if (settings.enableClipButton !== false) {
        const clipButton = document.createElement("button");
        clipButton.type = "button";
        clipButton.id = "tdvr-clip-button";
        clipButton.className = "tdvr-clip-btn";
        const clipDurSec = settings.clipDurationSeconds || 120;
        const clipDurLabel = clipDurSec >= 60 ? `${Math.round(clipDurSec / 60)}m` : `${clipDurSec}s`;
        clipButton.title = `Quick Clip: Save last ${clipDurLabel}`;

        const clipSvg = createSvgElement("svg", {
          width: "12",
          height: "12",
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "2.2",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        });
        clipSvg.append(
          createSvgElement("path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }),
          createSvgElement("polyline", { points: "7 10 12 15 17 10" }),
          createSvgElement("line", { x1: "12", y1: "15", x2: "12", y2: "3" })
        );

        const clipText = document.createElement("span");
        clipText.id = "tdvr-clip-text";
        clipText.textContent = `Clip ${clipDurLabel}`;
        clipButton.append(clipSvg, clipText);

        clipButton.addEventListener("click", (e) => {
          e.stopPropagation();
          triggerQuickClip(settings.clipDurationSeconds || 120);
        });

        firstCaptureButton = clipButton;
        centerWrap.appendChild(clipButton);
      }

      if (settings.enableRecordButton !== false) {
        const recordButton = document.createElement("button");
        recordButton.type = "button";
        recordButton.id = "tdvr-record-button";
        recordButton.className = isRecordingLive ? "tdvr-rec-btn recording" : "tdvr-rec-btn";
        recordButton.title = isRecordingLive
          ? "Stop Live Recording"
          : "Start Live Recording: Records the live broadcast edge from Start until Stop, even while watching behind live.";

        const recDot = document.createElement("span");
        recDot.className = "tdvr-rec-dot";

        const recText = document.createElement("span");
        recText.id = "tdvr-rec-text";
        recText.textContent = isRecordingLive ? getRecordingElapsedText() : "REC";
        recordButton.append(recDot, recText);

        recordButton.addEventListener("click", (e) => {
          e.stopPropagation();
          if (isRecordingLive) {
            stopLiveRecording();
          } else {
            startLiveRecording();
          }
        });

        if (!firstCaptureButton) firstCaptureButton = recordButton;
        centerWrap.appendChild(recordButton);
      }

      if (settings.enableFullStreamButton === true) {
        const fullBtn = document.createElement("button");
        fullBtn.type = "button";
        fullBtn.id = "tdvr-full-stream-button";
        fullBtn.className = isDownloadingFullStream ? "tdvr-full-btn downloading" : "tdvr-full-btn";
        fullBtn.title = isDownloadingFullStream
          ? "Cancel Full Stream Download"
          : "Full VOD: Download the entire broadcast from start (00:00) up to now, auto-split into safe parts on long streams.";

        const fullSvg = createSvgElement("svg", {
          width: "12",
          height: "12",
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "2.2",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        });
        fullSvg.append(
          createSvgElement("rect", { x: "3", y: "4", width: "18", height: "16", rx: "2" }),
          createSvgElement("polyline", { points: "8 10 12 14 16 10" }),
          createSvgElement("line", { x1: "12", y1: "6", x2: "12", y2: "14" })
        );

        const fullText = document.createElement("span");
        fullText.id = "tdvr-full-stream-text";
        fullText.textContent = isDownloadingFullStream ? "Cancel" : "Full";
        fullBtn.append(fullSvg, fullText);

        fullBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          triggerFullStreamDownload();
        });

        if (!firstCaptureButton) firstCaptureButton = fullBtn;
        centerWrap.appendChild(fullBtn);
      }

      if (firstCaptureButton) {
        firstCaptureButton.classList.add("tdvr-group-gap");
      }

      // Compact Speed Trigger Button
      if (settings.enableSpeedButton !== false) {
        const speedTrigger = document.createElement("button");
        speedTrigger.type = "button";
        speedTrigger.id = "tdvr-speed-trigger-btn";
        speedTrigger.className = "tdvr-speed-trigger tdvr-group-gap";
        speedTrigger.title = "Playback Speed. Click to choose multiplier (0.5x - 2x).";

        const speedSvg = createSvgElement("svg", {
          width: "14",
          height: "14",
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "2.2",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        });
        speedSvg.append(
          createSvgElement("circle", { cx: "12", cy: "12", r: "10" }),
          createSvgElement("polyline", { points: "12 6 12 12 16 14" })
        );

        const speedText = document.createElement("span");
        speedText.id = "tdvr-speed-trigger-text";
        speedText.textContent = `${targetSpeed}x`;
        speedTrigger.append(speedSvg, speedText);

        speedTrigger.addEventListener("click", toggleSpeedFlyout);
        centerWrap.appendChild(speedTrigger);
      }

      controlsRow.appendChild(centerWrap);
      controlsWereInjected = true;
      lastRewoundState = null;
    }

    if (video) {
      updateLiveBadge(video);
    }
  }

  function isEditableTarget(el) {
    if (!el || !(el instanceof Element)) return false;
    return Boolean(
      el.tagName === "INPUT" ||
      el.tagName === "TEXTAREA" ||
      el.tagName === "SELECT" ||
      el.isContentEditable ||
      el.getAttribute("role") === "textbox" ||
      el.closest('[contenteditable="true"], [role="textbox"], .chat-input, [data-a-target="chat-input"]')
    );
  }

  // Keyboard Shortcuts Handler
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (!settings.enabled || !settings.enableHotkeys || !isLiveChannelPage()) return;

      const composedTarget = typeof e.composedPath === "function" ? e.composedPath()[0] : null;
      if (isEditableTarget(document.activeElement) || isEditableTarget(composedTarget)) {
        return;
      }

      const step = settings.seekStepSeconds || 10;

      if ((!e.shiftKey && e.code === "KeyJ") || (!e.shiftKey && e.code === "ArrowLeft")) {
        e.preventDefault();
        seekRelative(-step);
      } else if ((!e.shiftKey && e.code === "KeyL") || (!e.shiftKey && e.code === "ArrowRight")) {
        e.preventDefault();
        seekRelative(step);
      } else if (e.shiftKey && e.code === "ArrowLeft") {
        e.preventDefault();
        seekRelative(-30);
      } else if (e.shiftKey && e.code === "ArrowRight") {
        e.preventDefault();
        seekRelative(30);
      } else if ((e.shiftKey && e.code === "KeyL") || (!e.shiftKey && e.code === "Digit0")) {
        e.preventDefault();
        jumpToLive();
      } else if (!e.shiftKey && e.code === "BracketLeft") {
        e.preventDefault();
        let idx = SPEED_OPTIONS.indexOf(targetSpeed);
        if (idx === -1) idx = 2;
        setPlaybackSpeed(SPEED_OPTIONS[Math.max(0, idx - 1)]);
      } else if (!e.shiftKey && e.code === "BracketRight") {
        e.preventDefault();
        let idx = SPEED_OPTIONS.indexOf(targetSpeed);
        if (idx === -1) idx = 2;
        setPlaybackSpeed(SPEED_OPTIONS[Math.min(SPEED_OPTIONS.length - 1, idx + 1)]);
      } else if (!e.shiftKey && e.code === "KeyC") {
        e.preventDefault();
        triggerQuickClip(settings.clipDurationSeconds || 120);
      } else if (!e.shiftKey && e.code === "KeyR") {
        e.preventDefault();
        if (isRecordingLive) {
          stopLiveRecording();
        } else {
          startLiveRecording();
        }
      }
    },
    true
  );

  // Runtime message handler from popup
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === "TDVR_TRIGGER_CLIP") {
      triggerQuickClip(msg.duration || settings.clipDurationSeconds || 120);
      sendResponse({ success: true });
      return true;
    }
    if (msg?.type === "TDVR_TOGGLE_RECORD") {
      if (isRecordingLive) {
        stopLiveRecording();
      } else {
        startLiveRecording();
      }
      sendResponse({ success: true, isRecording: isRecordingLive });
      return true;
    }
    if (msg?.type === "TDVR_GET_RECORD_STATUS") {
      sendResponse({
        isRecording: isRecordingLive,
        elapsed: getRecordingElapsedText(),
      });
      return true;
    }
  });

  function handleChannelTransition() {
    const nextChannel = getChannelName();
    if (nextChannel === activeChannel) return;

    if (isRecordingLive) {
      stopLiveRecording();
    }
    if (isDownloadingFullStream) {
      window.postMessage({ type: "TDVR_CANCEL_SERVER_CLIP" }, targetOrigin);
      isDownloadingFullStream = false;
    }

    activeChannel = nextChannel;
    offlineContinuationHandledForVod = null;
    finishServerDownloadWaiter();
    resetOfflineTracking();

    if (targetSpeed !== 1.0) {
      targetSpeed = 1.0;
      const video = getActiveVideo();
      if (video && video.playbackRate !== 1.0) {
        video.playbackRate = 1.0;
      }
    }

    removeInjectedControls();
    if (nextChannel && settings.enabled && settings.enablePlayerButtons) {
      scheduleInjection();
    }
  }

  function handleStatusUpdate() {
    handleChannelTransition();
    if (settings.enabled && isLiveChannelPage()) {
      const video = getActiveVideo();
      if (video) {
        if (!video.__twitch_dvr_bound__) bindVideoEvents(video);
        updateDvrSnapshot(video, { fromPause: Boolean(video.paused) });
      }
    }
  }

  window.addEventListener("TWITCH_REWIND_STATUS_UPDATE", handleStatusUpdate);
  window.addEventListener("popstate", handleChannelTransition);

  // Debounced MutationObserver replaces continuous 1.5s polling
  let mutationTimer = null;
  const observer = new MutationObserver(() => {
    if (getChannelName() !== activeChannel) {
      handleChannelTransition();
    }

    if (settings.enabled && isLiveChannelPage()) {
      const activeVideo = getActiveVideo();
      if (activeVideo && !activeVideo.__twitch_dvr_bound__) {
        bindVideoEvents(activeVideo);
      }
    }

    if (
      settings.enabled &&
      isLiveChannelPage() &&
      ((settings.continueVodOnOffline !== false && lastDvrSnapshot && lastDvrSnapshot.channel === activeChannel) ||
        (isRecordingLive && recordingChannel === activeChannel))
    ) {
      const v = getActiveVideo();
      const dropSnapshot = lastDvrSnapshot && lastDvrSnapshot.channel === activeChannel
        ? lastDvrSnapshot
        : { isDvrMode: false };
      if (hasOfflineDropSignal(v, dropSnapshot)) {
        maybeScheduleOfflineCheck();
      }
    }

    if (!settings.enabled || !settings.enablePlayerButtons || !isLiveChannelPage()) return;
    if (document.getElementById("tdvr-center-controls")) return;

    if (mutationTimer) return;
    mutationTimer = setTimeout(() => {
      mutationTimer = null;
      if (
        settings.enabled &&
        settings.enablePlayerButtons &&
        isLiveChannelPage() &&
        !document.getElementById("tdvr-center-controls") &&
        (document.querySelector(".player-controls__left-control-group") ||
          document.querySelector('[data-a-target="player-controls"]') ||
          document.querySelector(".player-controls"))
      ) {
        injectControls();
      }
    }, 250);
  });

  document.addEventListener(
    "click",
    (e) => {
      if (!settings.enabled || !lastDvrSnapshot) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      const skipBtn = target.closest(
        'button[aria-label="Skip to Live"], button[data-a-target="player-skip-to-live-button"]'
      );
      if (skipBtn) {
        resetOfflineTracking();
      }
    },
    true
  );

  const observeTarget = document.body || document.documentElement;
  if (observeTarget) {
    observer.observe(observeTarget, { childList: true, subtree: true });
  }

  scheduleInjection();
})();
