import sys
from pathlib import Path

# Allow `python -m pytest backend/tests` from the repo root to import `app`.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
