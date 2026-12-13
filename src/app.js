(function () {
  "use strict";

  const YT_RE = /^https?:\/\/([a-z0-9-]+\.)*(youtube\.com|youtu\.be|music\.youtube\.com)\//i;
  const PLACEHOLDER = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='48' height='48' viewBox='0 0 24 24' fill='none' stroke='%23666' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9 18V5l12-2v13'%3E%3C/path%3E%3Ccircle cx='6' cy='18' r='3'%3E%3C/circle%3E%3Ccircle cx='18' cy='16' r='3'%3E%3C/circle%3E%3C/svg%3E";

  const state = {
    isTauri: Boolean(window.__TAURI__ && window.__TAURI__.core),
    folder: null,
    view: "single",
    selectedTracks: [],
    mode: "sync",
    mediaMode: "audio",
    sizeCache: {},
    probeGen: 0,
    preview: { track: null, data: null, mode: "audio", el: null },
    // Per-track progress for batch downloads
    trackProgress: {}, // trackId -> { percent, status, title }
    trackOrder: [], // ordered list of track IDs for display
    currentTrackIndex: 0, // index into selectedTracks of the track currently being processed
  };

  let syncDeleteCountdown = null;
  let pendingDeletionFiles = [];
  let pendingDeletionStatePath = "";

  const $ = (id) => document.getElementById(id);
  const invoke = (cmd, args) => window.__TAURI__?.core?.invoke(cmd, args || {});

  function fmtMs(ms) {
    if (!ms) return "";
    const m = Math.floor(ms / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    return `${m}:${String(s).padStart(2, "0")}`;
  }
  function fmtS(s) {
    if (!s) return "";
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${String(sec).padStart(2, "0")}`;
  }
  function sizeStr(bytes, est) {
    if (!bytes) return "size unknown";
    const mb = (bytes / 1048576).toFixed(1) + " MB";
    return est ? "≈ " + mb : mb;
  }

  const LOG_LEVEL_MAP = { trace: "trace", debug: "debug", info: "info", warn: "warn", error: "error", success: "info" };

  async function addLog(message, type = "info") {
    const level = LOG_LEVEL_MAP[type] || "info";
    const line = `[${new Date().toLocaleTimeString([], { hour12: false })}] ${message}`;
    try {
      await invoke("log_" + level, { module: "ui", msg: line });
    } catch (e) {
      console.log(`[${level.toUpperCase()}] ${line}`);
    }
  }

  function showToast(message) {
    const region = $("toast-region");
    if (!region) return;
    const t = document.createElement("div");
    t.textContent = message;
    t.style.cssText = "background:var(--surface-elevated);border:1px solid var(--border-strong);color:var(--text);padding:8px 14px;border-radius:10px;box-shadow:var(--shadow-2);font-size:12.5px;";
    region.appendChild(t);
    setTimeout(() => {
      t.style.opacity = "0";
      t.style.transition = "opacity 300ms";
      setTimeout(() => t.remove(), 320);
    }, 2600);
  }

  function setStatus(status, text) {
    const pill = $("status-pill");
    const txt = $("status-text");
    if (pill) pill.dataset.status = status;
    if (txt) txt.textContent = text;
  }

  function setRunning(on) {
    document.documentElement.classList.toggle("is-running", on);
    $("brand-eq")?.classList.toggle("is-live", on);
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("daver-theme", theme); } catch (e) {}
    const label = $("theme-toggle-label");
    if (label) label.textContent = theme === "light" ? "Dark" : "Light";
  }

  function initTheme() {
    let theme = null;
    try { theme = localStorage.getItem("daver-theme"); } catch (e) {}
    if (theme !== "light" && theme !== "dark") {
      theme = (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) ? "light" : "dark";
    }
    applyTheme(theme);
  }

  function setActivityOpen(open) {
    const bar = $("activity-bar");
    if (!bar) return;
    bar.classList.toggle("is-collapsed", !open);
    const body = $("activity-body");
    if (body) body.hidden = !open;
    const t = $("activity-toggle");
    if (t) t.setAttribute("aria-expanded", String(open));
  }

  function updateProgressUI(percent, status) {
    const barFill = $("bar-fill");
    const miniFill = $("activity-mini-fill");
    const phase = $("phase-chip");
    const counts = $("progress-counts");
    const summary = $("activity-summary");
    if (barFill) barFill.style.width = percent + "%";
    if (miniFill) miniFill.style.width = percent + "%";
    if (phase) phase.textContent = status;
    if (counts) counts.textContent = (percent || 0).toFixed(2) + "%";
    if (summary) summary.textContent = (percent || 0).toFixed(2) + "% — " + status;
  }

  function setOverallPercent(percent) {
    const counts = $("progress-counts");
    const barFill = $("bar-fill");
    const miniFill = $("activity-mini-fill");
    if (counts) counts.textContent = (percent || 0).toFixed(2) + "%";
    if (barFill) barFill.style.width = percent + "%";
    if (miniFill) miniFill.style.width = percent + "%";
  }

  function extractTrackTitleFromStatus(status) {
    if (!status) return null;
    const patterns = [
      /^Starting (.+)\.\.\.$/,
      /^Finished (.+)$/,
      /^Converting existing video to MP3: (.+)$/,
      /^Converted \(bandwidth saved\): (.+)$/,
      /^Skipped \(exists\): (.+)$/,
      /^Skipped: (.+)$/,
      /^Retrying (.+) \(Attempt/,
    ];
    for (const re of patterns) {
      const m = status.match(re);
      if (m) return m[1].trim();
    }
    return null;
  }

  // Per-track progress UI functions
  function initTrackProgress(tracks) {
    state.trackProgress = {};
    state.trackOrder = tracks.map(t => t.id);
    const block = $("track-progress-block");
    const list = $("track-progress-list");
    const countEl = $("track-progress-count");
    if (!block || !list) return;
    if (tracks.length <= 1) { block.hidden = true; return; }
    block.hidden = false;
    list.innerHTML = "";
    tracks.forEach(track => {
      const item = document.createElement("div");
      item.className = "track-progress-item";
      item.dataset.trackId = track.id;
      item.innerHTML = `
        <div class="track-progress-item-header">
          <span class="track-progress-item-title">${track.title || track.id}</span>
          <span class="track-progress-item-percent">0.00%</span>
        </div>
        <div class="track-progress-item-bar"><div class="track-progress-item-fill"></div></div>
        <div class="track-progress-item-status">Waiting…</div>
      `;
      list.appendChild(item);
    });
    if (countEl) countEl.textContent = `0 / ${tracks.length}`;
  }

  function updateTrackProgress(trackId, percent, status) {
    const track = state.trackProgress[trackId] || { percent: 0, status: "Waiting…" };
    track.percent = typeof percent === "number" ? percent : track.percent;
    if (status) track.status = status;
    state.trackProgress[trackId] = track;

    const item = $(`track-progress-list`)?.querySelector(`[data-track-id="${trackId}"]`);
    if (!item) return;
    const fill = item.querySelector(".track-progress-item-fill");
    const percentEl = item.querySelector(".track-progress-item-percent");
    const statusEl = item.querySelector(".track-progress-item-status");
    if (fill) fill.style.width = track.percent + "%";
    if (percentEl) percentEl.textContent = track.percent.toFixed(2) + "%";
    if (statusEl) statusEl.textContent = track.status;

    // Update completed count
    const completed = state.trackOrder.filter(id => (state.trackProgress[id]?.percent || 0) >= 100).length;
    const countEl = $("track-progress-count");
    if (countEl) countEl.textContent = `${completed} / ${state.trackOrder.length}`;
  }

  function resetTrackProgress() {
    const block = $("track-progress-block");
    if (block) block.hidden = true;
    state.trackProgress = {};
    state.trackOrder = [];
  }

  if (window.__TAURI__ && window.__TAURI__.event) {
    window.__TAURI__.event.listen("download-progress", (event) => {
      const { percent, status } = event.payload || {};
      const tracks = state.selectedTracks || [];
      const total = tracks.length;

      // Determine which track this status refers to via title extraction
      const trackTitle = extractTrackTitleFromStatus(status);
      let trackIdx = -1;
      if (trackTitle && total > 0) {
        trackIdx = tracks.findIndex(t => t.title === trackTitle);
        if (trackIdx >= 0) state.currentTrackIndex = trackIdx;
      }
      // Fallback: derive index from overall percent
      if (trackIdx < 0 && total > 0) {
        trackIdx = Math.min(Math.floor((percent || 0) / 100 * total), total - 1);
      }

      // Compute the true overall percent: completed tracks + fraction of current track
      let overall = percent || 0;
      if (total > 0 && trackIdx >= 0) {
        const s = (status || "").toLowerCase();
        let curFrac = 0;
        if (s.includes("finish") || s.includes("done") || s.includes("skip") || s.includes("convert")) curFrac = 1;
        else if (s.includes("start") || s.includes("wait")) curFrac = 0;
        else if (s.includes("retry")) curFrac = 0.5;
        overall = ((trackIdx + curFrac) / total) * 100;
      }
      updateProgressUI(overall, status || "Working…");
      const bar = $("progress-bar");
      if (bar) bar.classList.remove("is-empty");

      if (status) {
        const s = status.toLowerCase();
        if (s.includes("wait") || s.includes("start")) addLog(status, "info");
        else if (s.includes("retry")) addLog(status, "warn");
        else if (s.includes("skip") || s.includes("tag")) addLog(status, "info");
        else if (s.includes("finish") || s.includes("done")) addLog(status, "success");
        else if (s.includes("running") || s.includes("moving") || s.includes("processing")) addLog(status, "debug");
      }

      // Update per-track progress
      if (total > 1 && trackIdx >= 0) {
        const track = tracks[trackIdx];
        if (track) {
          const s = (status || "").toLowerCase();
          let trackPercent = 0;
          if (s.includes("start") || s.includes("wait")) trackPercent = 0;
          else if (s.includes("skip")) trackPercent = 100;
          else if (s.includes("finish") || s.includes("done")) trackPercent = 100;
          else if (s.includes("converting") || s.includes("converted")) trackPercent = 100;
          else if (s.includes("retry")) trackPercent = 50;
          else if (s.includes("running") || s.includes("moving") || s.includes("processing")) trackPercent = 95;
          updateTrackProgress(track.id, trackPercent, status);
        }
      }
    });

    window.__TAURI__.event.listen("download-bytes", (event) => {
      const p = event.payload || {};
      const mb = (n) => ((Number(n) || 0) / 1048576).toFixed(1);
      const el = $("progress-title");
      if (el) el.textContent = `${p.title || "Downloading"} — ${mb(p.downloaded)} / ${mb(p.total)} MB (${(p.percent || 0).toFixed(2)}%)`;

      const tracks = state.selectedTracks || [];
      const total = tracks.length;
      let track = null;
      if (p.title) {
        const idx = tracks.findIndex(t => t.title === p.title);
        if (idx >= 0) { track = tracks[idx]; state.currentTrackIndex = idx; }
      }
      if (!track && total > 0) track = tracks[state.currentTrackIndex];

      // Always update overall percent during byte-level download
      if (total > 0) {
        const trackPct = p.percent || 0;
        const idx = track ? tracks.indexOf(track) : state.currentTrackIndex;
        const overall = ((idx + trackPct / 100) / total) * 100;
        setOverallPercent(overall);
      }

      if (track && total > 1) updateTrackProgress(track.id, p.percent || 0, "Downloading…");
    });

    window.__TAURI__.event.listen("download-error", (event) => addLog(event.payload?.error || "Unknown error", "error"));
    window.__TAURI__.event.listen("download-log", (event) => addLog(event.payload?.message || "", "warn"));

    window.__TAURI__.event.listen("batch-paused", (event) => {
      const message = (event.payload && event.payload.message) || "YouTube is asking for verification.";
      const modal = $("batch-pause-modal");
      const msgEl = $("batch-pause-msg");
      if (msgEl) msgEl.textContent = message;
      if (modal) modal.style.display = "flex";
      addLog("⏸ Batch paused: " + message, "warn");
    });

    window.__TAURI__.event.listen("sync-deletion-prompt", (event) => {
      const { files, timeout_ms, state_path } = event.payload || {};
      pendingDeletionFiles = files || [];
      pendingDeletionStatePath = state_path || "";
      const modal = $("sync-delete-modal");
      const msgEl = $("sync-delete-msg");
      const timerEl = $("sync-delete-timer");
      if (msgEl) msgEl.textContent = `${pendingDeletionFiles.length} track(s) are no longer in the playlist. Delete them from your device?`;
      if (modal) modal.style.display = "flex";
      let seconds = Math.floor((timeout_ms || 10000) / 1000);
      if (timerEl) timerEl.textContent = seconds;
      if (syncDeleteCountdown) clearInterval(syncDeleteCountdown);
      syncDeleteCountdown = setInterval(() => {
        seconds--;
        if (timerEl) timerEl.textContent = seconds;
        if (seconds <= 0) {
          clearInterval(syncDeleteCountdown);
          closeSyncDeleteModal();
          addLog("Sync: Kept old files (auto-dismissed).", "info");
        }
      }, 1000);
    });
  }

  function updateFolderUi(path) {
    const placeholder = $("folder-placeholder");
    const value = $("folder-value");
    if (placeholder && value) {
      placeholder.hidden = true;
      value.textContent = path;
      value.hidden = false;
    }
  }

  async function loadSettings() {
    if (!state.isTauri) return;
    try {
      const s = await invoke("get_settings");
      if (s.outputDir) { state.folder = s.outputDir; updateFolderUi(s.outputDir); }
      if (s.mediaMode === "video") setMediaMode("video"); else setMediaMode("audio");
      if (typeof s.overwrite === "boolean") state.mode = s.overwrite ? "download" : "sync";
      const savedRadio = $(s.overwrite ? "mode-download" : "mode-sync");
      if (savedRadio) savedRadio.checked = true;
    } catch (e) {
      addLog("Could not load settings: " + e, "warn");
    }
  }

  async function persistSettings() {
    if (!state.isTauri) return;
    try {
      await invoke("save_settings", {
        settings: {
          source: "none",
          outputDir: state.folder || null,
          mediaMode: state.mediaMode,
          quality: ($("quality-select")?.value || ""),
          overwrite: state.mode === "download"
        },
      });
    } catch (e) { console.warn("save_settings failed", e); }
  }

  async function browseFolder() {
    if (!state.isTauri) return alert("Folder picker works only in the Tauri app.");
    try {
      const path = await invoke("pick_folder");
      if (path) { state.folder = path; updateFolderUi(path); checkReady(); persistSettings(); }
    } catch (e) { addLog("Could not open folder picker: " + e, "error"); }
  }

  function setView(view) {
    state.view = view;
    document.querySelectorAll(".mode-btn[data-view]").forEach(b => {
      const active = b.dataset.view === view;
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-selected", String(active));
    });
    ["single", "bulk", "history"].forEach(v => {
      const el = $("view-" + v);
      if (el) { el.classList.toggle("is-active", v === view); el.hidden = v !== view; }
    });
    const syncCard = $("mode-sync-card");
    if (view === "bulk") {
      if (syncCard) syncCard.style.display = "none";
      const dl = $("mode-download"); if (dl) dl.checked = true;
      // Force download mode for bulk but don't persist it — restore user's preference when leaving bulk
      state.mode = "download";
      setMode(false); // don't persist
      $("bulk-note").textContent = "⚠ Sync is not supported in bulk link mode — bulk always downloads.";
    } else {
      if (syncCard) syncCard.style.display = "";
      setMode(); // persist user's actual preference
    }
    if (view === "history") loadHistory();
    updatePreviewBtn();
  }

  function setMode(persist = true) {
    const isSync = $("mode-sync")?.checked;
    state.mode = isSync ? "sync" : "download";
    const downloadCard = $("mode-download")?.closest(".mode-card");
    const syncCardEl = $("mode-sync-card");
    if (downloadCard) downloadCard.classList.toggle("is-selected", !isSync);
    if (syncCardEl) syncCardEl.classList.toggle("is-selected", !!isSync);
    const textEl = $("what-happens-text");
    const startBtn = $("start-btn");
    if (textEl) textEl.textContent = isSync ? "Compares local files, skips existing tracks, downloads new ones." : "Overwrites existing files and downloads every selected track.";
    if (startBtn) startBtn.textContent = isSync ? "Start sync" : "Start download";
    checkReady();
    if (persist) persistSettings();
  }

  function setMediaMode(mode) {
    state.mediaMode = mode === "video" ? "video" : "audio";
    document.querySelectorAll("[data-media-mode]").forEach(btn => {
      btn.classList.toggle("is-active", btn.dataset.mediaMode === state.mediaMode);
    });
    const qualityLabel = $("quality-label");
    if (qualityLabel) qualityLabel.textContent = state.mediaMode === "video" ? "Video quality" : "Audio quality";
    if (state.selectedTracks.length > 0) {
      if (state.selectedTracks.length > 1) populateBulkDropdown(state.selectedTracks);
      else populateQualityDropdown(state.selectedTracks[0]);
    }
    persistSettings();
    const q = $("url-input");
    if (q && q.value.trim() && !/^(https?:\/\/|spotify:)/i.test(q.value.trim()) && !$("search-results").hidden) {
      triggerSearch();
    }
  }

  function checkReady() {
    const startBtn = $("start-btn");
    const sel = $("quality-select");
    if (!startBtn) return;
    const hasQuality = sel.value && sel.value !== "";
    startBtn.disabled = !(state.folder && state.selectedTracks.length > 0 && hasQuality);
    updatePreviewBtn();
    updateStats();
  }

  function updatePreviewBtn() {
    const btn = $("preview-btn");
    if (btn) btn.hidden = !(state.view === "single" && state.selectedTracks.length === 1);
  }

  function updateStats() {
    $("stat-tracks").textContent = String(state.selectedTracks.length);
    updateTotal();
  }

  function ensureTotalEl() {
    let el = $("quality-total");
    if (el) return el;
    const sel = $("quality-select");
    if (!sel || !sel.parentElement) return null;
    el = document.createElement("p");
    el.id = "quality-total";
    el.className = "field-note";
    sel.parentElement.appendChild(el);
    return el;
  }

  function setTotalText(t) {
    const el = ensureTotalEl();
    if (el) { el.hidden = false; el.textContent = t; }
  }

  function pickRow(rows, mode, value) {
    const list = (rows || []).filter(q => mode === "audio" ? q.type === "audio" : q.type === "video");
    if (!list.length) return null;
    const n = parseInt(value, 10);
    if (!isNaN(n)) {
      const key = mode === "audio" ? "abr" : "height";
      const exact = list.find(q => q[key] === n);
      if (exact) return exact;
      const lower = list.filter(q => q[key] <= n).sort((a, b) => b[key] - a[key])[0];
      if (lower) return lower;
    }
    return list.slice().sort((a, b) => mode === "audio" ? b.abr - a.abr : b.height - a.height)[0];
  }

  function updateTotal() {
    const el = ensureTotalEl();
    if (!el) { $("stat-size").textContent = "—"; return; }
    const tracks = state.selectedTracks || [];
    if (!tracks.length) { el.textContent = ""; el.hidden = true; $("stat-size").textContent = "—"; return; }
    el.hidden = false;
    const sel = $("quality-select");
    const val = sel ? sel.value : "";
    const mode = state.mediaMode;
    let bytes = 0, unknown = 0, est = false;
    tracks.forEach(t => {
      const all = state.sizeCache[t.id] || [];
      const rows = all.filter(q => mode === "audio"
        ? (q.type === "audio" || (!q.height && (q.vcodec === "none" || !q.vcodec)))
        : (q.type === "video" || q.height > 0));
      const row = pickRow(rows, mode, val);
      if (!row || !row.size_bytes) { unknown++; return; }
      bytes += Number(row.size_bytes) || 0;
      if (row.size_kind === "estimate") est = true;
    });
    const mb = (bytes / 1048576).toFixed(1);
    const label = mode === "video" ? (val ? val + "p" : "best") : (val ? val + " kbps" : "best");
    let txt = tracks.length + " track" + (tracks.length > 1 ? "s" : "") + " · " +
      (est ? "≈ " : "") + mb + " MB total at " + label;
    if (unknown && tracks.length > 1) txt += " · " + unknown + " unpriced";
    el.textContent = txt;
    $("stat-size").textContent = bytes ? (est ? "≈ " : "") + mb + " MB" : "—";
  }

  const PROBE_CONCURRENCY = 4;

  function loadSizeCache() {
    try {
      const raw = localStorage.getItem("daver-size-cache");
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data && typeof data === "object" && data.v === 1 && data.cache) {
        const now = Date.now();
        const TTL = 7 * 24 * 60 * 60 * 1000; // 7 days
        Object.keys(data.cache).forEach(k => {
          const entry = data.cache[k];
          if (entry && entry.ts && now - entry.ts < TTL && Array.isArray(entry.q)) {
            state.sizeCache[k] = entry.q;
          }
        });
      }
    } catch (e) { console.warn("loadSizeCache failed", e); }
  }

  function saveSizeCache() {
    try {
      const cache = {};
      const now = Date.now();
      let count = 0;
      Object.keys(state.sizeCache).forEach(k => {
        if (state.sizeCache[k] && state.sizeCache[k].length && count < 500) {
          cache[k] = { ts: now, q: state.sizeCache[k] };
          count++;
        }
      });
      localStorage.setItem("daver-size-cache", JSON.stringify({ v: 1, cache }));
    } catch (e) { console.warn("saveSizeCache failed", e); }
  }

  async function probeOne(t, gen) {
    let probeUrl = t.id;
    if (!YT_RE.test(t.id)) {
      try {
        const tr = await invoke("resolve_target", {
          query: t.id, song: t.title || "", artist: t.artist || "",
          mediaMode: state.mediaMode, durationS: (t.durationMs || 0) / 1000
        });
        if (tr && tr.target && YT_RE.test(tr.target)) probeUrl = tr.target;
        else { state.sizeCache[t.id] = []; return; }
      } catch (e) { state.sizeCache[t.id] = []; return; }
    }
    if (state.sizeCache[t.id]) return;
    try {
      const r = await invoke("probe_size", { url: probeUrl, quality: "best", fast: true });
      // Only honour probeGen cancellation when explicitly passed (single-track probes)
      if (gen !== undefined && gen !== state.probeGen) return;
      state.sizeCache[t.id] = (r && r.qualities) || [];
      addLog("Priced: " + (t.title || t.id) + " (" + ((r && r.qualities) || []).length + " formats)", "info");
    } catch (e) {
      if (gen === undefined || gen === state.probeGen) { state.sizeCache[t.id] = []; addLog("Size probe failed: " + (t.title || t.id), "warn"); }
    }
  }

  async function probeAll(tracks) {
    const all = (tracks || []).filter(t => t && t.id);
    const list = all.filter(t => !state.sizeCache[t.id]);
    let done = 0;
    const total = all.length; // show progress against ALL tracks, not just uncached
    const worker = async () => {
      while (true) {
        const t = list.shift();
        if (!t) return;
        await probeOne(t);
        done++;
        if (total > 0) {
          setTotalText("Pricing " + done + " / " + total + "…");
          updateTotal();
        }
      }
    };
    // Count already-cached tracks as done immediately so the counter starts high
    done = total - list.length;
    if (total > 0) setTotalText("Pricing " + done + " / " + total + "…");
    const workers = [];
    const n = Math.min(PROBE_CONCURRENCY, list.length);
    for (let i = 0; i < n; i++) workers.push(worker());
    await Promise.all(workers);
    updateTotal();
    saveSizeCache();
  }

  async function resolveSingle(query) {
    const container = $("search-results");
    if (!container) return [];
    container.hidden = false;
    container.innerHTML = '<div class="results-empty">Searching…</div>';
    try {
      const isLink = /^(https?:\/\/|spotify:)/i.test(query);
      const payload = isLink ? query : `daver:${state.mediaMode}:${query}`;
      const results = await invoke("resolve_input", { input: payload, mediaMode: state.mediaMode });

      if (!results || results.length === 0) {
        container.innerHTML = '<div class="results-empty">No results found.</div>';
        addLog("No results found.", "warn");
        return [];
      }
      addLog(`Found ${results.length} matches.`, "success");
      renderResults(results, container, { preview: true });
      if (results.length > 0) {
        const isPlaylistSet = results.some(r => Boolean(r.folderName));
        if (isPlaylistSet || results.length > 1) {
          state.selectedTracks = results;
          checkReady();
          populateBulkDropdown(results);
        } else {
          state.selectedTracks = results;
          populateQualityDropdown(results[0]);
          checkReady();
        }
      }
      return results;
    } catch (e) {
      container.innerHTML = `<div class="results-empty">Search error: ${e}</div>`;
      addLog(`Search error: ${e}`, "error");
      return [];
    }
  }

  async function resolveBulk() {
    const textarea = $("urls-input");
    const container = $("bulk-results");
    if (!textarea || !container) return [];
    const links = Array.from(new Set(
      textarea.value.split("\n").map(l => l.trim()).filter(Boolean)
    ));
    if (!links.length) return [];
    container.hidden = false;
    container.innerHTML = '<div class="results-empty">Resolving ' + links.length + ' link(s)…</div>';
    addLog("Resolving " + links.length + " link(s)...", "info");
    try {
      const all = await invoke("resolve_bulk_input", { inputs: links, mediaMode: state.mediaMode });
      if (!all || !all.length) {
        container.innerHTML = '<div class="results-empty">No results found for any link.</div>';
        return [];
      }
      const seen = new Set();
      const deduped = all.filter(t => t && t.id && !seen.has(t.id) && seen.add(t.id));
      addLog("Resolved " + deduped.length + " track(s) from " + links.length + " link(s).", "success");
      state.selectedTracks = deduped;
      renderResults(deduped, container, { bulk: true });
      checkReady();
      if (deduped.length > 0) await populateBulkDropdown(deduped);
      return deduped;
    } catch (e) {
      container.innerHTML = `<div class="results-empty">Bulk resolve error: ${e}</div>`;
      addLog("Bulk resolve failed: " + e, "error");
      return [];
    }
  }

  function selectTracks(tracks, clickedCard, container) {
    Array.from(container.children).forEach(c => {
      if (c.classList && c.classList.contains("result-card")) c.classList.remove("is-selected");
    });
    if (clickedCard && clickedCard.classList) clickedCard.classList.add("is-selected");
    state.selectedTracks = tracks;
    const input = $("url-input");
    if (input && tracks.length === 1) input.value = `${tracks[0].title} - ${tracks[0].artist}`;
    addLog(`Selected: ${tracks.length} track${tracks.length > 1 ? "s" : ""}`, "success");
    if (tracks.length > 1) populateBulkDropdown(tracks);
    else populateQualityDropdown(tracks[0]);
    checkReady();
  }

  function renderResults(results, container, opts = {}) {
    container.innerHTML = "";
    if (!results.length) {
      container.innerHTML = '<div class="results-empty">No results found.</div>';
      container.hidden = false;
      return;
    }
    const grid = document.createElement("div");
    grid.className = "results-grid";
    const isPlaylistSet = results.some(r => Boolean(r.folderName));
    const showPreview = opts.preview && state.view === "single";
    results.forEach(track => {
      const card = document.createElement("div");
      card.className = "result-card";
      const img = document.createElement("img");
      img.className = "result-cover";
      img.src = track.coverUrl || PLACEHOLDER;
      img.alt = "";
      const info = document.createElement("div");
      info.className = "result-info";
      const title = document.createElement("div");
      title.className = "result-title";
      title.textContent = track.title || "—";
      const meta = document.createElement("div");
      meta.className = "result-meta";
      const parts = [track.artist, track.year, fmtMs(track.durationMs)].filter(Boolean);
      meta.textContent = parts.join(" • ");
      info.appendChild(title);
      info.appendChild(meta);
      card.appendChild(img);
      card.appendChild(info);
      if (showPreview && track.previewUrl) {
        const btn = document.createElement("button");
        btn.className = "result-preview-btn";
        btn.type = "button";
        btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m10 8 6 4-6 4z"/></svg>';
        btn.addEventListener("click", (e) => { e.stopPropagation(); openPreview(track); });
        card.appendChild(btn);
      }
      card.addEventListener("click", () => {
        if (opts.bulk || isPlaylistSet) selectTracks(results, card, container);
        else selectTracks([track], card, container);
      });
      grid.appendChild(card);
    });
    container.appendChild(grid);
    container.hidden = false;
  }

  async function populateQualityDropdown(track) {
    const sel = $("quality-select");
    if (!sel) return;
    const box = sel.parentElement;
    if (!track || !track.id) { if (box) box.style.display = "none"; return; }
    if (box) box.style.display = "";
    const gen = ++state.probeGen;
    const mode = state.mediaMode;
    const label = mode === "video" ? "video" : "audio";
    sel.innerHTML = '<option value="">Checking sizes…</option>';
    sel.disabled = true;
    const finish = (html) => {
      if (gen !== state.probeGen) return;
      sel.innerHTML = html;
      sel.disabled = false;
      sel.addEventListener("change", checkReady);
      if (typeof updateTotal === "function") { sel.addEventListener("change", updateTotal); updateTotal(); }
      checkReady();
    };
    const fallback = (why) => {
      finish('<option value="best">Best available ' + label + ' · size unknown</option>');
    };
    let probeUrl = track.id;
    if (!YT_RE.test(track.id)) {
      try {
        const tr = await invoke("resolve_target", {
          query: track.id, song: track.title || "", artist: track.artist || "",
          mediaMode: state.mediaMode, durationS: (track.durationMs || 0) / 1000
        });
        if (tr && tr.target && YT_RE.test(tr.target)) probeUrl = tr.target;
        else { fallback("no YouTube target found"); return; }
      } catch (e) { fallback("target resolve failed: " + e); return; }
    }
    const timer = new Promise(res => setTimeout(() => res({ __timeout: true }), 15000));
    let r;
    try {
      r = await Promise.race([
        invoke("probe_size", { url: probeUrl, quality: "best", fast: true }),
        timer
      ]);
    } catch (e) { fallback("failed: " + e); return; }
    if (gen !== state.probeGen) return;
    if (r && r.__timeout) { fallback("timed out after 15s"); return; }
    const qs = (r && r.qualities) || [];
    const rows = qs.filter(q => mode === "audio"
      ? (q.type === "audio" || (!q.height && (q.vcodec === "none" || !q.vcodec)))
      : (q.type === "video" || q.height > 0));
    if (!rows.length) { fallback("no " + label + " formats returned"); return; }
    let html = '<option value="">Select quality…</option>';
    rows.forEach(q => {
      const bytes = Number(q.size_bytes) || 0;
      const mb = bytes ? (bytes / 1048576).toFixed(1) + " MB" : "size unknown";
      const sz = (bytes && q.size_kind === "estimate") ? "≈ " + mb : mb;
      if (mode === "audio") {
        html += '<option value="' + String(q.abr || "best") + '">' + (q.abr || "?") +
          " kbps · " + (q.acodec || q.ext || "codec unknown") + " · " + sz + "</option>";
      } else {
        const fps = (q.fps || 0) > 30 ? String(q.fps) : "";
        html += '<option value="' + String(q.height) + '">' + (q.height || "?") + "p" + fps +
          " · " + (q.vcodec || "codec unknown") + " · " + sz + "</option>";
      }
    });
    if (state.sizeCache) { state.sizeCache[track.id] = qs; saveSizeCache(); }
    finish(html);
  }

  async function populateBulkDropdown(tracks) {
    const sel = $("quality-select");
    if (!sel) return;
    const box = sel.parentElement;
    if (box) box.style.display = "";
    sel.innerHTML = '<option value="">Select quality…</option>';
    sel.disabled = true;
    if (typeof probeAll === "function") { await probeAll(tracks); }
    const qualityMap = new Map();
    tracks.forEach(track => {
      if (state.sizeCache[track.id] && Array.isArray(state.sizeCache[track.id])) {
        state.sizeCache[track.id].forEach(q => {
          const key = state.mediaMode === "video" ? q.height : q.abr;
          if (!key) return;
          const codec = q.vcodec || q.acodec || q.ext || "?";
          if (!qualityMap.has(key)) {
            qualityMap.set(key, { key, codec, totalSize: 0, trackCount: 0, est: false });
          }
          const entry = qualityMap.get(key);
          entry.trackCount++;
          if (q.size_bytes) {
            entry.totalSize += q.size_bytes;
            if (q.size_kind === "estimate") entry.est = true;
          }
          // Prefer a non-"?" codec for display
          if (entry.codec === "?" && codec !== "?") entry.codec = codec;
        });
      }
    });
    if (qualityMap.size === 0) {
      sel.innerHTML = '<option value="">No sizes available</option>';
      sel.disabled = true;
      checkReady();
      updateTotal();
      return;
    }
    // Find quality with max trackCount, tie-break by higher quality (key)
    let bestKey = null, bestCount = -1, bestQuality = -1;
    qualityMap.forEach((v, k) => {
      const keyNum = Number(k);
      if (v.trackCount > bestCount || (v.trackCount === bestCount && keyNum > bestQuality)) {
        bestCount = v.trackCount;
        bestQuality = keyNum;
        bestKey = k;
      }
    });
    const best = qualityMap.get(bestKey);
    const sizeMB = (best.totalSize / (1024 * 1024)).toFixed(1);
    const sizeStr = best.totalSize ? (best.est ? "≈ " + sizeMB : sizeMB) + " MB" : "size unknown";
    const opt = document.createElement("option");
    if (state.mediaMode === "video") {
      opt.value = best.key;
      opt.textContent = `${best.key}p · ${best.codec} · ${sizeStr} total (${best.trackCount}/${tracks.length} tracks)`;
    } else {
      opt.value = best.key;
      opt.textContent = `${best.key}kbps · ${best.codec} · ${sizeStr} total (${best.trackCount}/${tracks.length} tracks)`;
    }
    opt.selected = true;
    sel.appendChild(opt);
    sel.disabled = false;
    sel.addEventListener("change", checkReady);
    sel.addEventListener("change", updateTotal);
    checkReady();
    updateTotal();
  }

  async function triggerSearch() {
    if (!state.isTauri) return alert("Search requires the Tauri app.");
    state.selectedTracks = [];
    checkReady();
    if (state.view === "bulk") { await resolveBulk(); return; }
    const input = $("url-input");
    if (!input) return;
    const query = input.value.trim();
    if (!query) return;
    addLog(`Searching: "${query}"...`, "info");
    await resolveSingle(query);
  }

  async function startJob() {
    if (!state.folder) return addLog("Choose an output folder first.", "error");
    if (state.selectedTracks.length === 0) {
      if (state.view === "bulk") { await resolveBulk(); }
      else {
        const input = $("url-input");
        const query = input ? input.value.trim() : "";
        if (!query) return addLog("Search for and pick a song first.", "error");
        await resolveSingle(query);
      }
    }
    if (state.selectedTracks.length === 0) return addLog("Search for and pick a song first.", "error");
    const selectedQuality = $("quality-select")?.value || "best";
    const btn = $("start-btn");
    if (btn) { btn.disabled = true; btn.textContent = "Processing…"; }
    const cBtn = $("cancel-btn");
    if (cBtn) { cBtn.hidden = false; cBtn.disabled = false; }
    setStatus("running", "Running");
    setRunning(true);
    setActivityOpen(true);
    const bar = $("progress-bar");
    const barFill = $("bar-fill");
    if (bar && barFill) { bar.classList.remove("is-empty"); barFill.style.width = "0%"; }

    // Initialize per-track progress for batch downloads
    state.currentTrackIndex = 0;
    if (state.selectedTracks.length > 1) initTrackProgress(state.selectedTracks);
    else resetTrackProgress();

    addLog(`Starting download for ${state.selectedTracks.length} track(s) [${state.mode} / ${state.mediaMode}]...`, "info");
    try {
      await invoke("download_track", {
        tracks: state.selectedTracks,
        outputDir: state.folder,
        mode: state.mode,
        mediaMode: state.mediaMode,
        quality: selectedQuality,
        bulk: state.view === "bulk"
      });
      setStatus("done", "Done");
      addLog("All done.", "success");
    } catch (e) {
      addLog("Download failed: " + e, "error");
      setStatus("error", "Error");
    } finally {
      setRunning(false);
      resetTrackProgress();
      if (btn) { btn.disabled = false; setMode(); }
      const cBtn2 = $("cancel-btn"); if (cBtn2) { cBtn2.hidden = true; cBtn2.disabled = false; }
    }
  }

  async function cancelJob() {
    const btn = $("cancel-btn");
    if (btn) btn.disabled = true;
    addLog("Cancel requested…", "warn");
    let stopped = false;
    for (const cmd of ["cancel_batch", "cancel_download", "stop_batch"]) {
      try { await invoke(cmd); stopped = true; break; } catch (e) { /* try next */ }
    }
    if (!stopped) addLog("No backend cancel command — the current file may finish.", "warn");
    setStatus("cancelled", "Cancelled");
    resetTrackProgress();
    if (btn) { btn.hidden = true; btn.disabled = false; }
    const start = $("start-btn"); if (start) start.disabled = false;
    setMode();
  }

  function closeSyncDeleteModal() {
    const modal = $("sync-delete-modal");
    if (modal) modal.style.display = "none";
    if (syncDeleteCountdown) { clearInterval(syncDeleteCountdown); syncDeleteCountdown = null; }
    pendingDeletionFiles = [];
    pendingDeletionStatePath = "";
  }

  async function openPreview(track) {
    if (!state.isTauri) return showToast("Preview requires the Tauri app.");
    if (state.preview.track && state.preview.track.id === track.id) return;
    closePreview();
    const overlay = $("preview-overlay");
    overlay.hidden = false;
    $("preview-cover").src = track.coverUrl || PLACEHOLDER;
    $("preview-title").textContent = track.title || "—";
    const metaParts = [track.artist, track.year].filter(Boolean);
    $("preview-artist").textContent = metaParts.join(" • ") || "—";
    const stage = $("preview-stage");
    const status = $("preview-status");
    stage.innerHTML = '<div class="stage-spinner"></div>';
    stage.classList.add("is-loading");
    status.className = "preview-status is-loading";
    status.textContent = "Finding preview stream…";
    state.preview = { track, data: null, mode: "audio", el: null };
    try {
      const r = await invoke("get_preview", {
        query: track.id, song: track.title || "", artist: track.artist || "",
        mediaMode: state.mediaMode, durationS: (track.durationMs || 0) / 1000
      });
      if (!state.preview.track || state.preview.track.id !== track.id) return;
      state.preview.data = r;
      stage.classList.remove("is-loading");
      status.className = "preview-status";
      status.textContent = "";
      setPreviewMode("audio");
      addLog(`Preview ready: ${track.title}`, "info");
    } catch (e) {
      stage.classList.remove("is-loading");
      status.className = "preview-status is-error";
      status.textContent = "Preview failed: " + e;
      addLog("Preview failed for " + (track.title || track.id) + ": " + e, "error");
    }
  }

  function setPreviewMode(mode) {
    const p = state.preview;
    if (!p.data) return;
    let url = mode === "video" ? p.data.video_url : p.data.audio_url;
    let actual = mode;
    if (!url) {
      if (mode === "video" && p.data.audio_url) { actual = "audio"; url = p.data.audio_url; }
      else if (mode === "audio" && p.data.video_url) { actual = "video"; url = p.data.video_url; }
      else if (p.track && p.track.previewUrl && mode === "audio") { actual = "audio"; url = p.track.previewUrl; }
    }
    p.mode = actual;
    document.querySelectorAll("#preview-switch [data-preview-mode]").forEach(b => b.classList.toggle("is-active", b.dataset.previewMode === actual));
    const stage = $("preview-stage");
    const status = $("preview-status");
    stage.innerHTML = "";
    if (!url) {
      status.className = "preview-status is-error";
      status.textContent = "No " + mode + " preview stream available.";
      return;
    }
    let el;
    if (actual === "video") {
      el = document.createElement("video");
      el.controls = true; el.src = url; el.preload = "auto";
    } else {
      el = document.createElement("audio");
      el.controls = true; el.src = url; el.preload = "auto";
    }
    stage.appendChild(el);
    p.el = el;
    el.addEventListener("play", () => {
      $("preview-overlay").classList.add("is-playing");
      $("preview-eq").classList.add("is-live");
    });
    el.addEventListener("pause", () => {
      $("preview-overlay").classList.remove("is-playing");
      $("preview-eq").classList.remove("is-live");
    });
    el.addEventListener("ended", () => {
      $("preview-overlay").classList.remove("is-playing");
      $("preview-eq").classList.remove("is-live");
    });
    el.play().catch(() => {});
    status.className = "preview-status";
    const dur = p.data.duration_s ? ` · ${fmtS(p.data.duration_s)}` : "";
    const srcText = p.data.target ? " · " + p.data.target : "";
    status.textContent = (actual === "video" ? "Video" : "Audio") + " preview" + dur + srcText;
  }

  function closePreview() {
    const p = state.preview;
    if (p.el) { try { p.el.pause(); } catch (e) {} }
    state.preview = { track: null, data: null, mode: "audio", el: null };
    const overlay = $("preview-overlay");
    if (overlay) { overlay.hidden = true; overlay.classList.remove("is-playing"); }
    $("preview-eq")?.classList.remove("is-live");
    const stage = $("preview-stage");
    if (stage) { stage.innerHTML = ""; stage.classList.remove("is-loading"); }
    const status = $("preview-status");
    if (status) { status.textContent = ""; status.className = "preview-status"; }
  }

  async function loadHistory() {
    const list = $("history-list");
    if (!list) return;
    if (!state.isTauri) { list.innerHTML = '<div class="results-empty">History requires the Tauri app.</div>'; return; }
    list.innerHTML = '<div class="results-empty">Loading…</div>';
    try {
      const entries = await invoke("get_history", { limit: 50 });
      renderHistory(entries || []);
    } catch (e) { list.innerHTML = `<div class="results-empty">Could not load history: ${e}</div>`; }
  }

  function renderHistory(entries) {
    const list = $("history-list");
    list.innerHTML = "";
    if (!entries.length) { list.innerHTML = '<div class="results-empty">No jobs yet — downloads and syncs appear here.</div>'; return; }
    entries.forEach(en => {
      const item = document.createElement("div");
      item.className = "history-item";
      const st = (en.status || "").toLowerCase();
      let cls = "";
      if (/done|success|finished|complete/.test(st)) cls = "done";
      else if (/error|fail/.test(st)) cls = "error";
      const meta = [en.trackCount + " track" + (en.trackCount === 1 ? "" : "s"), en.mode, en.mediaMode, en.quality, en.timestamp].filter(Boolean).join(" · ");
      const statusEl = document.createElement("span");
      statusEl.className = "history-status " + cls;
      const info = document.createElement("div");
      info.className = "history-info";
      const title = document.createElement("div");
      title.className = "history-title";
      title.textContent = en.title || en.folder || "Job";
      const metaEl = document.createElement("div");
      metaEl.className = "history-meta";
      metaEl.textContent = meta;
      info.appendChild(title);
      info.appendChild(metaEl);
      item.appendChild(statusEl);
      item.appendChild(info);
      list.appendChild(item);
    });
  }

  function wireUtilityControls() {
    const cancelBtn = $("cancel-btn");
    if (cancelBtn) cancelBtn.addEventListener("click", cancelJob);
    const activityToggle = $("activity-toggle");
    if (activityToggle) activityToggle.addEventListener("click", () => setActivityOpen($("activity-bar").classList.contains("is-collapsed")));
  }

  document.addEventListener("DOMContentLoaded", () => {
    $("browse-btn")?.addEventListener("click", browseFolder);
    $("start-btn")?.addEventListener("click", startJob);
    $("find-btn")?.addEventListener("click", triggerSearch);
    $("url-input")?.addEventListener("keypress", (e) => { if (e.key === "Enter") triggerSearch(); });
    $("bulk-find-btn")?.addEventListener("click", () => { if (state.view === "bulk") resolveBulk(); });
    $("history-refresh-btn")?.addEventListener("click", loadHistory);
    $("preview-btn")?.addEventListener("click", () => { if (state.selectedTracks.length === 1) openPreview(state.selectedTracks[0]); });
    $("preview-close")?.addEventListener("click", closePreview);
    $("preview-audio-btn")?.addEventListener("click", () => setPreviewMode("audio"));
    $("preview-video-btn")?.addEventListener("click", () => setPreviewMode("video"));
    $("mode-download")?.addEventListener("change", setMode);
    $("mode-sync")?.addEventListener("change", setMode);
    document.querySelectorAll("[data-media-mode]").forEach(btn => {
      btn.addEventListener("click", () => setMediaMode(btn.dataset.mediaMode));
    });
    document.querySelectorAll(".mode-btn[data-view]").forEach(btn => {
      btn.addEventListener("click", () => setView(btn.dataset.view));
    });
    const themeBtn = $("theme-toggle");
    if (themeBtn) themeBtn.addEventListener("click", () => applyTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light"));
    $("batch-resume-btn")?.addEventListener("click", async () => {
      const modal = $("batch-pause-modal");
      if (modal) modal.style.display = "none";
      try { await invoke("resume_batch"); addLog("Resuming batch…", "info"); }
      catch (e) { addLog("Could not resume batch: " + e, "error"); }
    });
    $("sync-delete-cancel-btn")?.addEventListener("click", () => {
      closeSyncDeleteModal();
      addLog("Sync: Kept old files.", "info");
    });
    $("sync-delete-confirm-btn")?.addEventListener("click", async () => {
      if (pendingDeletionFiles.length === 0) return;
      try {
        await invoke("delete_orphaned_files", { files: pendingDeletionFiles, statePath: pendingDeletionStatePath });
        addLog(`Sync: Deleted ${pendingDeletionFiles.length} old file(s).`, "success");
      } catch (e) { addLog("Sync deletion failed: " + e, "error"); }
      closeSyncDeleteModal();
    });
    wireUtilityControls();
    document.addEventListener("keydown", (e) => {
      const overlay = $("preview-overlay");
      if (!overlay || overlay.hidden) return;
      const p = state.preview;
      if (e.key === "Escape") { closePreview(); }
      else if (e.key === " " && p.el) { e.preventDefault(); if (p.el.paused) p.el.play().catch(() => {}); else p.el.pause(); }
      else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && p.el) {
        e.preventDefault();
        p.el.currentTime = Math.max(0, (p.el.currentTime || 0) + (e.key === "ArrowRight" ? 5 : -5));
      }
    });
    initTheme();
    loadSizeCache();
    setActivityOpen(true);
    setView("single");
    setMode();
    loadSettings();
  });
})();