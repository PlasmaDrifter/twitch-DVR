// content-bridge.js (ISOLATED world)
// Bridges chrome.storage to the MAIN world (gql-hook.js) and tracks per-tab live status
(function () {
  const KEY_ENABLED = "twitch_rewind_enabled";
  const KEY_ENABLE_IN_INCOGNITO_MODE = "twitch_rewind_enable_in_incognito_mode";
  const KEY_PREVENT_HOME_AUTOPLAY = "twitch_rewind_prevent_home_autoplay";

  const targetOrigin = window.location.origin && window.location.origin !== "null" ? window.location.origin : "*";

  let latestTabStatus = {
    channel: "",
    vodId: null,
    vodCreatedAt: null,
    hasDvr: false,
    updatedAt: 0,
  };

  function syncConfig(res) {
    const isEnabled = res.enabled !== false;
    const enableInIncognitoMode =
      res.enableInIncognitoMode !== undefined
        ? res.enableInIncognitoMode !== false
        : res.workWithoutLogin !== undefined
          ? res.workWithoutLogin === true
          : true;
    const preventHomeAutoplay = res.preventHomeAutoplay === true;

    try {
      localStorage.setItem(KEY_ENABLED, String(isEnabled));
      localStorage.setItem(KEY_ENABLE_IN_INCOGNITO_MODE, String(enableInIncognitoMode));
      localStorage.setItem(KEY_PREVENT_HOME_AUTOPLAY, String(preventHomeAutoplay));
    } catch (e) { }

    window.postMessage(
      {
        type: "TWITCH_REWIND_CONFIG",
        enabled: isEnabled,
        enableInIncognitoMode: enableInIncognitoMode,
        workWithoutLogin: enableInIncognitoMode,
        preventHomeAutoplay: preventHomeAutoplay,
      },
      targetOrigin
    );
  }

  // 1. Initial configuration sync
  chrome.storage.local.get(
    {
      enabled: true,
      enableInIncognitoMode: true,
      preventHomeAutoplay: false,
    },
    syncConfig
  );

  // 2. Listen ONLY for actual config changes
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (!changes.enabled && !changes.enableInIncognitoMode && !changes.preventHomeAutoplay) {
      return;
    }

    chrome.storage.local.get(
      { enabled: true, enableInIncognitoMode: true, preventHomeAutoplay: false },
      syncConfig
    );
  });

  // 3. Track per-tab status from MAIN world without writing global storage
  window.addEventListener("TWITCH_REWIND_STATUS_UPDATE", (e) => {
    if (!e.detail || typeof e.detail !== "object") return;
    const ch = e.detail.channel || "";
    const vId = e.detail.vodId || null;
    const createdAt = e.detail.vodCreatedAt || null;

    if (
      ch === latestTabStatus.channel &&
      vId === latestTabStatus.vodId &&
      createdAt === latestTabStatus.vodCreatedAt
    ) {
      return;
    }

    latestTabStatus = {
      channel: ch,
      vodId: vId,
      vodCreatedAt: createdAt,
      hasDvr: Boolean(e.detail.hasDvr),
      updatedAt: Date.now(),
    };

    try {
      const p = chrome.runtime.sendMessage({
        type: "TDVR_STREAM_STATUS",
        status: latestTabStatus,
      });
      if (p && typeof p.catch === "function") p.catch(() => { });
    } catch (err) { }
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === "TDVR_GET_TAB_STATUS") {
      sendResponse({ status: latestTabStatus });
      return true;
    }
  });

  window.postMessage({ type: "TWITCH_REWIND_REQUEST_STATUS" }, targetOrigin);
})();
