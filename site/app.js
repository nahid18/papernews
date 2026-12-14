// PaperNews frontend: minimal HN-style multi-feed paper reader.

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
  sortMode: "score",        // "score" | "date"
  viewMode: "month",        // "month" | "search"
};

function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove("show"), 2000);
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
    items.push({ ...p, _feed: feedId, _month: month, _added: false });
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
    });
  }

  return items;
}

function applyAccent(feedObj) {
  const id = feedObj?.id || ctx.feed || "funcgen";
  document.documentElement.dataset.feed = id;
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

  const tagsMapCache = new Map();
  if (ordered.length) {
    const uniqueFeeds = [...new Set(ordered.map((p) => p._feed))];
    await Promise.all(uniqueFeeds.map(async (f) => tagsMapCache.set(f, await getFeedTagsTsv(f))));
  }

  if (!ordered.length) {
    listEl.replaceChildren();
    emptyEl.hidden = false;
    emptyEl.textContent = "No papers found.";
    return;
  }
  emptyEl.hidden = true;

  const frag = document.createDocumentFragment();
  for (const p of ordered) {
    const node = tpl.content.firstElementChild.cloneNode(true);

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
      badges.append(sp);
    }
    const curatedTags = tagsMapCache.get(p._feed)?.get((p.doi || "").toLowerCase()) || [];
    for (const t of new Set(curatedTags)) {
      const sp = document.createElement("span");
      sp.className = "tag";
      sp.textContent = t;
      badges.append(sp);
    }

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

    if (p._added) $(".added-icon", node).hidden = false;
    $(".pct", node).textContent = typeof p.p_pick === "number" ? `${Math.round(p.p_pick * 100)}%` : "—";

    frag.append(node);
  }
  listEl.replaceChildren(frag);
}

async function renderMonthView() {
  ctx.viewMode = "month";
  const data = await getMonthData(ctx.feed, ctx.month);
  const fObj = ctx.feedMap.get(ctx.feed);
  const papers = normalizeMonthPapers(ctx.feed, ctx.month, data);

  const labelMonth = (ctx.month || "").replace("-", "/");
  $("#list-heading").textContent = `${labelMonth} · ${papers.length} papers`;

  $("#score-note").textContent = fObj?.mode === "sync_statgen"
    ? "Calibrated probability of interest from the monthly statistical genetics model."
    : "Semantic relevance + watch-term score from potion-base-32M embeddings.";

  await renderList(papers);
  updateUrl();
}

async function runSearch() {
  const q = $("#search-input").value.trim().toLowerCase();
  if (!q) {
    await renderMonthView();
    return;
  }
  ctx.viewMode = "search";
  const allFeeds = $("#search-all-feeds").getAttribute("aria-pressed") === "true";
  const targetFeeds = allFeeds ? ctx.feeds.map((f) => f.id) : [ctx.feed];
  const terms = q.split(/\s+/).filter(Boolean);

  $("#list-heading").textContent = "Searching…";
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
        ].join(" ");
        const hay = `${p.title} ${p.abstract} ${(p.authors || []).join(" ")} ${p.journal} ${p.doi} ${extraTags}`.toLowerCase();
        if (terms.every((t) => hay.includes(t))) {
          seen.add(key);
          matches.push(p);
        }
      }
    }
  }

  $("#list-heading").textContent = `Search: "${q}" · ${matches.length} paper${matches.length === 1 ? "" : "s"}`;
  await renderList(matches, { showFeedBadge: allFeeds });
}

function refreshCurrentView() {
  if (ctx.viewMode === "search") return runSearch();
  return renderMonthView();
}

let feedSwitchSeq = 0;

async function selectFeed(feedId, desiredMonth = null) {
  const seq = ++feedSwitchSeq;
  const fObj = ctx.feedMap.get(feedId);

  ctx.feed = feedId;
  applyAccent(fObj);
  renderFeedTabs();
  document.title = `${fObj?.name || feedId} · PaperNews`;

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
  $("#search-all-feeds").addEventListener("click", (e) => {
    const btn = e.currentTarget;
    const next = btn.getAttribute("aria-pressed") !== "true";
    btn.setAttribute("aria-pressed", String(next));
    if ($("#search-input").value.trim()) runSearch();
  });

  $("#nav-sort").addEventListener("click", (e) => {
    e.preventDefault();
    ctx.sortMode = ctx.sortMode === "score" ? "date" : "score";
    e.target.textContent = `sort: ${ctx.sortMode}`;
    refreshCurrentView();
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
    toast(`Copied ${currentRendered.length} rows`);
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

  document.addEventListener("keydown", (e) => {
    if (e.target.matches("input, textarea, select")) {
      if (e.key === "Escape") e.target.blur();
      return;
    }
    if (e.key === "/") {
      e.preventDefault();
      $("#search-panel").hidden = false;
      $("#search-input").focus();
    } else if (e.key === "Escape") {
      $("#search-panel").hidden = true;
      $("#score-note").hidden = true;
    } else if (/^[1-9]$/.test(e.key)) {
      const idx = Number(e.key) - 1;
      if (ctx.feeds[idx]) selectFeed(ctx.feeds[idx].id);
    }
  });
}

async function init() {
  wireEvents();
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
