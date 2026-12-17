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
    trackProgress: {}, // trackId -> { percent, status, title, countedComplete }
    trackOrder: [], // ordered list of track IDs for display
    trackLookup: null, // Map: id / "t:title" / "ta:title artist" -> trackId
    trackEls: null, // Map: trackId -> { item, fill, percent, status } cached DOM refs
    completedTracks: 0, // incrementally-maintained completed count
    // get_preview results keyed by "trackId|mediaMode"
    previewCache: {},
    // Tracks whose probe is terminal (no formats / restricted / not applicable).
    // Cleared only on media-mode change or an explicit refresh.
    probeBlocked: {}, // trackId -> reason
    // Quality keys a bulk job actually needs; empty = no filtering.
    bulkNeededQualities: [],
  };

  let syncDeleteCountdown = null;
  let pendingDeletionFiles = [];
  let pendingDeletionStatePath = "";

  const $ = (id) => document.getElementById(id);
  const invoke = (cmd, args) => window.__TAURI__?.core?.invoke(cmd, args || {});

  // Action tokens: every user-initiated async action (search / resolve /
  // download) takes a monotonically increasing token. A stale action that is
  // still in flight sees its token go stale and bails out instead of letting an
  // old result win over a newer one.
  let actionSeq = 0;
  // jobId of the download currently being rendered. Progress events carrying a
  // different jobId are ignored so a cancelled/old batch cannot repaint the
  // new view after a cancel + re-search.
  let activeJobId = null;

  async function beginAction() {
    const token = ++actionSeq;
    // Fire-and-forget: a stuck/slow backend cancel must never freeze the next
    // search or resolve. The Rust side sets a flag and kills the sidecar.
    void invoke("cancel_job").catch(() => {});
    // Ignore any late events from the previous job.
    activeJobId = null;
    // Invalidate in-flight probes.
    state.probeGen++;
    // Close any preview.
    closePreview();
    return token;
  }

  function isCurrentAction(token) {
    return token === actionSeq;
  }

  // Events carry a jobId; once a job is active, ignore events from any other
  // job so a cancelled/old batch cannot repaint the new view.
  function isCurrentJob(payload) {
    if (!payload) return true;
    const jid = payload.jobId;
    if (jid == null || activeJobId == null) return true;
    return jid === activeJobId;
  }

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

  // File logging only (the on-screen log panel was replaced by the per-track
  // progress block). Messages are queued and flushed every 250 ms so a chatty
  // job does not cost one IPC call per line.
  const logQueue = [];
  let logTimer = null;

  function addLog(message, type = "info") {
    logQueue.push({ message, type });
    if (logTimer) return;
    logTimer = setTimeout(() => {
      logTimer = null;
      const batch = logQueue.splice(0);
      if (!batch.length || !state.isTauri) return;
      invoke("log_batch", { entries: batch }).catch(() => {});
    }, 250);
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
    // Render the accumulated per-track state once when the panel is opened
    // (updates were deferred to state while it was collapsed).
    if (open && state.trackEls) {
      for (const id of state.trackOrder) {
        const track = state.trackProgress[id];
        const els = state.trackEls.get(id);
        if (!track || !els) continue;
        if (els.fill) els.fill.style.width = track.percent + "%";
        if (els.percent) els.percent.textContent = track.percent.toFixed(2) + "%";
        if (els.status) els.status.textContent = track.status;
      }
    }
  }

  function updateProgressUI(percent, status) {
    const barFill = $("bar-fill");
    const miniFill = $("activity-mini-fill");
    const phase = $("phase-chip");
    const counts = $("progress-counts");
    const title = $("progress-title");
    const summary = $("activity-summary");
    if (barFill) barFill.style.width = percent + "%";
    if (miniFill) miniFill.style.width = percent + "%";
    if (phase) phase.textContent = status;
    if (counts) counts.textContent = (percent || 0).toFixed(2) + "%";
    if (title) title.textContent = status;
    if (summary) summary.textContent = status;
  }

  // Per-track progress UI functions
  function initTrackProgress(tracks) {
    state.trackProgress = {};
    state.trackOrder = (tracks || []).map(t => t.id);
    state.completedTracks = 0;
    buildTrackLookup(tracks);
    const block = $("track-progress-block");
    const list = $("track-progress-list");
    const countEl = $("track-progress-count");
    if (!block || !list) return;
    if (!tracks || tracks.length <= 1) { block.hidden = true; state.trackEls = null; return; }
    block.hidden = false;
    list.innerHTML = "";
    // Cache each row's DOM nodes once so per-event updates never re-query the
    // list (an O(n) querySelector per progress event was the expand-freeze cause).
    state.trackEls = new Map();
    tracks.forEach(track => {
      const item = document.createElement("div");
      item.className = "track-progress-item";
      item.dataset.trackId = track.id;
      item.innerHTML = `
        <div class="track-progress-item-header">
          <span class="track-progress-item-title">${escapeHtml(track.title || track.id)}</span>
          <span class="track-progress-item-percent">0.00%</span>
        </div>
        <div class="track-progress-item-bar"><div class="track-progress-item-fill"></div></div>
        <div class="track-progress-item-status">Queued…</div>
      `;
      list.appendChild(item);
      state.trackEls.set(track.id, {
        item,
        fill: item.querySelector(".track-progress-item-fill"),
        percent: item.querySelector(".track-progress-item-percent"),
        status: item.querySelector(".track-progress-item-status"),
      });
    });
    if (countEl) countEl.textContent = `0 / ${tracks.length}`;
  }

  function updateTrackProgress(trackId, percent, status) {
    const track = state.trackProgress[trackId] || { percent: 0, status: "Queued…" };
    const prevPercent = track.percent;
    const prevStatus = track.status;
    track.percent = typeof percent === "number" ? percent : track.percent;
    if (status) track.status = status;
    state.trackProgress[trackId] = track;

    // Incremental completed count (O(1) per update instead of filtering the
    // whole list on every event).
    if (track.percent >= 100 && !track.countedComplete) {
      track.countedComplete = true;
      state.completedTracks = (state.completedTracks || 0) + 1;
      const countEl = $("track-progress-count");
      if (countEl) countEl.textContent = `${state.completedTracks} / ${state.trackOrder.length}`;
    }

    // While the panel is collapsed, store state only and render once on open —
    // avoids layout/paint work for a hidden list during a large batch.
    const block = $("track-progress-block");
    if (block && block.hidden) return;

    const els = state.trackEls ? state.trackEls.get(trackId) : null;
    if (!els) return;
    if (track.percent !== prevPercent) {
      if (els.fill) els.fill.style.width = track.percent + "%";
      if (els.percent) els.percent.textContent = track.percent.toFixed(2) + "%";
    }
    if (status && track.status !== prevStatus) {
      if (els.status) els.status.textContent = track.status;
    }
  }

  function resetTrackProgress() {
    const block = $("track-progress-block");
    if (block) block.hidden = true;
    state.trackProgress = {};
    state.trackOrder = [];
    state.trackLookup = null;
    state.trackEls = null;
    state.completedTracks = 0;
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  // Map backend status strings to a per-track percent. The downloader emits
  // postprocessor stages like "Running MoveFiles..." / "Running ExtractAudio..."
  // which must count as finished, plus "Skipped", "Finished", "All done", etc.
  // Returns null when the status carries no forced value (use the raw percent).
  function forcedStatusPercent(status) {
    const s = String(status || "").toLowerCase();
    if (/start|wait|queued/.test(s)) return 0;
    if (/retry/.test(s)) return 50;
    if (
      /finish|done|complete|skip|already/.test(s) ||
      /movefiles|move file|moving|move_files/.test(s) ||
      /convert|converting|extractaudio|extract audio/.test(s) ||
      /tag|tagging|metatag|metadata/.test(s) ||
      /all done/.test(s)
    ) {
      return 100;
    }
    return null;
  }

  // Terminal per-track states. Once a track reaches one of these, late
  // postprocessor / bytes events must not overwrite its label or percent.
  const TERMINAL_TRACK_STATUS = new Set(["finished", "skipped", "failed", "cancelled"]);

  function isTerminalTrackStatus(status) {
    return TERMINAL_TRACK_STATUS.has(String(status || "").toLowerCase());
  }

  // Turn a raw backend status into a concise UI label. Terminal statuses win so
  // the bar never reads "Running MoveFiles..." while sitting at 100%.
  function normalizeTrackStatus(raw, forcedPercent) {
    const s = String(raw || "").toLowerCase();
    if (/skip|already|exists|up.to.date/.test(s)) return "Skipped";
    if (/cancel/.test(s)) return "Cancelled";
    if (/error|failed|unable|exception/.test(s)) return "Failed";
    if (/retry/.test(s)) return "Retrying…";
    if (/wait|queued|pending/.test(s)) return "Queued…";
    if (forcedPercent === 100) return "Finished";
    if (forcedPercent === 0 && /start/.test(s)) return "Starting…";
    return raw || "Working…";
  }

  function normTrackKey(s) {
    return String(s || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  }

  function buildTrackLookup(tracks) {
    const map = new Map();
    (tracks || []).forEach(t => {
      if (!t || !t.id) return;
      map.set(t.id, t.id);
      if (t.title) map.set("t:" + normTrackKey(t.title), t.id);
      map.set("ta:" + normTrackKey(`${t.title || ""} ${t.artist || ""}`), t.id);
    });
    state.trackLookup = map;
  }

  // Resolve which tracked track a progress payload belongs to, tolerating a
  // missing/renamed trackId, duplicate or truncated titles, and bare indices.
  function resolveProgressTrackId(payload) {
    if (!payload) return null;
    if (payload.trackId && state.trackProgress[payload.trackId]) return payload.trackId;
    if (payload.trackId && state.trackLookup && state.trackLookup.has(payload.trackId)) {
      return state.trackLookup.get(payload.trackId);
    }
    if (payload.title && state.trackLookup) {
      const key = normTrackKey(payload.title);
      const byTitle = state.trackLookup.get("t:" + key);
      if (byTitle) return byTitle;
      const byTitleArtist = state.trackLookup.get("ta:" + key);
      if (byTitleArtist) return byTitleArtist;
    }
    if (Number.isInteger(payload.index)) return state.trackOrder[payload.index] || null;
    return null;
  }

  // Apply one progress event to its own track. Events are queued (not collapsed
  // into a single slot) because the Rust batch loop emits skipped/finished
  // tracks in a tight burst with no await between them; a single slot would
  // drop all but the last and leave the rest stuck at "Queued".
  function applyTrackProgress(payload) {
    const p = payload || {};
    const id = resolveProgressTrackId(p);
    if (!id) return;
    const prev = state.trackProgress[id];
    // Do not let a late stage/bytes event undo a terminal outcome.
    if (prev && isTerminalTrackStatus(prev.status)) return;
    const forced = forcedStatusPercent(p.status);
    const trackPercent = forced !== null
      ? forced
      // Unknown status: never regress below what the track already showed —
      // postprocessor stages carry the track's low base percent.
      : Math.max(prev ? prev.percent : 0, p.percent || 0);
    updateTrackProgress(id, trackPercent, normalizeTrackStatus(p.status, forced));
  }

  let pendingProgress = [];
  let progressFrame = null;

  function scheduleProgressUpdate(payload) {
    pendingProgress.push(payload || {});
    if (progressFrame) return;
    progressFrame = requestAnimationFrame(() => {
      progressFrame = null;
      const batch = pendingProgress.splice(0);
      if (!batch.length) return;
      // The global bar follows only the newest event; every queued event is
      // still applied to its own track.
      const last = batch[batch.length - 1];
      updateProgressUI(last.percent || 0, last.status || "Working…");
      for (const p of batch) applyTrackProgress(p);
    });
  }

  // Drain any queued progress events synchronously (used before reconciling
  // final job results so nothing is left unrendered).
  function flushProgressQueue() {
    if (progressFrame) {
      cancelAnimationFrame(progressFrame);
      progressFrame = null;
    }
    const batch = pendingProgress.splice(0);
    if (batch.length) {
      // Mirror the rAF scheduler: the global bar follows the newest event so a
      // flush never leaves it stuck at an earlier stage percentage.
      const last = batch[batch.length - 1];
      updateProgressUI(last.percent || 0, last.status || "Working…");
    }
    for (const p of batch) applyTrackProgress(p);
  }

  let pendingBytes = null;
  let bytesFrame = null;

  function scheduleBytesUpdate(payload) {
    pendingBytes = payload;
    if (bytesFrame) return;
    bytesFrame = requestAnimationFrame(() => {
      bytesFrame = null;
      const p = pendingBytes || {};
      const mb = (n) => ((Number(n) || 0) / 1048576).toFixed(1);
      const el = $("progress-title");
      if (el) el.textContent = `${p.title || "Downloading"} — ${mb(p.downloaded)} / ${mb(p.total)} MB (${(p.percent || 0).toFixed(2)}%)`;
      const id = resolveProgressTrackId(p);
      if (!id) return;
      const prev = state.trackProgress[id];
      // Never overwrite a terminal label (Finished/Skipped/Failed) with a late
      // "Downloading…" bytes event.
      if (!prev || !isTerminalTrackStatus(prev.status)) {
        updateTrackProgress(id, p.percent || 0, "Downloading…");
      }
    });
  }

  if (window.__TAURI__ && window.__TAURI__.event) {
    window.__TAURI__.event.listen("download-progress", (event) => {
      const payload = event.payload || {};
      if (!isCurrentJob(payload)) return;
      const { percent, status, trackId } = payload;
      const bar = $("progress-bar");
      if (bar) bar.classList.remove("is-empty");
      if (status) {
        const s = status.toLowerCase();
        if (s.includes("wait") || s.includes("start")) addLog(status, "info");
        else if (s.includes("retry")) addLog(status, "warn");
        else if (s.includes("skip") || s.includes("tag")) addLog(status, "info");
        else if (s.includes("finish") || s.includes("done")) addLog(status, "success");
      }
      // Per-track progress keyed by the trackId the backend sends; DOM writes
      // are coalesced through the rAF scheduler.
      scheduleProgressUpdate({ percent: percent || 0, status: status || "Working…", trackId });
    });

    window.__TAURI__.event.listen("download-bytes", (event) => {
      const payload = event.payload || {};
      if (!isCurrentJob(payload)) return;
      scheduleBytesUpdate(payload);
    });

    window.__TAURI__.event.listen("download-error", (event) => {
      const payload = event.payload || {};
      if (!isCurrentJob(payload)) return;
      addLog(payload.error || "Unknown error", "error");
    });
    window.__TAURI__.event.listen("download-log", (event) => addLog(event.payload?.message || "", "warn"));

    // Reconcile per-track outcomes from the job-finished payload. Tracks with a
    // reported result use it (Skipped/Failed/Finished/Cancelled); tracks with no
    // result are not lied about — they are marked Stopped (or Cancelled).
    window.__TAURI__.event.listen("job-finished", (event) => {
      const payload = event.payload || {};
      if (!isCurrentJob(payload)) return;
      // Render anything still queued before reconciling the final results.
      flushProgressQueue();
      // Always end on a terminal 100% state. The final progress event can be
      // cancelled by flushProgressQueue() before its rAF runs, which left the
      // global bar stuck at the last stage percentage (e.g. 98.68% MoveFiles).
      updateProgressUI(100, payload.cancelled ? "Cancelled" : "Finished");
      const results = Array.isArray(payload.results) ? payload.results : [];
      const byId = new Map();
      for (const r of results) {
        const id = r && (r.trackId || r.track_id);
        if (id) byId.set(id, r);
      }
      state.trackOrder.forEach(id => {
        const r = byId.get(id);
        if (r) {
          const status = r.status || "Finished";
          const pct = Number.isFinite(Number(r.percent))
            ? Number(r.percent)
            : (/skip|finish|done|complete/i.test(status) ? 100 : 0);
          updateTrackProgress(id, pct, status);
          return;
        }
        // No terminal result was reported. Do not mark it Finished; preserve a
        // terminal state if one somehow exists, else mark Stopped/Cancelled.
        const curState = state.trackProgress[id];
        const cur = curState ? curState.percent : 0;
        const curStatus = curState ? curState.status : "Waiting…";
        if (cur < 100 && !isTerminalTrackStatus(curStatus)) {
          updateTrackProgress(id, cur, payload.cancelled ? "Cancelled" : "Stopped");
        }
      });
    });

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
    const next = mode === "video" ? "video" : "audio";
    const changed = state.mediaMode !== next;
    state.mediaMode = next;
    if (changed) {
      // Probe verdicts and the learned quality set are mode-specific; drop them
      // so the new mode re-probes instead of reusing stale/filtered results.
      state.probeBlocked = {};
      state.bulkNeededQualities = [];
    }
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
    const tracks = state.selectedTracks || [];
    // A quality is only required for a single standalone track. Album /
    // playlist sets and multi-track selections may start without one.
    const isAlbumOrPlaylist = tracks.some(t => Boolean(t.folderName));
    const needsQuality = tracks.length === 1 && !isAlbumOrPlaylist;
    const hasQuality = !needsQuality || Boolean(sel && sel.value);
    startBtn.disabled = !(state.folder && tracks.length > 0 && hasQuality);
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
        else { delete state.sizeCache[t.id]; return; }
      } catch (e) { delete state.sizeCache[t.id]; return; }
    }
    const cached = state.sizeCache[t.id];
    if (Array.isArray(cached) && cached.length > 0) return;
    try {
      const r = await invoke("probe_size", { url: probeUrl, quality: "best", fast: true });
      // Only honour probeGen cancellation when explicitly passed (single-track probes)
      if (gen !== undefined && gen !== state.probeGen) return;
      state.sizeCache[t.id] = (r && r.qualities) || [];
      addLog("Priced: " + (t.title || t.id) + " (" + ((r && r.qualities) || []).length + " formats)", "info");
    } catch (e) {
      if (gen === undefined || gen === state.probeGen) { delete state.sizeCache[t.id]; addLog("Size probe failed: " + (t.title || t.id), "warn"); }
    }
  }

  // Learn the quality keys (heights for video, bitrates for audio) that a bulk
  // job actually sees so later probe passes can mark tracks lacking any of them
  // as terminal instead of re-probing. Inclusive union — a track is only
  // blocked when it shares no quality with anything seen in this media mode.
  function learnNeededQualities(ids) {
    if (state.mediaMode !== "audio" && state.mediaMode !== "video") return;
    const freq = new Map();
    let ok = 0;
    for (const id of ids || []) {
      const qs = state.sizeCache[id];
      if (!Array.isArray(qs) || !qs.length) continue;
      ok++;
      const seen = new Set();
      for (const q of qs) {
        const key = state.mediaMode === "video"
          ? (q.type === "video" && q.height ? Number(q.height) : null)
          : (q.type === "audio" && q.abr ? Number(q.abr) : null);
        if (key && !seen.has(key)) {
          seen.add(key);
          freq.set(key, (freq.get(key) || 0) + 1);
        }
      }
    }
    if (ok < 2) return;
    // Keep only qualities present in at least half of successful probes, so a
    // quality only a couple of tracks have stops being "needed" by everyone.
    const threshold = Math.max(2, Math.ceil(ok * 0.5));
    state.bulkNeededQualities = Array.from(freq)
      .filter(([, count]) => count >= threshold)
      .map(([key]) => key);
  }

  async function probeAll(tracks) {
    const gen = state.probeGen;
    const all = (tracks || []).filter(t => t && t.id);
    const list = all.filter(t => {
      if (state.probeBlocked[t.id]) return false;
      const cached = state.sizeCache[t.id];
      return !(Array.isArray(cached) && cached.length > 0);
    });
    const total = all.length; // show progress against ALL tracks, not just uncached
    let done = total - list.length; // already-cached tracks count as done
    if (total > 0) setTotalText("Pricing " + done + " / " + total + "…");
    if (!list.length) { updateTotal(); return; }

    // Phase 1: resolve non-YouTube targets with bounded concurrency,
    // updating the pricing counter as each track resolves.
    const urlOf = new Map(); // trackId -> YouTube probe URL
    let qi = 0;
    const resolveWorker = async () => {
      while (true) {
        const i = qi++;
        if (i >= list.length) return;
        const t = list[i];
        try {
          if (YT_RE.test(t.id)) {
            urlOf.set(t.id, t.id);
          } else {
            const tr = await invoke("resolve_target", {
              query: t.id, song: t.title || "", artist: t.artist || "",
              mediaMode: state.mediaMode, durationS: (t.durationMs || 0) / 1000
            });
            if (tr && tr.target && YT_RE.test(tr.target)) urlOf.set(t.id, tr.target);
          }
        } catch (e) { /* unresolved: size stays unknown, retryable later */ }
        done++;
        if (total > 0) setTotalText("Pricing " + done + " / " + total + "…");
      }
    };
    const nResolve = Math.min(PROBE_CONCURRENCY, list.length);
    await Promise.all(Array.from({ length: nResolve }, () => resolveWorker()));

    // Phase 2: probe in two passes. A small head sample runs with full fallback
    // so we learn the qualities this bulk job actually needs; the rest then run
    // fast-only filtered by those qualities, so tracks that cannot supply them
    // are marked terminal without paying for a full extraction.
    const processResults = (batchIds, res) => {
      const map = (res && res.results) || {};
      batchIds.forEach(id => {
        const entry = map[urlOf.get(id)] || {};
        const qs = Array.isArray(entry.qualities) ? entry.qualities : [];
        if (entry.terminal) {
          // Dead end for this batch (no formats / restricted / none of the
          // needed qualities): stop retrying until media mode changes.
          state.probeBlocked[id] = entry.reason || "terminal";
          delete state.sizeCache[id];
          return;
        }
        if (qs.length) {
          state.sizeCache[id] = qs;
          delete state.probeBlocked[id];
        } else {
          delete state.sizeCache[id];
        }
      });
    };
    const ids = Array.from(urlOf.keys());
    if (ids.length) {
      const sampleSize = Math.min(8, ids.length);
      const sampleIds = ids.slice(0, sampleSize);
      const restIds = ids.slice(sampleSize);
      try {
        const sampleRes = await invoke("probe_sizes", {
          urls: sampleIds.map(id => urlOf.get(id)), quality: "best", fast: true,
          neededQualities: [], allowFullFallback: true
        });
        if (gen !== state.probeGen) return;
        processResults(sampleIds, sampleRes);
        learnNeededQualities(sampleIds);
        if (restIds.length) {
          const neededQualities = Array.isArray(state.bulkNeededQualities) ? state.bulkNeededQualities : [];
          const restRes = await invoke("probe_sizes", {
            urls: restIds.map(id => urlOf.get(id)), quality: "best", fast: true,
            neededQualities, allowFullFallback: false
          });
          if (gen !== state.probeGen) return;
          processResults(restIds, restRes);
        }
      } catch (e) {
        if (gen !== state.probeGen) return;
        addLog("Batch size probe failed — retrying a few tracks individually: " + e, "warn");
        // Small budget only: a failing batch must not cascade into probing every
        // track one-by-one, and terminal tracks are never retried here.
        const todo = all.filter(t => {
          if (!urlOf.has(t.id)) return false;
          if (state.probeBlocked[t.id]) return false;
          const cached = state.sizeCache[t.id];
          return !(Array.isArray(cached) && cached.length > 0);
        }).slice(0, 3);
        let fi = 0;
        const probeWorker = async () => {
          while (true) {
            const i = fi++;
            if (i >= todo.length) return;
            await probeOne(todo[i], gen);
          }
        };
        await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, todo.length) }, () => probeWorker()));
      }
    }
    if (gen !== state.probeGen) return;
    updateTotal();
    saveSizeCache();
  }

  async function resolveSingle(query) {
    const container = $("search-results");
    if (!container) return [];
    const token = await beginAction();
    container.hidden = false;
    container.innerHTML = '<div class="results-empty">Searching…</div>';
    try {
      const isLink = /^(https?:\/\/|spotify:)/i.test(query);
      const payload = isLink ? query : `daver:${state.mediaMode}:${query}`;
      const results = await invoke("resolve_input", { input: payload, mediaMode: state.mediaMode });
      if (!isCurrentAction(token)) return [];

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
    const token = await beginAction();
    container.hidden = false;
    container.innerHTML = '<div class="results-empty">Resolving ' + links.length + ' link(s)…</div>';
    addLog("Resolving " + links.length + " link(s)...", "info");
    try {
      const all = await invoke("resolve_bulk_input", { inputs: links, mediaMode: state.mediaMode });
      if (!isCurrentAction(token)) return [];
      // Flatten any nested playlist items before dedupe. The backend usually
      // returns a flat list, but stay defensive about the shape.
      const flat = [];
      for (const item of all || []) {
        if (item && Array.isArray(item.tracks)) flat.push(...item.tracks);
        else if (item) flat.push(item);
      }
      const seen = new Set();
      const deduped = flat.filter(t => t && t.id && !seen.has(t.id) && seen.add(t.id));
      if (!deduped.length) {
        container.innerHTML = '<div class="results-empty">No results found for any link.</div>';
        return [];
      }
      addLog("Resolved " + deduped.length + " track(s) from " + links.length + " link(s).", "success");
      state.selectedTracks = deduped;
      renderResults(deduped, container, { bulk: true, preview: true });
      // Populate the bulk dropdown (which probes) before enabling Start so the
      // quality/size state is settled when checkReady() runs.
      await populateBulkDropdown(deduped);
      updateStats();
      checkReady();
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
    // Preview buttons are opt-out, not opt-in: bulk and playlist results get
    // them too unless a caller explicitly passes preview:false.
    const showPreview = opts.preview !== false;
    results.forEach((track, idx) => {
      const card = document.createElement("div");
      card.className = "result-card";
      card.dataset.index = String(idx);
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
      if (showPreview) {
        const btn = document.createElement("button");
        btn.className = "result-preview-btn";
        btn.type = "button";
        btn.dataset.index = String(idx);
        btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m10 8 6 4-6 4z"/></svg>';
        card.appendChild(btn);
      }
      grid.appendChild(card);
    });
    // Event delegation: two listeners for the whole list instead of one per
    // card and per preview button — matters for large result lists.
    grid.addEventListener("click", (e) => {
      const btn = e.target.closest(".result-preview-btn");
      if (btn) {
        e.stopPropagation();
        const t = results[Number(btn.dataset.index)];
        if (t) openPreview(t);
        return;
      }
      const card = e.target.closest(".result-card");
      if (!card || !grid.contains(card)) return;
      const t = results[Number(card.dataset.index)];
      if (!t) return;
      if (opts.bulk || isPlaylistSet) selectTracks(results, card, container);
      else selectTracks([t], card, container);
    });
    container.appendChild(grid);
    container.hidden = false;
  }

  function rowsForMode(qualities, mode) {
    return (qualities || []).filter(q =>
      mode === "video"
        ? q.type === "video" || Number(q.height) > 0
        : q.type === "audio"
    );
  }

  function qualityKey(mode, q) {
    // Group by quality only; renderQualityOptions keeps the largest size when
    // the same quality appears with different codecs/containers.
    return mode === "video" ? `h:${q.height || 0}` : `a:${q.abr || 0}`;
  }

  function renderQualityOptions(sel, rows, mode) {
    const best = new Map();
    for (const q of rows) {
      const key = qualityKey(mode, q);
      const prev = best.get(key);
      if (!prev || (Number(q.size_bytes) || 0) > (Number(prev.size_bytes) || 0)) {
        best.set(key, q);
      }
    }
    const list = [...best.values()].sort((a, b) =>
      mode === "video"
        ? (Number(b.height) || 0) - (Number(a.height) || 0)
        : (Number(b.abr) || 0) - (Number(a.abr) || 0)
    );
    sel.innerHTML = list.map(q => {
      const label = mode === "video"
        ? `${q.height || "?"}p${q.fps ? ` ${q.fps}fps` : ""}`
        : `${q.abr || "?"} kbps`;
      return `<option value="${mode === "video" ? q.height : q.abr}">${label} · ${sizeStr(q.size_bytes, q.size_kind === "estimate")}</option>`;
    }).join("");
    if (list.length) {
      sel.value = String(mode === "video" ? list[0].height : list[0].abr);
    }
    return list.length;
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
    const wire = () => {
      sel.addEventListener("change", checkReady);
      sel.addEventListener("change", updateTotal);
      updateTotal();
      checkReady();
    };

    // Cache-first: reuse the rows probeAll()/probe_sizes already produced so a
    // successful batch probe is never shadowed by a second, independent probe
    // that can time out and render the "size unknown" fallback.
    const cached = state.sizeCache[track.id];
    if (Array.isArray(cached) && cached.length) {
      const rows = rowsForMode(cached, mode);
      if (rows.length) {
        renderQualityOptions(sel, rows, mode);
        sel.disabled = false;
        wire();
        return;
      }
    }

    sel.innerHTML = '<option value="">Checking sizes…</option>';
    sel.disabled = true;
    const fallback = () => {
      if (gen !== state.probeGen) return;
      sel.innerHTML = '<option value="best">Best available ' + label + ' · size unknown</option>';
      sel.disabled = false;
      wire();
    };

    let probeUrl = track.id;
    if (!YT_RE.test(track.id)) {
      try {
        const tr = await invoke("resolve_target", {
          query: track.id, song: track.title || "", artist: track.artist || "",
          mediaMode: state.mediaMode, durationS: (track.durationMs || 0) / 1000
        });
        if (tr && tr.target && YT_RE.test(tr.target)) probeUrl = tr.target;
        else { fallback(); return; }
      } catch (e) { fallback(); return; }
    }
    // Must outlast the backend probe bound (25s) so we never race its timeout.
    const timer = new Promise(res => setTimeout(() => res({ __timeout: true }), 30000));
    let r;
    try {
      r = await Promise.race([
        invoke("probe_size", { url: probeUrl, quality: "best", fast: true }),
        timer
      ]);
    } catch (e) { fallback(); return; }
    if (gen !== state.probeGen) return;
    if (r && r.__timeout) { fallback(); return; }
    let qs = (r && r.qualities) || [];
    // Fast probe returned nothing -> retry the full probe once.
    if (!qs.length) {
      try {
        const r2 = await invoke("probe_size", { url: probeUrl, quality: "best", fast: false });
        if (gen !== state.probeGen) return;
        qs = (r2 && r2.qualities) || [];
      } catch (e) { /* keep whatever we have */ }
    }
    state.sizeCache[track.id] = qs;
    saveSizeCache();
    const rows = rowsForMode(qs, mode);
    if (!rows.length) { fallback(); return; }
    if (gen !== state.probeGen) return;
    renderQualityOptions(sel, rows, mode);
    sel.disabled = false;
    wire();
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
      const cached = state.sizeCache[track.id];
      if (cached && Array.isArray(cached) && cached.length) {
        cached.forEach(q => {
          const key = state.mediaMode === "video" ? q.height : q.abr;
          if (!key) return;
          const codec = q.vcodec || q.acodec || q.ext || "?";
          if (!qualityMap.has(key)) {
            qualityMap.set(key, { key, codec, trackIds: new Set(), totalSize: 0, est: false });
          }
          const entry = qualityMap.get(key);
          // Count a track only when the probe actually produced a size,
          // and only once per track even if several rows share the quality.
          if (q.size_bytes) {
            entry.trackIds.add(track.id);
            entry.totalSize += Number(q.size_bytes);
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
    // Find quality with the most successfully-probed tracks, tie-break by higher quality (key)
    let bestKey = null, bestCount = -1, bestQuality = -1;
    qualityMap.forEach((v, k) => {
      const keyNum = Number(k);
      if (v.trackIds.size > bestCount || (v.trackIds.size === bestCount && keyNum > bestQuality)) {
        bestCount = v.trackIds.size;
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
      opt.textContent = `${best.key}p · ${best.codec} · ${sizeStr} total (${best.trackIds.size}/${tracks.length} tracks)`;
    } else {
      opt.value = best.key;
      opt.textContent = `${best.key}kbps · ${best.codec} · ${sizeStr} total (${best.trackIds.size}/${tracks.length} tracks)`;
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
    // A download is starting: cancel/invalidate anything still in flight so a
    // stale result cannot win over this job.
    const token = await beginAction();
    if (!isCurrentAction(token)) return;
    // Tag this job so late events from any previous job are ignored.
    const jobId = "job-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    activeJobId = jobId;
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
        bulk: state.view === "bulk",
        jobId
      });
      if (!isCurrentAction(token)) return;
      setStatus("done", "Done");
      addLog("All done.", "success");
    } catch (e) {
      if (!isCurrentAction(token)) return;
      addLog("Download failed: " + e, "error");
      setStatus("error", "Error");
    } finally {
      activeJobId = null;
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
    // Invalidate frontend async work and ignore any late events from this job.
    activeJobId = null;
    actionSeq++;
    state.probeGen++;
    // Fire-and-forget backend cancel: set the flag and kill the sidecar. Never
    // await it, so a stuck kill cannot freeze the UI.
    void invoke("cancel_job").catch(() => {});
    // Mark visible tracks as Cancelled rather than leaving them mid-flight.
    for (const id of state.trackOrder) {
      const cur = state.trackProgress[id] ? state.trackProgress[id].percent : 0;
      if (cur < 100) updateTrackProgress(id, cur, "Cancelled");
    }
    setStatus("cancelled", "Cancelled");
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
    state.preview = { track, data: null, mode: state.mediaMode, el: null };
    try {
      // Cache per track + media mode: reopening the same preview reuses the
      // already-downloaded temp file instead of fetching it again.
      const cacheKey = track.id + "|" + state.mediaMode;
      let r = state.previewCache[cacheKey];
      if (!r) {
        r = await invoke("get_preview", {
          query: track.id, song: track.title || "", artist: track.artist || "",
          mediaMode: state.mediaMode, durationS: (track.durationMs || 0) / 1000
        });
        state.previewCache[cacheKey] = r;
      }
      if (!state.preview.track || state.preview.track.id !== track.id) return;
      state.preview.data = r;
      stage.classList.remove("is-loading");
      status.className = "preview-status";
      status.textContent = "";
      setPreviewMode(state.mediaMode);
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
    // Never cross-fallback: a video preview must not play the audio stream.
    const url = mode === "video" ? p.data.videoUrl : p.data.audioUrl;
    p.mode = mode;
    const stage = $("preview-stage");
    const status = $("preview-status");
    stage.innerHTML = "";
    if (!url) {
      status.className = "preview-status is-error";
      status.textContent = (mode === "video" ? "Video" : "Audio") + " preview unavailable.";
      return;
    }
    let el;
    if (mode === "video") {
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
    const dur = p.data.durationS ? ` · ${fmtS(p.data.durationS)}` : "";
    const srcText = p.data.target ? " · " + p.data.target : "";
    status.textContent = (mode === "video" ? "Video" : "Audio") + " preview" + dur + srcText;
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
    // The download-progress panel starts collapsed; it re-opens automatically
    // when a job actually starts (see startJob).
    setActivityOpen(false);
    setView("single");
    setMode();
    loadSettings();
  });
})();