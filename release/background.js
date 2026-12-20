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

function formatDurationLabel(sec) {
  return sec >= 60 ? `${Math.round(sec / 60)}m` : `${Math.round(sec)}s`;
}

function nextPlaylistUri(lines, startIdx) {
  for (let i = startIdx; i < lines.length; i++) {
    const candidate = lines[i].trim();
    if (!candidate) continue;
    if (candidate.startsWith("#")) {
      if (candidate.startsWith("#EXTINF:") || candidate.startsWith("#EXT-X-STREAM-INF:")) return null;
      continue;
    }
    return candidate;
  }
  return null;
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
  const usherUrl = `https://usher.ttvnw.net/vod/${encodeURIComponent(vodId)}.m3u8?nauth=${encodeURIComponent(tok.value)}&nauthsig=${encodeURIComponent(tok.signature)}&allow_source=true&player=twitchweb`;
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
      const nextUri = nextPlaylistUri(masterLines, i + 1);
      if (nextUri && nextUri.includes(".m3u8")) {
        variants.push({ bw, url: new URL(nextUri, usherUrl).href });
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
    if (line.startsWith("#EXT-X-MAP:")) {
      const match = line.match(/URI="([^"]+)"/);
      if (match) currentInitMap = match[1];
    } else if (line.startsWith("#EXTINF:")) {
      const durMatch = line.match(/#EXTINF:([0-9.]+)/);
      const dur = durMatch ? parseFloat(durMatch[1]) : 10.0;
      const nextUri = nextPlaylistUri(lines, i + 1);
      if (nextUri) {
        segments.push({ dur, file: nextUri, initMap: currentInitMap });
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

  const firstCleanFile = (chosenSegments[0]?.file || "").split(/[?#]/)[0];
  const isMp4 = Boolean(activeInitMap) || /\.(mp4|m4s)$/i.test(firstCleanFile);
  const ext = isMp4 ? "mp4" : "ts";
  const mimeType = isMp4 ? "video/mp4" : "video/mp2t";

  // Always run through splitSegmentsIntoParts so mid-clip #EXT-X-MAP changes also split cleanly
  const parts = splitSegmentsIntoParts(chosenSegments, baseUrl, selectedBandwidth, currentInitMap);

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const durLabel = fromStart ? formatTimeLabel(accumulatedDur) : formatDurationLabel(accumulatedDur);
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
    initMapUrl: parts[0]?.initMapUrl || null,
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

async function checkVodContinuation(channel, vodId, expectedCreatedAt = null) {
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
    const expectedMs = expectedCreatedAt ? Date.parse(expectedCreatedAt) : NaN;
    const edges = data?.data?.user?.videos?.edges || [];
    const matchingEdge = edges.find((e) => {
      const node = e?.node;
      if (!node?.id) return false;
      const createdMs = Date.parse(node.createdAt || "");
      if (!isNaN(expectedMs) && !isNaN(createdMs)) {
        return Math.abs(createdMs - expectedMs) < 10 * 60 * 1000;
      }
      if (node.status === "RECORDING") return true;
      if (isNaN(createdMs)) return false;
      const lengthMs = typeof node.lengthSeconds === "number" && node.lengthSeconds > 0 ? node.lengthSeconds * 1000 : 0;
      const endedMs = createdMs + lengthMs;
      return Date.now() - endedMs < 30 * 60 * 1000;
    });
    if (matchingEdge?.node?.id) {
      video = matchingEdge.node;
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
    checkVodContinuation(message.channel, message.vodId, message.createdAt || null)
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
});
