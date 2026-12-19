"""Support for the Goodreads browser extension (``extension/`` at the repo root).

The extension shows Adso's view of a book on its Goodreads page and lets you
edit local fields in place. Reads go through the existing JSON API; writes go
through ``/api/extension/*`` and must carry a shared secret in the
``X-Adso-Token`` header. That way a random web page can't change the catalogue
just because the server is listening on localhost.

The token lives in a file beside the database (mode 0600), is created on first
use, and is shown by ``adso extension token``.
"""

from __future__ import annotations

import hmac
import os
import secrets
import sqlite3
from pathlib import Path
from typing import Any

from . import db

TOKEN_FILENAME = "extension-token"
TOKEN_HEADER = "X-Adso-Token"

# Fields the extension may write, mapped onto db.LOCAL_FIELDS. "tags" is
# accepted as a list and stored as tags_json.
EDITABLE_FIELDS = {
    "format": "format",
    "loaned_to": "loaned_to",
    "local_notes": "local_notes",
    "tags": "tags_json",
}


def token_path(db_path: str | Path) -> Path:
    return Path(db_path).resolve().parent / TOKEN_FILENAME


def read_token(db_path: str | Path) -> str | None:
    """The stored token, or None if none has been created yet."""
    try:
        value = token_path(db_path).read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        return None
    return value or None


def ensure_token(db_path: str | Path, *, rotate: bool = False) -> str:
    """Return the token, creating it (or replacing it, with ``rotate``) as needed."""
    if not rotate:
        existing = read_token(db_path)
        if existing:
            return existing
    path = token_path(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    value = secrets.token_urlsafe(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(value + "\n")
    os.chmod(path, 0o600)
    return value


def token_matches(db_path: str | Path, supplied: str | None) -> bool:
    """True when ``supplied`` matches the stored token (constant-time)."""
    expected = read_token(db_path)
    if not expected or not supplied:
        return False
    return hmac.compare_digest(expected.encode(), supplied.encode())


def normalize_updates(payload: dict[str, Any]) -> dict[str, Any]:
    """Turn an extension PATCH body into db.update_local_fields updates.

    Unknown keys are rejected rather than ignored, so a typo in the extension
    fails loudly. Empty strings clear a field.
    """
    unknown = sorted(set(payload) - set(EDITABLE_FIELDS))
    if unknown:
        raise ValueError(f"Unsupported fields: {', '.join(unknown)}")
    updates: dict[str, Any] = {}
    for key, value in payload.items():
        column = EDITABLE_FIELDS[key]
        if key == "tags":
            if value is None:
                value = []
            if not isinstance(value, list) or not all(isinstance(t, str) for t in value):
                raise ValueError("tags must be a list of strings")
            updates[column] = value
            continue
        if value is not None and not isinstance(value, str):
            raise ValueError(f"{key} must be a string or null")
        updates[column] = (value or "").strip() or None
    return updates


def find_book(
    conn: sqlite3.Connection,
    goodreads_id: str | None,
    isbns: list[str] | None = None,
) -> tuple[sqlite3.Row | None, str | None]:
    """Find the catalogue book for a Goodreads page.

    Tries the page's Goodreads ID first, then any ISBN the page lists, so
    another edition's page still finds the copy you catalogued. Returns the
    row and how it matched ("goodreads_id" or "isbn"), or (None, None).
    """
    if goodreads_id:
        row = db.get_book_by_goodreads_id(conn, goodreads_id)
        if row is not None:
            return row, "goodreads_id"
    for raw in isbns or []:
        isbn = "".join(ch for ch in str(raw) if ch.isdigit() or ch in "xX").upper()
        if len(isbn) not in (10, 13):
            continue
        row = conn.execute(
            "SELECT * FROM books WHERE isbn13 = ? OR isbn10 = ? LIMIT 1", (isbn, isbn)
        ).fetchone()
        if row is not None:
            return row, "isbn"
    return None, None
