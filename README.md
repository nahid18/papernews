# PaperNews

A personal, \$0/month, Hacker News–style multi-feed paper reader hosted on **Cloudflare Pages + KV** and updated automatically by **GitHub Actions**.

## Feeds

1. **StatGen** (`statgen`) — Synced directly from [statgenpapers/statgenpapers.github.io](https://github.com/statgenpapers/statgenpapers.github.io) (exact monthly shortlists, calibrated scores, and community-added papers).
2. **Functional Genomics** (`funcgen`) — Perturb-seq, CROP-seq, ECCITE-seq, CRISPRi/a screens, gene programs, gene regulatory networks, and perturbation modeling (bioRxiv + peer-reviewed journals via OpenAlex; no arXiv).
3. **CompBio & Bioinfo** (`compbio`) — Bioinformatics & computational biology methods, single-cell/spatial algorithms, statistical/ML models, and benchmarks.

## How It Works

- **Weekly + Monthly GitHub Action (`.github/workflows/update.yml`):**
  - Syncs `StatGen` from StatGenPapers into `site/data/statgen/`.
  - Fetches **bioRxiv** + **OpenAlex journals** once into a shared pool, embeds once with `minishlab/potion-base-32M` (`model2vec`), and scores both `funcgen` and `compbio`.
  - **Cold start → Personalized auto-switch:** Starts with curated semantic anchors + guaranteed watch-terms (`perturb-seq`, `crop-seq`, `gene programs`, etc.). Once you save (▲) 15+ papers in a feed, it automatically trains a calibrated logistic regression on your saved papers across the last 12 months of quantized `.npz` pools (kept on branch `training`).
- **Cloudflare Pages + KV (`functions/api/`):**
  - Serves static HTML/CSS/JS and monthly JSONs globally at \$0 egress.
  - `/api/state` persists your ▲ likes, personal tags, and manually added papers in a single Cloudflare KV namespace (`PAPERNEWS_KV`).
  - `/api/export` lets GitHub Actions pull your likes before retraining.

## Deploy on Cloudflare Pages (3 minutes)

1. In the **Cloudflare Dashboard** → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**, pick `nahid18/papernews`.
2. Build settings:
   - **Framework preset:** None
   - **Build command:** *(leave empty)*
   - **Build output directory:** `site`
3. Create a KV namespace (`PAPERNEWS_KV`) under **Storage & Databases → KV**.
4. In your Pages project → **Settings → Bindings**, add a KV namespace binding named **`PAPERNEWS_KV`** pointing to that namespace.
5. *(Recommended)* In **Settings → Variables and Secrets**, add an encrypted secret **`WRITE_KEY`** (any strong passphrase). Enter it once in the top bar under **sync** in your browser.
6. *(Optional — to feed your ▲ likes back into GitHub Actions retraining)* Add two repository secrets in GitHub (**Settings → Secrets and variables → Actions**):
   - `PAPERNEWS_EXPORT_URL`: `https://<your-site>.pages.dev/api/export`
   - `PAPERNEWS_WRITE_KEY`: the same `WRITE_KEY` value
   - *(Optional)* `OPENALEX_API_KEY` if you want a dedicated OpenAlex quota (OpenAlex polite pool works without a key too).

## Local Development

```bash
uv sync
uv run pytest
uv run python -m pipeline --month 2026-11
python -m http.server -d site 8000
```

In local static preview (`http.server`), likes/tags/added papers automatically fall back to `localStorage`.

## Attribution

Inspired by [statgenpapers/statgenpapers.github.io](https://github.com/statgenpapers/statgenpapers.github.io) ([StatGenPapers](https://statgenpapers.github.io/)), whose MIT-licensed design, `potion-base-32M` + logistic regression scoring pipeline, and monthly statistical genetics lists inspired this project.

## License

Released under the [MIT License](LICENSE).

