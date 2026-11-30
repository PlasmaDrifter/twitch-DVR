document.addEventListener("DOMContentLoaded", async () => {
  const toggle = document.getElementById("toggle-enabled");
  const toggleIncognitoMode = document.getElementById("toggle-incognito-mode");
  const incognitoModeCard = document.getElementById("incognito-mode-card");
  const togglePlayerButtons = document.getElementById("toggle-player-buttons");
  const playerButtonsCard = document.getElementById("player-buttons-card");
  const toggleSpeedButton = document.getElementById("toggle-speed-button");
  const speedButtonCard = document.getElementById("speed-button-card");
  const toggleHotkeys = document.getElementById("toggle-hotkeys");
  const hotkeysCard = document.getElementById("hotkeys-card");
  const seekStepCard = document.getElementById("seek-step-card");
  const stepChips = document.querySelectorAll(".step-chip");
  const rewindButtonsCard = document.getElementById("rewind-buttons-card");
  const rewindInputs = document.querySelectorAll("#rewind-buttons-card input");
  const forwardButtonsCard = document.getElementById("forward-buttons-card");
  const forwardInputs = document.querySelectorAll("#forward-buttons-card input");
  const quickSeekMatrixCard = document.getElementById("quick-seek-matrix-card");
  const shortcutsCard = document.getElementById("shortcuts-card");
  const toggleHomeAutoplay = document.getElementById("toggle-prevent-home-autoplay");
  const homeAutoplayCard = document.getElementById("home-autoplay-card");
  const toggleContinueVod = document.getElementById("toggle-continue-vod-on-offline");
  const continueVodCard = document.getElementById("continue-vod-card");
  const reloadBtn = document.getElementById("reload-tab-btn");

  // Tabs
  const tabBtnControls = document.getElementById("tab-btn-controls");
  const tabBtnRecordings = document.getElementById("tab-btn-recordings");
  const tabBtnShortcuts = document.getElementById("tab-btn-shortcuts");
  const tabControls = document.getElementById("tab-controls");
  const tabRecordings = document.getElementById("tab-recordings");
  const tabShortcuts = document.getElementById("tab-shortcuts");

  // Recording & Clips Elements
  const toggleClipButton = document.getElementById("toggle-clip-button");
  const captureButtonsCard = document.getElementById("capture-buttons-card");
  const clipDurationCard = document.getElementById("clip-duration-card");
  const clipChips = document.querySelectorAll("#clip-duration-card .clip-chip");
  const bitrateChips = document.querySelectorAll("#record-bitrate-chips .clip-chip");
  const btnSaveClipNow = document.getElementById("btn-save-clip-now");
  const saveClipBtnText = document.getElementById("save-clip-btn-text");

  const toggleRecordButton = document.getElementById("toggle-record-button");
  const toggleFullStreamButton = document.getElementById("toggle-full-stream-button");
  const recordActionCard = document.getElementById("record-action-card");
  const btnToggleRecordNow = document.getElementById("btn-toggle-record-now");
  const recordBtnText = document.getElementById("record-btn-text");
  const popupRecDot = document.getElementById("popup-rec-dot");
  const recordStatusRow = document.getElementById("record-status-row");
  const recordIdleHint = document.getElementById("record-idle-hint");
  const recordTimerText = document.getElementById("record-timer-text");

  const statusDot = document.getElementById("status-dot");
  const statusChannel = document.getElementById("status-channel");
  const statusSubtext = document.getElementById("status-subtext");

  const DEFAULT_SEEK_MAP = { "30s": false, "1m": true, "3m": false, "5m": true, "10m": false, "30m": false };

  let activeTwitchTabId = null;
  let isInitialized = false;
  let currentClipSec = 120;

  function switchTab(tabName) {
    const tabs = [
      { btn: tabBtnControls, panel: tabControls, name: "controls" },
      { btn: tabBtnRecordings, panel: tabRecordings, name: "recordings" },
      { btn: tabBtnShortcuts, panel: tabShortcuts, name: "shortcuts" },
    ];

    tabs.forEach((t) => {
      if (t.name === tabName) {
        t.btn?.classList.add("active");
        t.panel?.classList.add("active");
      } else {
        t.btn?.classList.remove("active");
        t.panel?.classList.remove("active");
      }
    });
  }

  if (tabBtnControls) tabBtnControls.addEventListener("click", () => switchTab("controls"));
  if (tabBtnRecordings) tabBtnRecordings.addEventListener("click", () => switchTab("recordings"));
  if (tabBtnShortcuts) tabBtnShortcuts.addEventListener("click", () => switchTab("shortcuts"));

  function updateQuickSeekAvailability() {
    const active = toggle.checked && togglePlayerButtons.checked;
    if (quickSeekMatrixCard) {
      quickSeekMatrixCard.classList.toggle("disabled", !active);
    }
    rewindInputs.forEach((inp) => {
      inp.disabled = !active;
    });
    forwardInputs.forEach((inp) => {
      inp.disabled = !active;
    });
  }

  function updateDependencies(isEnabled) {
    const cards = [
      incognitoModeCard,
      playerButtonsCard,
      speedButtonCard,
      captureButtonsCard,
      clipDurationCard,
      recordActionCard,
      hotkeysCard,
      seekStepCard,
      continueVodCard,
      homeAutoplayCard,
      shortcutsCard,
    ];
    const inputs = [
      toggleIncognitoMode,
      togglePlayerButtons,
      toggleSpeedButton,
      toggleClipButton,
      toggleRecordButton,
      toggleFullStreamButton,
      toggleHotkeys,
      toggleContinueVod,
      toggleHomeAutoplay,
    ];

    cards.forEach((c) => {
      if (c) {
        c.classList.toggle("disabled", !isEnabled);
      }
    });

    inputs.forEach((inp) => {
      if (inp) inp.disabled = !isEnabled;
    });

    stepChips.forEach((chip) => {
      chip.disabled = !isEnabled;
    });

    clipChips.forEach((chip) => {
      chip.disabled = !isEnabled;
    });

    bitrateChips.forEach((chip) => {
      chip.disabled = !isEnabled;
    });

    if (btnSaveClipNow) btnSaveClipNow.disabled = !isEnabled || !activeTwitchTabId;
    if (btnToggleRecordNow) btnToggleRecordNow.disabled = !isEnabled || !activeTwitchTabId;

    updateQuickSeekAvailability();
  }

  function markNeedsReload() {
    if (!isInitialized) return;
    reloadBtn.classList.add("highlight");
    if (!reloadBtn.disabled) {
      reloadBtn.title = "Reload Twitch tab to apply changes";
    }
  }

  function clearNeedsReload() {
    reloadBtn.classList.remove("highlight");
    if (!reloadBtn.disabled) {
      reloadBtn.title = "Reload Twitch Tab";
    }
  }

  function renderStatus(status) {
    if (status && status.channel) {
      statusChannel.textContent = `Channel: ${status.channel}`;
      if (status.hasDvr) {
        statusDot.className = "status-dot active";
        statusSubtext.textContent = `Twitch DVR Ready (VOD #${status.vodId || "active"})`;
      } else {
        statusDot.className = "status-dot warn";
        statusSubtext.textContent = "Live stream detected (VOD archiving disabled by streamer)";
      }
    } else {
      statusDot.className = "status-dot";
      statusChannel.textContent = "No Live Stream Active";
      statusSubtext.textContent = "Open a live Twitch channel to use DVR & speeds";
    }
  }

  function setSelectedStep(step) {
    stepChips.forEach((chip) => {
      chip.classList.toggle("active", parseInt(chip.dataset.step, 10) === step);
    });
  }

  function setSelectedClipDuration(sec) {
    clipChips.forEach((chip) => {
      chip.classList.toggle("active", parseInt(chip.dataset.clipSec, 10) === sec);
    });
    const label = sec >= 60 ? `${Math.round(sec / 60)}m` : `${sec}s`;
    if (saveClipBtnText) {
      saveClipBtnText.textContent = `Save ${label} Clip`;
    }
  }

  function setSelectedBitrate(bps) {
    bitrateChips.forEach((chip) => {
      chip.classList.toggle("active", parseInt(chip.dataset.bitrate, 10) === bps);
    });
  }

  function updatePopupRecordingUI(isRecording, elapsed) {
    if (isRecording) {
      btnToggleRecordNow.classList.add("recording");
      if (recordBtnText) recordBtnText.textContent = "Stop & Save Recording";
      if (popupRecDot) popupRecDot.style.display = "inline-block";
      if (recordIdleHint) recordIdleHint.style.display = "none";
      if (recordStatusRow) recordStatusRow.style.display = "inline-flex";
      if (recordTimerText) recordTimerText.textContent = elapsed || "00:00";
    } else {
      btnToggleRecordNow.classList.remove("recording");
      if (recordBtnText) recordBtnText.textContent = "Start Live Recording";
      if (popupRecDot) popupRecDot.style.display = "none";
      if (recordIdleHint) recordIdleHint.style.display = "inline";
      if (recordStatusRow) recordStatusRow.style.display = "none";
    }
  }

  function bindCheckboxGroup(inputs, storageKey) {
    inputs.forEach((inp) => {
      inp.addEventListener("change", async () => {
        const updated = {};
        inputs.forEach((el) => {
          updated[el.dataset.step] = el.checked;
        });
        await chrome.storage.local.set({ [storageKey]: updated });
      });
    });
  }

  function isTwitchUrl(url) {
    if (!url) return false;
    try {
      const host = new URL(url).hostname.toLowerCase();
      return host === "twitch.tv" || host.endsWith(".twitch.tv");
    } catch {
      return false;
    }
  }

  async function findTwitchTab() {
    try {
      const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTabs?.[0] && isTwitchUrl(activeTabs[0].url)) {
        return activeTabs[0].id;
      }

      const winTabs = await chrome.tabs.query({ currentWindow: true, url: "*://*.twitch.tv/*" });
      if (winTabs?.length > 0) return winTabs[0].id;

      const allTabs = await chrome.tabs.query({ url: "*://*.twitch.tv/*" });
      if (allTabs?.length > 0) return allTabs[0].id;
    } catch (e) { }
    return null;
  }

  // 1. Load stored state
  const res = await chrome.storage.local.get({
    enabled: true,
    enableInIncognitoMode: true,
    preventHomeAutoplay: false,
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
    rewindButtons: { ...DEFAULT_SEEK_MAP },
    forwardButtons: { ...DEFAULT_SEEK_MAP },
  });

  toggle.checked = res.enabled !== false;
  toggleIncognitoMode.checked =
    res.enableInIncognitoMode !== undefined
      ? res.enableInIncognitoMode
      : res.workWithoutLogin !== undefined
        ? res.workWithoutLogin === true
        : true;
  togglePlayerButtons.checked = res.enablePlayerButtons !== false;
  toggleSpeedButton.checked = res.enableSpeedButton !== false;
  toggleClipButton.checked = res.enableClipButton !== false;
  toggleRecordButton.checked = res.enableRecordButton !== false;
  toggleFullStreamButton.checked = res.enableFullStreamButton === true;
  toggleHotkeys.checked = res.enableHotkeys !== false;
  toggleContinueVod.checked = res.continueVodOnOffline !== false;
  toggleHomeAutoplay.checked = res.preventHomeAutoplay === true;

  setSelectedStep(res.seekStepSeconds || 10);

  currentClipSec = res.clipDurationSeconds || 120;
  setSelectedClipDuration(currentClipSec);

  setSelectedBitrate(res.recordingBitrate || 8500000);

  const savedRewind = res.rewindButtons || DEFAULT_SEEK_MAP;
  rewindInputs.forEach((inp) => {
    inp.checked = savedRewind[inp.dataset.step] === true;
  });

  const savedForward = res.forwardButtons || DEFAULT_SEEK_MAP;
  forwardInputs.forEach((inp) => {
    inp.checked = savedForward[inp.dataset.step] === true;
  });

  // 2. Detect active Twitch tab and query per-tab status
  activeTwitchTabId = await findTwitchTab();
  updateDependencies(toggle.checked);

  if (activeTwitchTabId) {
    reloadBtn.disabled = false;
    reloadBtn.title = "Reload Twitch Tab";

    chrome.tabs.sendMessage(activeTwitchTabId, { type: "TDVR_GET_TAB_STATUS" }, (resp) => {
      if (chrome.runtime.lastError || !resp?.status) {
        renderStatus(null);
      } else {
        renderStatus(resp.status);
      }
    });

    chrome.tabs.sendMessage(activeTwitchTabId, { type: "TDVR_GET_RECORD_STATUS" }, (resp) => {
      if (!chrome.runtime.lastError && resp && typeof resp.isRecording === "boolean") {
        updatePopupRecordingUI(resp.isRecording, resp.elapsed);
      }
    });
  } else {
    reloadBtn.disabled = true;
    reloadBtn.title = "No Twitch tab found";
    renderStatus(null);
  }

  isInitialized = true;

  // 3. Event Listeners
  toggle.addEventListener("change", async () => {
    const isEnabled = toggle.checked;
    updateDependencies(isEnabled);
    await chrome.storage.local.set({ enabled: isEnabled });
    markNeedsReload();
  });

  toggleIncognitoMode.addEventListener("change", async () => {
    await chrome.storage.local.set({ enableInIncognitoMode: toggleIncognitoMode.checked });
    markNeedsReload();
  });

  togglePlayerButtons.addEventListener("change", async () => {
    updateQuickSeekAvailability();
    await chrome.storage.local.set({ enablePlayerButtons: togglePlayerButtons.checked });
  });

  toggleSpeedButton.addEventListener("change", async () => {
    await chrome.storage.local.set({ enableSpeedButton: toggleSpeedButton.checked });
  });

  toggleClipButton.addEventListener("change", async () => {
    await chrome.storage.local.set({ enableClipButton: toggleClipButton.checked });
  });

  clipChips.forEach((chip) => {
    chip.addEventListener("click", async () => {
      const sec = parseInt(chip.dataset.clipSec, 10);
      currentClipSec = sec;
      setSelectedClipDuration(sec);
      await chrome.storage.local.set({ clipDurationSeconds: sec });
    });
  });

  bitrateChips.forEach((chip) => {
    chip.addEventListener("click", async () => {
      const bps = parseInt(chip.dataset.bitrate, 10);
      setSelectedBitrate(bps);
      await chrome.storage.local.set({ recordingBitrate: bps });
    });
  });

  btnSaveClipNow.addEventListener("click", async () => {
    if (!activeTwitchTabId) return;
    btnSaveClipNow.disabled = true;
    if (saveClipBtnText) saveClipBtnText.textContent = "Capturing Clip...";
    try {
      await chrome.tabs.sendMessage(activeTwitchTabId, {
        type: "TDVR_TRIGGER_CLIP",
        duration: currentClipSec,
      });
    } catch (e) {
    } finally {
      btnSaveClipNow.disabled = !toggle.checked;
      setSelectedClipDuration(currentClipSec);
    }
  });

  toggleRecordButton.addEventListener("change", async () => {
    await chrome.storage.local.set({ enableRecordButton: toggleRecordButton.checked });
  });

  toggleFullStreamButton.addEventListener("change", async () => {
    await chrome.storage.local.set({ enableFullStreamButton: toggleFullStreamButton.checked });
  });

  btnToggleRecordNow.addEventListener("click", async () => {
    if (!activeTwitchTabId) return;
    try {
      const resp = await chrome.tabs.sendMessage(activeTwitchTabId, {
        type: "TDVR_TOGGLE_RECORD",
      });
      if (resp && typeof resp.isRecording === "boolean") {
        updatePopupRecordingUI(resp.isRecording, "00:00");
      }
    } catch (e) { }
  });

  bindCheckboxGroup(rewindInputs, "rewindButtons");
  bindCheckboxGroup(forwardInputs, "forwardButtons");

  toggleHotkeys.addEventListener("change", async () => {
    await chrome.storage.local.set({ enableHotkeys: toggleHotkeys.checked });
  });

  stepChips.forEach((chip) => {
    chip.addEventListener("click", async () => {
      const stepVal = parseInt(chip.dataset.step, 10);
      setSelectedStep(stepVal);
      await chrome.storage.local.set({ seekStepSeconds: stepVal });
    });
  });

  toggleContinueVod.addEventListener("change", async () => {
    await chrome.storage.local.set({ continueVodOnOffline: toggleContinueVod.checked });
  });

  toggleHomeAutoplay.addEventListener("change", async () => {
    await chrome.storage.local.set({ preventHomeAutoplay: toggleHomeAutoplay.checked });
    markNeedsReload();
  });

  // 4. Reload Button Handler
  function createReloadSvg(className, d, stroke = "currentColor", strokeWidth = "2.3") {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    if (className) svg.setAttribute("class", className);
    svg.setAttribute("width", "14");
    svg.setAttribute("height", "14");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", stroke);
    svg.setAttribute("stroke-width", strokeWidth);
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
    return svg;
  }

  function doReload(tabId) {
    chrome.tabs.reload(tabId);
    clearNeedsReload();

    reloadBtn.disabled = true;
    reloadBtn.textContent = "";
    reloadBtn.appendChild(
      createReloadSvg("spin-icon", "M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67", "currentColor", "2.5")
    );

    setTimeout(() => {
      reloadBtn.textContent = "";
      const checkSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      checkSvg.setAttribute("width", "14");
      checkSvg.setAttribute("height", "14");
      checkSvg.setAttribute("viewBox", "0 0 24 24");
      checkSvg.setAttribute("fill", "none");
      checkSvg.setAttribute("stroke", "#10b981");
      checkSvg.setAttribute("stroke-width", "2.5");
      checkSvg.setAttribute("stroke-linecap", "round");
      checkSvg.setAttribute("stroke-linejoin", "round");
      const polyline = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
      polyline.setAttribute("points", "20 6 9 17 4 12");
      checkSvg.appendChild(polyline);
      reloadBtn.appendChild(checkSvg);

      setTimeout(() => {
        reloadBtn.textContent = "";
        reloadBtn.appendChild(
          createReloadSvg("reload-icon", "M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67")
        );
        reloadBtn.disabled = false;
      }, 800);
    }, 450);
  }

  reloadBtn.addEventListener("click", async () => {
    if (!activeTwitchTabId) {
      activeTwitchTabId = await findTwitchTab();
    }
    if (activeTwitchTabId) {
      doReload(activeTwitchTabId);
    }
  });

  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (sender?.tab?.id && activeTwitchTabId && sender.tab.id !== activeTwitchTabId) return;
    if (msg?.type === "TDVR_RECORD_STATUS") {
      updatePopupRecordingUI(msg.isRecording, msg.elapsed);
    } else if (msg?.type === "TDVR_STREAM_STATUS") {
      renderStatus(msg.status);
    }
  });
});
