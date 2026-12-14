// PaperNews frontend: HN-style multi-feed viewer backed by static JSON + Cloudflare KV (with localStorage fallback).

const LS_STATE = "papernews_local_state_v1";
const LS_KEY = "papernews_write_key";
const LS_THEME = "papernews_theme";

const $ = (sel, root = document) => root.querySelector(sel);

const ctx = {
  feeds: [],
  feedMap: new Map(),
  feed: null,
  month: null,
  indices: new Map(),       // feedId -> [months]
  monthCache: new Map(),    // "feedId/YYYY-MM" -> json
  tagsTsvCache: new Map(),  // feedId -> Map(doi -> [tags])
  userState: { likes: {}, tags: {}, added: {} },
  kvAvailable: false,
  authRequired: false,
  sortMode: "score",        // "score" | "saved" | "date"
  viewMode: "month",        // "month" | "saved" | "search"
};

function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove("show"), 2200);
}

function getWriteKey() {
  return localStorage.getItem(LS_KEY) || "";
}

function loadLocalState() {
  try {
    const parsed = JSON.parse(localStorage.getItem(LS_STATE) || "null");
    if (parsed && typeof parsed === "object") {
      return { likes: parsed.likes || {}, tags: parsed.tags || {}, added: parsed.added || {} };
    }
  } catch {}
  return { likes: {}, tags: {}, added: {} };
}

function saveLocalState() {
  localStorage.setItem(LS_STATE, JSON.stringify(ctx.userState));
}

async function persistAction(payload) {
  // Always update local cache immediately for snappy offline/local experience
  saveLocalState();
  if (!ctx.kvAvailable) return true;

  const headers = { "content-type": "application/json" };
  const key = getWriteKey();
  if (key) headers["authorization"] = `Bearer ${key}`;

  try {
    const r = await fetch("/api/state", { method: "POST", headers, body: JSON.stringify(payload) });
    if (r.status === 401) {
      toast("Key required");
      $("#key-panel").hidden = false;
      return false;
    }
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      toast(err.error || `Save failed (${r.status})`);
      return false;
    }
    const updated = await r.json();
    ctx.userState = {
      likes: updated.likes || {},
      tags: updated.tags || {},
      added: updated.added || {},
    };
    saveLocalState();
    return true;
  } catch {
    toast("Saved locally (offline)");
    return false;
  }
}

async function fetchJson(url) {
  const r = await fetch(url, { cache: "no-cache" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function getFeedIndex(feedId) {
  if (ctx.indices.has(feedId)) return ctx.indices.get(feedId);
  let months = [];
  try {
    if (feedId === window.early?.initialFeed && window.early?.index) {
      const idx = await window.early.index;
      months = idx?.months || [];
    } else {
      const idx = await fetchJson(`data/${feedId}/index.json`);
      months = idx?.months || [];
    }
  } catch {
    months = [];
  }
  ctx.indices.set(feedId, months);
  return months;
}

async function getFeedTagsTsv(feedId) {
  if (ctx.tagsTsvCache.has(feedId)) return ctx.tagsTsvCache.get(feedId);
  const map = new Map();
  try {
    const r = await fetch(`data/${feedId}/tags.tsv`, { cache: "no-cache" });
    if (r.ok) {
      const text = await r.text();
      for (const line of text.split(/\r?\n/)) {
        if (!line || line.startsWith("#")) continue;
        const [doi, rawTags] = line.split("\t");
        if (doi && rawTags) {
          map.set(doi.trim().toLowerCase(), rawTags.split(";").map((t) => t.trim()).filter(Boolean));
        }
      }
    }
  } catch {}
  ctx.tagsTsvCache.set(feedId, map);
  return map;
}

async function getMonthData(feedId, month) {
  const key = `${feedId}/${month}`;
  if (ctx.monthCache.has(key)) return ctx.monthCache.get(key);
  let data = null;
  if (window.early?.files?.[key]) {
    data = await window.early.files[key];
  }
  if (!data) {
    try {
      data = await fetchJson(`data/${feedId}/${month}.json`);
    } catch {
      data = null;
    }
  }
  if (data) ctx.monthCache.set(key, data);
  return data;
}

function normalizeMonthPapers(feedId, month, data) {
  if (!data) return [];
  const items = [];
  const seen = new Set();

  for (const p of data.papers || []) {
    seen.add(p.id);
    items.push({ ...p, _feed: feedId, _month: month, _added: false, _own: false });
  }

  // Upstream added_papers (e.g., StatGenPapers community additions)
  const addedScores = data.added || {};
  for (const [sid, ap] of Object.entries(data.added_papers || {})) {
    if (seen.has(sid)) continue;
    seen.add(sid);
    items.push({
      id: sid,
      doi: ap.doi || "",
      url: ap.url || "",
      title: ap.title || "",
      authors: ap.authors || [],
      journal: ap.journal || "Added",
      venue_name: ap.journal || "Added",
      date: ap.date || month,
      abstract: ap.abstract || "",
      short_name: ap.short_name || sid,
      p_pick: typeof addedScores[sid] === "number" ? addedScores[sid] : null,
      _feed: feedId,
      _month: month,
      _added: true,
      _own: false,
    });
  }

  // Personal user-added papers from KV / localStorage
  const userAdded = ctx.userState.added?.[feedId]?.[month] || {};
  for (const [sid, ap] of Object.entries(userAdded)) {
    if (seen.has(sid)) continue;
    seen.add(sid);
    items.push({
      id: sid,
      doi: ap.doi || "",
      url: ap.url || "",
      title: ap.title || "",
      authors: ap.authors || [],
      journal: ap.journal || "Added",
      venue_name: ap.journal || "Added",
      date: ap.date || month,
      abstract: ap.abstract || "",
      short_name: ap.short_name || sid,
      p_pick: null,
      _feed: feedId,
      _month: month,
      _added: true,
      _own: true,
    });
  }

  return items;
}

function isLiked(feedId, paperId) {
  return Boolean(ctx.userState.likes?.[feedId]?.[paperId]);
}

function totalSavedCount(feedId) {
  return Object.keys(ctx.userState.likes?.[feedId] || {}).length;
}

function applyAccent(feedObj) {
  const id = feedObj?.id || ctx.feed || "funcgen";
  document.documentElement.dataset.feed = id;
  // Clear any inline override so light/dark CSS variables per data-feed take full effect
  document.documentElement.style.removeProperty("--accent");
}

function renderFeedTabs() {
  const nav = $("#feed-tabs");
  if (!nav.children.length) {
    for (const f of ctx.feeds) {
      const a = document.createElement("a");
      a.href = `?feed=${encodeURIComponent(f.id)}`;
      a.dataset.feed = f.id;
      a.className = "feed-tab";
      a.textContent = f.name;
      a.title = f.full_name || f.name;
      a.addEventListener("click", (e) => {
        e.preventDefault();
        selectFeed(f.id);
      });
      nav.append(a);
    }
  }
  for (const a of nav.children) {
    a.classList.toggle("active", a.dataset.feed === ctx.feed);
  }
}

function updateUrl() {
  const q = new URLSearchParams();
  if (ctx.feed) q.set("feed", ctx.feed);
  if (ctx.month && ctx.viewMode === "month") q.set("month", ctx.month);
  history.replaceState(null, "", `?${q.toString()}`);
}

function formatAuthorsShort(authors) {
  if (!authors || !authors.length) return "";
  const first = authors[0];
  return authors.length > 1 ? `${first} et al.` : first;
}

function sortPapers(papers) {
  return [...papers].sort((a, b) => {
    if (ctx.sortMode === "saved") {
      const la = isLiked(a._feed, a.id) ? 1 : 0;
      const lb = isLiked(b._feed, b.id) ? 1 : 0;
      if (la !== lb) return lb - la;
    }
    if (ctx.sortMode === "date") {
      return (b.date || "").localeCompare(a.date || "");
    }
    const pa = typeof a.p_pick === "number" ? a.p_pick : -1;
    const pb = typeof b.p_pick === "number" ? b.p_pick : -1;
    if (pa !== pb) return pb - pa;
    return (b.date || "").localeCompare(a.date || "");
  });
}

let currentRendered = [];

async function renderList(papers, { showFeedBadge = false } = {}) {
  const listEl = $("#list");
  const emptyEl = $("#empty-msg");
  const tpl = $("#row-tpl");

  const ordered = sortPapers(papers);
  currentRendered = ordered;

  // Fetch any needed tags.tsv BEFORE touching the DOM to avoid empty-list flash
  const tagsMapCache = new Map();
  if (ordered.length) {
    const uniqueFeeds = [...new Set(ordered.map((p) => p._feed))];
    await Promise.all(uniqueFeeds.map(async (f) => tagsMapCache.set(f, await getFeedTagsTsv(f))));
  }

  if (!ordered.length) {
    listEl.replaceChildren();
    emptyEl.hidden = false;
    emptyEl.textContent = ctx.viewMode === "saved" ? "No saved papers yet." : "No papers found.";
    return;
  }
  emptyEl.hidden = true;

  const frag = document.createDocumentFragment();
  for (const p of ordered) {
    const node = tpl.content.firstElementChild.cloneNode(true);
    const upBtn = $(".up", node);
    const liked = isLiked(p._feed, p.id);
    upBtn.setAttribute("aria-pressed", String(liked));
    upBtn.addEventListener("click", async () => {
      const next = !isLiked(p._feed, p.id);
      ctx.userState.likes[p._feed] ||= {};
      if (next) ctx.userState.likes[p._feed][p.id] = new Date().toISOString().slice(0, 10);
      else delete ctx.userState.likes[p._feed][p.id];
      upBtn.setAttribute("aria-pressed", String(next));
      updateSavedBadge();
      await persistAction({ action: "toggle_like", feed: p._feed, id: p.id, liked: next });
      if (ctx.viewMode === "saved" && !next) renderSavedView();
    });

    const titleA = $(".title", node);
    titleA.textContent = p.title;
    titleA.href = p.url || (p.doi ? `https://doi.org/${p.doi}` : "#");

    const src = $(".source", node);
    src.textContent = p.journal ? `(${p.journal})` : "";

    const badges = $(".badges", node);
    if (showFeedBadge) {
      const fObj = ctx.feedMap.get(p._feed);
      const pill = document.createElement("span");
      pill.className = "tag feed-pill";
      pill.textContent = fObj?.name || p._feed;
      badges.append(pill);
    }
    for (const term of p.match_terms || []) {
      const sp = document.createElement("span");
      sp.className = "tag match";
      sp.textContent = term;
      sp.title = "Watch-term match";
      badges.append(sp);
    }
    const curatedTags = tagsMapCache.get(p._feed)?.get((p.doi || "").toLowerCase()) || [];
    const personalTags = ctx.userState.tags?.[p._feed]?.[p.id] || [];
    for (const t of new Set([...curatedTags, ...personalTags])) {
      const sp = document.createElement("span");
      sp.className = "tag";
      sp.textContent = t;
      badges.append(sp);
    }

    $(".tag-btn", node).addEventListener("click", async () => {
      const existing = (ctx.userState.tags?.[p._feed]?.[p.id] || []).join(", ");
      const input = prompt("Personal tags (comma-separated):", existing);
      if (input === null) return;
      const tags = input.split(",").map((s) => s.trim()).filter(Boolean);
      ctx.userState.tags[p._feed] ||= {};
      if (tags.length) ctx.userState.tags[p._feed][p.id] = tags;
      else delete ctx.userState.tags[p._feed][p.id];
      await persistAction({ action: "set_tags", feed: p._feed, id: p.id, tags });
      refreshCurrentView();
    });

    const metaParts = [];
    const authStr = formatAuthorsShort(p.authors);
    if (authStr) metaParts.push(authStr);
    if (p.date) metaParts.push(p.date.replaceAll("-", "/"));
    if (p.biorxiv_category) metaParts.push(p.biorxiv_category);
    $(".meta", node).textContent = metaParts.join(" · ");

    const detailsEl = $(".details", node);
    const toggleA = $(".toggle", node);
    toggleA.addEventListener("click", (e) => {
      e.preventDefault();
      const open = detailsEl.hidden;
      detailsEl.hidden = !open;
      toggleA.setAttribute("aria-expanded", String(open));
      if (open && !detailsEl.dataset.filled) {
        detailsEl.dataset.filled = "1";
        if (p.authors?.length) {
          const ad = document.createElement("div");
          ad.className = "authors";
          ad.textContent = p.authors.join(", ");
          detailsEl.append(ad);
        }
        const ab = document.createElement("p");
        ab.className = "abstract";
        ab.textContent = p.abstract || "No abstract available.";
        detailsEl.append(ab);
        if (p.doi) {
          const dl = document.createElement("div");
          dl.className = "doi-line";
          dl.innerHTML = `DOI: <a href="https://doi.org/${encodeURIComponent(p.doi)}" target="_blank" rel="noopener noreferrer">${p.doi}</a>`;
          detailsEl.append(dl);
        }
      }
    });

    if (p._own) {
      const rem = $(".remove-own", node);
      rem.hidden = false;
      rem.addEventListener("click", async (e) => {
        e.preventDefault();
        if (!confirm(`Remove "${p.title}"?`)) return;
        delete ctx.userState.added?.[p._feed]?.[p._month]?.[p.id];
        await persistAction({ action: "remove_paper", feed: p._feed, month: p._month, sid: p.id });
        refreshCurrentView();
      });
    }

    if (p._added) $(".added-icon", node).hidden = false;
    $(".pct", node).textContent = typeof p.p_pick === "number" ? `${Math.round(p.p_pick * 100)}%` : "—";

    frag.append(node);
  }
  listEl.replaceChildren(frag);
}

function updateSavedBadge() {
  const n = totalSavedCount(ctx.feed);
  $("#saved-count").textContent = n ? `(${n})` : "";
}

async function renderMonthView() {
  ctx.viewMode = "month";
  $("#nav-saved").classList.remove("active");
  const data = await getMonthData(ctx.feed, ctx.month);
  const fObj = ctx.feedMap.get(ctx.feed);
  const papers = normalizeMonthPapers(ctx.feed, ctx.month, data);

  const labelMonth = (ctx.month || "").replace("-", "/");
  const liveTag = data?.in_progress ? " (in progress)" : "";
  $("#list-heading").textContent = `${labelMonth}${liveTag} · ${papers.length} papers`;

  const modeMsg = fObj?.mode === "sync_statgen"
    ? "Calibrated probability of interest from the monthly statistical genetics model."
    : data?.scoring_mode === "trained"
      ? "Personalized score trained on your saved (▲) papers."
      : "Semantic relevance + watch-term score. Save 15+ papers (▲) to personalize.";
  $("#score-note").textContent = modeMsg;

  await renderList(papers);
  updateUrl();
}

async function renderSavedView() {
  ctx.viewMode = "saved";
  $("#nav-saved").classList.add("active");
  const months = await getFeedIndex(ctx.feed);
  const likedIds = new Set(Object.keys(ctx.userState.likes?.[ctx.feed] || {}));
  const saved = [];
  const seen = new Set();

  for (const m of [...months].reverse()) {
    const data = await getMonthData(ctx.feed, m);
    for (const p of normalizeMonthPapers(ctx.feed, m, data)) {
      if (likedIds.has(p.id) && !seen.has(p.id)) {
        seen.add(p.id);
        saved.push(p);
      }
    }
  }
  const fObj = ctx.feedMap.get(ctx.feed);
  $("#list-heading").textContent = `${fObj?.name || ctx.feed} · Saved (${saved.length})`;
  await renderList(saved);
}

async function runSearch() {
  const q = $("#search-input").value.trim().toLowerCase();
  if (!q) {
    $("#search-status").textContent = "";
    await renderMonthView();
    return;
  }
  ctx.viewMode = "search";
  const allFeeds = $("#search-all-feeds").checked;
  const targetFeeds = allFeeds ? ctx.feeds.map((f) => f.id) : [ctx.feed];
  const terms = q.split(/\s+/).filter(Boolean);

  $("#search-status").textContent = "Searching…";
  const matches = [];
  const seen = new Set();

  for (const fid of targetFeeds) {
    const months = await getFeedIndex(fid);
    const tagsTsv = await getFeedTagsTsv(fid);
    for (const m of [...months].reverse()) {
      const data = await getMonthData(fid, m);
      for (const p of normalizeMonthPapers(fid, m, data)) {
        const key = `${fid}:${p.id}`;
        if (seen.has(key)) continue;
        const extraTags = [
          ...(p.match_terms || []),
          ...(tagsTsv.get((p.doi || "").toLowerCase()) || []),
          ...(ctx.userState.tags?.[fid]?.[p.id] || []),
        ].join(" ");
        const hay = `${p.title} ${p.abstract} ${(p.authors || []).join(" ")} ${p.journal} ${p.doi} ${extraTags}`.toLowerCase();
        if (terms.every((t) => hay.includes(t))) {
          seen.add(key);
          matches.push(p);
        }
      }
    }
  }

  $("#search-status").textContent = `${matches.length} result${matches.length === 1 ? "" : "s"}`;
  $("#list-heading").textContent = `Search: "${q}" (${matches.length})`;
  await renderList(matches, { showFeedBadge: allFeeds });
}

function refreshCurrentView() {
  if (ctx.viewMode === "saved") return renderSavedView();
  if (ctx.viewMode === "search") return runSearch();
  return renderMonthView();
}

let feedSwitchSeq = 0;

async function selectFeed(feedId, desiredMonth = null) {
  const seq = ++feedSwitchSeq;
  const fObj = ctx.feedMap.get(feedId);

  // Immediately update active tab styling so click feels instant
  ctx.feed = feedId;
  applyAccent(fObj);
  renderFeedTabs();
  document.title = `${fObj?.name || feedId} · PaperNews`;
  updateSavedBadge();

  // Fetch index & month data BEFORE swapping select options or list DOM
  const months = await getFeedIndex(feedId);
  if (seq !== feedSwitchSeq) return;

  const targetMonth = (desiredMonth && months.includes(desiredMonth))
    ? desiredMonth
    : (months[months.length - 1] || new Date().toISOString().slice(0, 7));

  await getMonthData(feedId, targetMonth);
  if (seq !== feedSwitchSeq) return;

  const sel = $("#month-select");
  const opts = document.createDocumentFragment();
  for (const m of [...months].reverse()) {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = m.replace("-", "/");
    opts.append(opt);
  }
  sel.replaceChildren(opts);
  ctx.month = targetMonth;
  sel.value = ctx.month;

  await renderMonthView();
}

function prefetchOtherFeeds() {
  for (const f of ctx.feeds) {
    if (f.id === ctx.feed) continue;
    getFeedIndex(f.id).then((months) => {
      const latest = months[months.length - 1];
      if (latest) getMonthData(f.id, latest);
      getFeedTagsTsv(f.id);
    }, () => {});
  }
}

function buildTsv(papers) {
  const cleanCell = (s) => String(s || "").replace(/[\t\r\n]+/g, " ").trim();
  const rows = [["Journal", "Short Name", "Title", "Score", "URL"].join("\t")];
  for (const p of papers) {
    const pct = typeof p.p_pick === "number" ? `${Math.round(p.p_pick * 100)}%` : "";
    rows.push([cleanCell(p.journal), cleanCell(p.short_name), cleanCell(p.title), pct, cleanCell(p.url)].join("\t"));
  }
  return rows.join("\n") + "\n";
}

function extractDoi(raw) {
  const s = (raw || "").trim();
  const nat = s.match(/nature\.com\/articles\/([^\s?#/]+)/i);
  if (nat) return `10.1038/${nat[1]}`;
  const m = s.match(/10\.\d{4,9}\/[^\s?#]+/);
  return m ? m[0].replace(/[.,;)\]]+$/, "").replace(/v\d+$/, "") : "";
}

async function autofillDoi() {
  const raw = $("#add-url").value.trim();
  const doi = extractDoi(raw);
  const note = $("#add-note");
  if (!doi) {
    note.textContent = "No DOI detected — fill in fields manually.";
    return;
  }
  note.textContent = `Looking up ${doi}…`;
  try {
    const r = await fetch(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const w = await r.json();
    if (w.title) $("#add-title").value = w.title;
    const srcName = w.primary_location?.source?.display_name || (doi.startsWith("10.1101/") ? "Preprint" : "");
    if (srcName) $("#add-journal").value = srcName;
    if (w.authorships?.length) {
      $("#add-authors").value = w.authorships.map((a) => a.author?.display_name).filter(Boolean).join(", ");
    }
    if (w.publication_date) $("#add-date").value = w.publication_date.slice(0, 10);
    if (w.abstract_inverted_index) {
      const pos = [];
      for (const [tok, idxs] of Object.entries(w.abstract_inverted_index)) {
        for (const i of idxs) pos[i] = tok;
      }
      $("#add-abstract").value = pos.filter(Boolean).join(" ");
    }
    note.textContent = "Filled.";
  } catch {
    note.textContent = "Lookup failed — fill manually.";
  }
}

function wireEvents() {
  $("#month-select").addEventListener("change", (e) => {
    ctx.month = e.target.value;
    renderMonthView();
  });

  $("#nav-search").addEventListener("click", (e) => {
    e.preventDefault();
    const p = $("#search-panel");
    p.hidden = !p.hidden;
    if (!p.hidden) $("#search-input").focus();
  });
  $("#search-close").addEventListener("click", () => {
    $("#search-panel").hidden = true;
    $("#search-input").value = "";
    renderMonthView();
  });
  let searchTimer;
  $("#search-input").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 180);
  });
  $("#search-all-feeds").addEventListener("change", runSearch);

  $("#nav-saved").addEventListener("click", (e) => {
    e.preventDefault();
    if (ctx.viewMode === "saved") renderMonthView();
    else renderSavedView();
  });

  $("#nav-sort").addEventListener("click", (e) => {
    e.preventDefault();
    const order = ["score", "saved", "date"];
    ctx.sortMode = order[(order.indexOf(ctx.sortMode) + 1) % order.length];
    e.target.textContent = `sort: ${ctx.sortMode}`;
    refreshCurrentView();
  });

  $("#nav-add").addEventListener("click", (e) => {
    e.preventDefault();
    const p = $("#add-panel");
    p.hidden = !p.hidden;
    if (!p.hidden) $("#add-url").focus();
  });
  $("#add-cancel").addEventListener("click", () => { $("#add-panel").hidden = true; });
  $("#add-autofill").addEventListener("click", autofillDoi);

  $("#add-panel").addEventListener("submit", async (e) => {
    e.preventDefault();
    const rawUrl = $("#add-url").value.trim();
    const doi = extractDoi(rawUrl);
    const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : (doi ? `https://doi.org/${doi}` : rawUrl);
    const title = $("#add-title").value.trim();
    const journal = $("#add-journal").value.trim();
    const authors = $("#add-authors").value.split(/[;,]/).map((s) => s.trim()).filter(Boolean);
    const dateStr = $("#add-date").value.trim() || new Date().toISOString().slice(0, 10);
    const abstract = $("#add-abstract").value.trim();
    const alsoLike = $("#add-like").checked;
    const month = ctx.month || dateStr.slice(0, 7);
    const sid = doi ? doi.replace("/", "_") : `u_${Date.now().toString(36)}`;

    const paper = { doi, url, title, journal, authors, date: dateStr, abstract, short_name: `${journal}_${dateStr.slice(0, 4)}` };
    ctx.userState.added[ctx.feed] ||= {};
    ctx.userState.added[ctx.feed][month] ||= {};
    ctx.userState.added[ctx.feed][month][sid] = paper;
    if (alsoLike) {
      ctx.userState.likes[ctx.feed] ||= {};
      ctx.userState.likes[ctx.feed][sid] = new Date().toISOString().slice(0, 10);
    }

    const ok = await persistAction({ action: "add_paper", feed: ctx.feed, month, sid, paper, also_like: alsoLike });
    if (ok) {
      e.target.reset();
      $("#add-like").checked = true;
      $("#add-panel").hidden = true;
      updateSavedBadge();
      toast("Paper added");
      await refreshCurrentView();
    }
  });

  const syncThemeLabel = () => {
    const theme = document.documentElement.dataset.theme || "dark";
    $("#nav-theme").textContent = theme === "dark" ? "light" : "dark";
  };
  syncThemeLabel();
  $("#nav-theme").addEventListener("click", (e) => {
    e.preventDefault();
    const next = (document.documentElement.dataset.theme || "dark") === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    localStorage.setItem(LS_THEME, next);
    syncThemeLabel();
  });

  $("#nav-key").addEventListener("click", (e) => {
    e.preventDefault();
    const p = $("#key-panel");
    p.hidden = !p.hidden;
    $("#key-input").value = getWriteKey();
    if (!p.hidden) $("#key-input").focus();
  });
  $("#key-cancel").addEventListener("click", () => { $("#key-panel").hidden = true; });
  $("#key-clear").addEventListener("click", () => {
    localStorage.removeItem(LS_KEY);
    $("#key-input").value = "";
    toast("Key cleared");
  });
  $("#key-panel").addEventListener("submit", (e) => {
    e.preventDefault();
    localStorage.setItem(LS_KEY, $("#key-input").value.trim());
    $("#key-panel").hidden = true;
    toast("Key saved");
  });

  $("#score-help").addEventListener("click", (e) => {
    e.preventDefault();
    const pop = $("#score-note");
    pop.hidden = !pop.hidden;
    e.target.setAttribute("aria-expanded", String(!pop.hidden));
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".menu")) $("#score-note").hidden = true;
  });

  $("#copy-tsv").addEventListener("click", async (e) => {
    e.preventDefault();
    await navigator.clipboard.writeText(buildTsv(currentRendered));
    toast(`Copied ${currentRendered.length} rows (TSV)`);
  });
  $("#download-tsv").addEventListener("click", (e) => {
    e.preventDefault();
    const blob = new Blob([buildTsv(currentRendered)], { type: "text/tab-separated-values" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `papernews-${ctx.feed}-${ctx.month || "list"}.tsv`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  // Keyboard shortcuts: 1/2/3 switch feeds, / opens search, Esc closes panels
  document.addEventListener("keydown", (e) => {
    if (e.target.matches("input, textarea, select")) {
      if (e.key === "Escape") {
        e.target.blur();
      }
      return;
    }
    if (e.key === "/") {
      e.preventDefault();
      $("#search-panel").hidden = false;
      $("#search-input").focus();
    } else if (e.key === "Escape") {
      $("#search-panel").hidden = true;
      $("#add-panel").hidden = true;
      $("#key-panel").hidden = true;
      $("#score-note").hidden = true;
    } else if (/^[1-9]$/.test(e.key)) {
      const idx = Number(e.key) - 1;
      if (ctx.feeds[idx]) selectFeed(ctx.feeds[idx].id);
    }
  });
}

async function init() {
  wireEvents();

  // 1. Load remote KV state if available, otherwise localStorage
  const remoteState = await (window.early?.state || Promise.resolve(null));
  if (remoteState && remoteState.kv) {
    ctx.kvAvailable = true;
    ctx.authRequired = Boolean(remoteState.auth_required);
    ctx.userState = {
      likes: remoteState.likes || {},
      tags: remoteState.tags || {},
      added: remoteState.added || {},
    };
    saveLocalState();
  } else {
    ctx.userState = loadLocalState();
  }

  // 2. Load feeds manifest
  const manifest = await (window.early?.feeds || fetchJson("data/feeds.json"));
  ctx.feeds = manifest.feeds || [];
  for (const f of ctx.feeds) ctx.feedMap.set(f.id, f);

  const q = new URLSearchParams(location.search);
  const initialFeed = ctx.feedMap.has(q.get("feed")) ? q.get("feed") : (ctx.feeds[0]?.id || "funcgen");
  const initialMonth = q.get("month");
  await selectFeed(initialFeed, initialMonth);
  prefetchOtherFeeds();
}

init().catch((err) => {
  console.error(err);
  $("#list-heading").textContent = "Failed to load feeds";
  $("#empty-msg").hidden = false;
  $("#empty-msg").textContent = String(err);
});
