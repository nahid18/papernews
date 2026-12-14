// Cloudflare Pages Function: GET /api/export
// Used by the scheduled GitHub Action to pull your saved likes & added papers for model retraining.

const KV_KEY = "papernews_state_v1";

export async function onRequestGet({ request, env }) {
  const expected = (env.WRITE_KEY || "").trim();
  if (expected) {
    const auth = request.headers.get("authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (token !== expected) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
  }

  if (!env.PAPERNEWS_KV) {
    return new Response(JSON.stringify({ likes: {}, tags: {}, added: {} }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  const raw = await env.PAPERNEWS_KV.get(KV_KEY);
  return new Response(raw || JSON.stringify({ likes: {}, tags: {}, added: {} }), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
