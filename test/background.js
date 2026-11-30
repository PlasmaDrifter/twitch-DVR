// Minimal MV3 background script for Twitch DVR
const DEFAULT_SETTINGS = {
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
  rewindButtons: { "30s": false, "1m": true, "3m": false, "5m": true, "10m": false, "30m": false },
  forwardButtons: { "30s": false, "1m": true, "3m": false, "5m": true, "10m": false, "30m": false },
};

const GQL_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const missing = {};
  for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
    if (existing[key] === undefined) {
      missing[key] = val;
    }
  }
  if (Object.keys(missing).length > 0) {
    await chrome.storage.local.set(missing);
  }
});

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveRecordingVodId(cleanChannel) {
  if (!cleanChannel) return null;
  const vodRes = await fetchWithTimeout("https://gql.twitch.tv/gql", {
    method: "POST",
    headers: {
      "Client-Id": GQL_CLIENT_ID,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: "query($login:String!){user(login:$login){stream{id archiveVideo{id status}} videos(first:5,sort:TIME,type:ARCHIVE){edges{node{id status createdAt}}}}}",
      variables: { login: cleanChannel },
    }),
  });
  if (!vodRes.ok) throw new Error("GQL VOD query failed");
  const vodData = await vodRes.json();
  const liveArchive = vodData?.data?.user?.stream?.archiveVideo;
  if (liveArchive?.id && liveArchive?.status === "RECORDING") {
    return liveArchive.id;
  }
  const edges = vodData?.data?.user?.videos?.edges || [];
  const recordingEdge = edges.find((e) => e?.node?.status === "RECORDING");
  return recordingEdge?.node?.id || null;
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

const MAX_PART_BYTES = 800 * 1024 * 1024; // 800 MB target cap per downloaded part
const MAX_PART_SECONDS = 1800; // 30 minutes max per part when bitrate is unknown

function splitSegmentsIntoParts(chosenSegments, baseUrl, selectedBandwidth, fallbackInitMap) {
  const bytesPerSec = selectedBandwidth > 0 ? selectedBandwidth / 8 : 0;
  const parts = [];

  let partSegs = [];
  let partDur = 0;
  let partInitMap = chosenSegments[0]?.initMap || fallbackInitMap || null;

  function flushPart() {
    if (partSegs.length === 0) return;
    parts.push({
      segmentFiles: partSegs.map((s) => s.file),
      initMapUrl: partInitMap ? new URL(partInitMap, baseUrl).href : null,
      durationSec: Math.round(partDur),
    });
    partSegs = [];
    partDur = 0;
  }

  for (const seg of chosenSegments) {
    const segInit = seg.initMap || fallbackInitMap || null;
    const initChanged = partSegs.length > 0 && segInit !== partInitMap;
    const exceedsDuration = partSegs.length > 0 && partDur + seg.dur > MAX_PART_SECONDS;
    const exceedsBytes = partSegs.length > 0 && bytesPerSec > 0 && (partDur + seg.dur) * bytesPerSec > MAX_PART_BYTES;

    if (initChanged || exceedsDuration || exceedsBytes) {
      flushPart();
      partInitMap = segInit;
    }

    if (partSegs.length === 0) {
      partInitMap = segInit;
    }
    partSegs.push(seg);
    partDur += seg.dur;
  }

  flushPart();
  return parts;
}

async function fetchServerDvrClip(channel, durationSec, knownVodId, playheadInfo, isRecording = false, fromStart = false) {
  const rawChannel = (channel || "").toLowerCase().trim();
  const safeChannel = rawChannel.replace(/[^a-z0-9_-]/gi, "_") || "twitch";
  let vodId = knownVodId;

  console.log("[Twitch DVR] fetchServerDvrClip requested:", {
    channel: rawChannel,
    durationSec,
    knownVodId,
    playheadInfo,
    isRecording,
    fromStart,
  });

  // 1. Resolve VOD ID if not already provided
  if (!vodId) {
    vodId = await resolveRecordingVodId(rawChannel);
  }

  if (!vodId) {
    throw new Error("No active recording VOD archive found for this channel");
  }

  // 2. Query Playback Access Token
  const tokenRes = await fetchWithTimeout("https://gql.twitch.tv/gql", {
    method: "POST",
    headers: {
      "Client-Id": GQL_CLIENT_ID,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: 'query($vodID:ID!){videoPlaybackAccessToken(id:$vodID,params:{platform:"web",playerBackend:"mediaplayer",playerType:"site"}){value signature}}',
      variables: { vodID: vodId },
    }),
  });
  if (!tokenRes.ok) throw new Error("Playback token query failed");
  const tokenData = await tokenRes.json();
  const tok = tokenData?.data?.videoPlaybackAccessToken;
  if (!tok?.value || !tok?.signature) throw new Error("Missing token signature");

  // 3. Fetch Usher Master Playlist
  const usherUrl = `https://usher.ttvnw.net/vod/${vodId}.m3u8?nauth=${encodeURIComponent(tok.value)}&nauthsig=${tok.signature}&allow_source=true&player=twitchweb`;
  const usherRes = await fetchWithTimeout(usherUrl);
  if (!usherRes.ok) throw new Error(`Usher request failed (${usherRes.status})`);
  const masterM3u8 = await usherRes.text();

  // 4. Select absolute highest quality variant playlist (e.g. 1080p60 Source / maximum bitrate)
  const masterLines = masterM3u8.split("\n");
  const variants = [];
  for (let i = 0; i < masterLines.length; i++) {
    const line = masterLines[i].trim();
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const bwMatch = line.match(/BANDWIDTH=(\d+)/);
      const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
      const nextLine = masterLines[i + 1]?.trim();
      if (nextLine && !nextLine.startsWith("#") && nextLine.includes(".m3u8")) {
        variants.push({ bw, url: new URL(nextLine, usherUrl).href });
      }
    }
  }

  let variantUrl = null;
  let selectedBandwidth = 0;
  if (variants.length > 0) {
    variants.sort((a, b) => b.bw - a.bw);
    variantUrl = variants[0].url;
    selectedBandwidth = variants[0].bw || 0;
  } else {
    for (const rawLine of masterLines) {
      const trimmed = rawLine.trim();
      if (trimmed && !trimmed.startsWith("#") && trimmed.includes(".m3u8")) {
        variantUrl = new URL(trimmed, usherUrl).href;
        break;
      }
    }
  }
  if (!variantUrl) throw new Error("No variant playlist found in master");

  // 5. Fetch Variant Playlist
  const variantRes = await fetchWithTimeout(variantUrl, {}, 15000);
  if (!variantRes.ok) throw new Error("Failed to fetch variant playlist");
  const variantM3u8 = await variantRes.text();

  // 6. Parse segments (tracking init map per segment) and calculate target window
  const lines = variantM3u8.split("\n");
  const segments = [];
  let currentInitMap = null;
  let totalPlaylistDur = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith("#EXT-X-MAP:URI=")) {
      const match = line.match(/URI="([^"]+)"/);
      if (match) currentInitMap = match[1];
    } else if (line.startsWith("#EXTINF:")) {
      const durMatch = line.match(/#EXTINF:([0-9.]+)/);
      const dur = durMatch ? parseFloat(durMatch[1]) : 10.0;
      const nextLine = lines[i + 1]?.trim();
      if (nextLine && !nextLine.startsWith("#")) {
        segments.push({ dur, file: nextLine, initMap: currentInitMap });
        totalPlaylistDur += dur;
      }
    }
  }

  if (segments.length === 0) throw new Error("No segments found in DVR playlist");

  const isRewound = !isRecording && !fromStart && Boolean(playheadInfo?.isRewound);
  const isDvrMode = !isRecording && !fromStart && Boolean(playheadInfo?.isDvrMode);

  let targetEndTime = totalPlaylistDur;
  let endIdx = segments.length - 1;
  let startIdx = 0;
  let accumulatedDur = totalPlaylistDur;

  if (!fromStart) {
    if (isDvrMode && typeof playheadInfo?.currentTime === "number" && playheadInfo.currentTime > 0) {
      targetEndTime = Math.min(totalPlaylistDur, playheadInfo.currentTime);
    } else if (isRewound && typeof playheadInfo?.offsetFromLive === "number" && playheadInfo.offsetFromLive > 4) {
      targetEndTime = Math.max(0, totalPlaylistDur - playheadInfo.offsetFromLive);
    }

    if (targetEndTime < totalPlaylistDur) {
      let cum = 0;
      for (let i = 0; i < segments.length; i++) {
        cum += segments[i].dur;
        if (cum >= targetEndTime) {
          endIdx = i;
          break;
        }
      }
    }

    const targetDur = Math.max(2, durationSec || 120);
    startIdx = endIdx;
    accumulatedDur = 0;

    for (let i = endIdx; i >= 0; i--) {
      startIdx = i;
      accumulatedDur += segments[i].dur;
      if (accumulatedDur >= targetDur) break;
    }
  }

  const chosenSegments = segments.slice(startIdx, endIdx + 1);
  const baseUrl = variantUrl.substring(0, variantUrl.lastIndexOf("/") + 1);
  const activeInitMap = chosenSegments[0]?.initMap || currentInitMap;
  const fullInitMapUrl = activeInitMap ? new URL(activeInitMap, baseUrl).href : null;

  const firstCleanFile = (chosenSegments[0]?.file || "").split(/[?#]/)[0];
  const isMp4 = Boolean(activeInitMap) || /\.(mp4|m4s)$/i.test(firstCleanFile);
  const ext = isMp4 ? "mp4" : "ts";
  const mimeType = isMp4 ? "video/mp4" : "video/mp2t";

  const shouldSplit = Boolean(fromStart) || accumulatedDur > MAX_PART_SECONDS || (selectedBandwidth > 0 && (accumulatedDur * selectedBandwidth) / 8 > MAX_PART_BYTES);
  const parts = shouldSplit
    ? splitSegmentsIntoParts(chosenSegments, baseUrl, selectedBandwidth, currentInitMap)
    : [{
        segmentFiles: chosenSegments.map((seg) => seg.file),
        initMapUrl: fullInitMapUrl,
        durationSec: Math.round(accumulatedDur),
      }];

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const durLabel = fromStart
    ? formatTimeLabel(accumulatedDur)
    : (accumulatedDur >= 60 ? `${Math.round(accumulatedDur / 60)}m` : `${Math.round(accumulatedDur)}s`);
  const filePrefix = fromStart ? "Full" : (isRecording ? "Recording" : "Clip");
  const posLabel = (fromStart || isRecording) ? "" : (isRewound ? `_at_${formatTimeLabel(targetEndTime)}` : `_Last_${durLabel}`);
  const filename = `TwitchDVR_${safeChannel}_${filePrefix}_${durLabel}${posLabel}_${timestamp}.${ext}`;

  console.log("[Twitch DVR] fetchServerDvrClip prepared metadata:", {
    segmentCount: chosenSegments.length,
    totalParts: parts.length,
    accumulatedDur: Math.round(accumulatedDur),
    targetEndTime: Math.round(targetEndTime),
    isRewound,
    isDvrMode,
    isRecording,
    fromStart: Boolean(fromStart),
    filename,
  });

  return {
    success: true,
    baseUrl,
    segmentFiles: parts.length === 1 ? parts[0].segmentFiles : undefined,
    initMapUrl: parts[0]?.initMapUrl || fullInitMapUrl,
    parts,
    totalParts: parts.length,
    filename,
    mimeType,
    ext,
    actualDuration: Math.round(accumulatedDur),
    channel: rawChannel,
    isRewound,
    targetEndTime: Math.round(targetEndTime),
    isRecording: Boolean(isRecording),
    fromStart: Boolean(fromStart),
  };
}

async function checkVodContinuation(channel, vodId) {
  const cleanChannel = (channel || "").toLowerCase().trim();
  if (!cleanChannel) {
    return { isOffline: false, vodReady: false };
  }

  const hasVod = Boolean(vodId);
  const query = hasVod
    ? "query($login:String!,$vodID:ID!){user(login:$login){stream{id}} video(id:$vodID){id status lengthSeconds}}"
    : "query($login:String!){user(login:$login){stream{id} videos(first:3,sort:TIME,type:ARCHIVE){edges{node{id status lengthSeconds createdAt}}}}}";
  const variables = hasVod ? { login: cleanChannel, vodID: String(vodId) } : { login: cleanChannel };

  const res = await fetchWithTimeout(
    "https://gql.twitch.tv/gql",
    {
      method: "POST",
      headers: {
        "Client-Id": GQL_CLIENT_ID,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
    },
    8000
  );

  if (!res.ok) {
    throw new Error(`GQL continuation check failed (${res.status})`);
  }

  const data = await res.json();
  const stream = data?.data?.user?.stream || null;
  let video = data?.data?.video || null;

  if (!video && !hasVod && stream === null) {
    const recentEdge = data?.data?.user?.videos?.edges?.find((e) => e?.node?.id);
    if (recentEdge?.node?.id) {
      const createdMs = Date.parse(recentEdge.node.createdAt || "");
      if (isNaN(createdMs) || Date.now() - createdMs < 24 * 60 * 60 * 1000) {
        video = recentEdge.node;
      }
    }
  }

  const result = {
    isOffline: stream === null,
    vodReady: Boolean(video?.id),
    resolvedVodId: video?.id || vodId || null,
    vodStatus: video?.status || null,
    lengthSeconds: typeof video?.lengthSeconds === "number" ? video.lengthSeconds : null,
  };
  console.log("[Twitch DVR] checkVodContinuation:", {
    channel: cleanChannel,
    requestedVodId: vodId || null,
    ...result,
  });
  return result;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === "CHECK_VOD_CONTINUATION") {
    checkVodContinuation(message.channel, message.vodId)
      .then((res) => sendResponse({ success: true, ...res }))
      .catch((err) => {
        console.error("[Twitch DVR] checkVodContinuation error:", err);
        sendResponse({ success: false, error: err?.message || String(err) });
      });
    return true;
  }

  if (message && message.type === "FETCH_DVR_CLIP") {
    fetchServerDvrClip(
      message.channel,
      message.durationSeconds,
      message.vodId,
      message.playheadInfo,
      message.isRecording,
      message.fromStart
    )
      .then((res) => sendResponse(res))
      .catch((err) => {
        console.error("[Twitch DVR] fetchServerDvrClip error:", err);
        sendResponse({ success: false, error: err?.message || String(err), fallback: true });
      });
    return true;
  }

  if (message && message.type === "DOWNLOAD_MEDIA" && message.url) {
    chrome.downloads.download(
      {
        url: message.url,
        filename: message.filename || "twitch-recording.webm",
        saveAs: false,
      },
      (downloadId) => {
        const lastErr = chrome.runtime.lastError;
        sendResponse({ success: !lastErr && Boolean(downloadId), downloadId });
      }
    );
    return true;
  }
});
