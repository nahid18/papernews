"""PaperNews monthly/weekly multi-feed paper pipeline."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "site"
DATA = SITE / "data"
POOLS = ROOT / "data" / "pools"
FEEDS_TOML = ROOT / "feeds.toml"
MODEL_NAME = "minishlab/potion-base-32M"
