// Cloudflare Pages Function: GET /api/state and POST /api/state
// Backed by KV binding `PAPERNEWS_KV`. Optional env secret `WRITE_KEY` protects writes.

const KV_KEY = "papernews_state_v1";

function emptyState() {
  return { likes: {}, tags: {}, added: {} };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function isAuthorized(request, env) {
  const expected = (env.WRITE_KEY || "").trim();
  if (!expected) return true; // No key set (e.g., protected by Cloudflare Access or open personal preview)
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return token === expected;
}

export async function onRequestGet({ env }) {
  if (!env.PAPERNEWS_KV) {
    return json({ error: "KV binding PAPERNEWS_KV not configured", kv: false, ...emptyState() }, 200);
  }
  const raw = await env.PAPERNEWS_KV.get(KV_KEY);
  const state = raw ? JSON.parse(raw) : emptyState();
  return json({ kv: true, auth_required: Boolean((env.WRITE_KEY || "").trim()), ...state });
}

export async function onRequestPost({ request, env }) {
  if (!env.PAPERNEWS_KV) {
    return json({ error: "KV binding PAPERNEWS_KV not configured" }, 503);
  }
  if (!isAuthorized(request, env)) {
    return json({ error: "Unauthorized: set your write key in the top bar" }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  const raw = await env.PAPERNEWS_KV.get(KV_KEY);
  const state = raw ? JSON.parse(raw) : emptyState();
  state.likes ||= {};
  state.tags ||= {};
  state.added ||= {};

  const { action, feed } = body || {};
  if (!feed || typeof feed !== "string") {
    return json({ error: "Missing feed" }, 400);
  }

  if (action === "toggle_like") {
    const id = String(body.id || "").trim();
    if (!id) return json({ error: "Missing paper id" }, 400);
    state.likes[feed] ||= {};
    if (body.liked) {
      state.likes[feed][id] = new Date().toISOString().slice(0, 10);
    } else {
      delete state.likes[feed][id];
    }
  } else if (action === "set_tags") {
    const id = String(body.id || "").trim();
    const tags = Array.isArray(body.tags) ? body.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 8) : [];
    if (!id) return json({ error: "Missing paper id" }, 400);
    state.tags[feed] ||= {};
    if (tags.length) state.tags[feed][id] = tags;
    else delete state.tags[feed][id];
  } else if (action === "add_paper") {
    const month = String(body.month || "").trim();
    const paper = body.paper || {};
    if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(month) || !paper.title || !paper.url) {
      return json({ error: "Invalid paper or month" }, 400);
    }
    const sid = String(body.sid || crypto.randomUUID().replace(/-/g, "").slice(0, 16));
    state.added[feed] ||= {};
    state.added[feed][month] ||= {};
    state.added[feed][month][sid] = {
      doi: String(paper.doi || "").slice(0, 200),
      url: String(paper.url).slice(0, 500),
      title: String(paper.title).slice(0, 400),
      journal: String(paper.journal || "Preprint").slice(0, 80),
      authors: Array.isArray(paper.authors) ? paper.authors.slice(0, 50) : [],
      date: String(paper.date || new Date().toISOString().slice(0, 10)).slice(0, 10),
      abstract: String(paper.abstract || "").slice(0, 10000),
      short_name: String(paper.short_name || "").slice(0, 120),
    };
    if (body.also_like) {
      state.likes[feed] ||= {};
      state.likes[feed][sid] = new Date().toISOString().slice(0, 10);
    }
  } else if (action === "remove_paper") {
    const month = String(body.month || "").trim();
    const sid = String(body.sid || "").trim();
    if (state.added[feed]?.[month]?.[sid]) {
      delete state.added[feed][month][sid];
    }
  } else {
    return json({ error: `Unknown action: ${action}` }, 400);
  }

  await env.PAPERNEWS_KV.put(KV_KEY, JSON.stringify(state));
  return json({ ok: true, ...state });
}
