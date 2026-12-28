"""Спільні шляхи авторського пайплайну.

Рантайм застосунку лежить у корені репозиторію (`data/`), а авторські
матеріали — поруч із цим файлом, у `authoring/data/`.
"""

from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
AUTHORING_DIR = TOOLS_DIR.parent
REPO_ROOT = AUTHORING_DIR.parent

RUNTIME_DATA = REPO_ROOT / "data"
AUTHORING_DATA = AUTHORING_DIR / "data"

IMPORTS_DIR = AUTHORING_DATA / "imports"
CACHE_DIR = AUTHORING_DATA / "cache"
DICTIONARIES_DIR = AUTHORING_DATA / "dictionaries"
I18N_DIR = AUTHORING_DATA / "i18n"
BACKUPS_DIR = AUTHORING_DATA / ".backups"
