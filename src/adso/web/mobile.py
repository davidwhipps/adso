"""The phone companion: a read-only, offline-capable catalogue served under ``/m``.

One page, one script and one JSON snapshot of the library. The phone keeps the
snapshot and the covers, so searching and filtering run on the device and keep
working when the computer running Adso is asleep or out of reach.

Everything the companion needs lives below ``/m`` and every route is a GET, so
``/m`` can be shared with a phone (see :mod:`adso.phone`) without exposing the
rest of the web UI, which can edit the catalogue and has no login.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import sqlite3
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, Response

from .. import categorize as cat
from .. import covers as covers_service
from .. import db
from ..catalogue import list_books

ASSET_DIR = Path(__file__).resolve().parent / "static" / "mobile"
STATIC_DIR = ASSET_DIR.parent
# What the page needs to start offline, relative to the static folder.
SHELL_ASSETS = (
    "mobile/mobile.css",
    "mobile/mobile.js",
    "mobile/manifest.webmanifest",
    "fonts/geist.woff2",
    "fonts/fraunces.woff2",
    "fonts/instrument-serif-italic.woff2",
    "fonts/unifraktur-maguntia.woff2",
    "apple-touch-icon.png",
    "icon-192.png",
)
_MEDIA_TYPES = {
    ".css": "text/css",
    ".js": "text/javascript",
    ".webmanifest": "application/manifest+json",
    ".woff2": "font/woff2",
    ".png": "image/png",
}

# Private by default, like the JSON API and the MCP server: only fields named
# here reach the phone, so Goodreads private notes never do.
MOBILE_BOOK_FIELDS = (
    "goodreads_id",
    "title",
    "author",
    "additional_authors",
    "isbn10",
    "isbn13",
    "number_of_pages",
    "year_published",
    "original_publication_year",
    "rating",
    "average_rating",
    "exclusive_shelf",
    "date_read",
    "date_added",
    "my_review",
    "format",
    "tags",
    "loaned_to",
    "local_notes",
    "description",
)
assert "private_notes" not in MOBILE_BOOK_FIELDS


def snapshot(conn: sqlite3.Connection, cover_root: Path) -> dict[str, Any]:
    """The whole library as the phone stores it. Empty fields are left out."""
    taxonomy = cat.Taxonomy(conn)
    assignments = cat.book_category_map(conn)
    series = cat.book_series_map(conn)
    exported = db.latest_goodreads_export_ids(conn)
    books = []
    for record in list_books(conn):
        if not record["goodreads_id"]:
            continue
        book = {f: record[f] for f in MOBILE_BOOK_FIELDS if record.get(f) not in (None, "", [], 0)}
        roles = assignments.get(record["id"], {})
        ids = sorted((i for i in roles if i in taxonomy.by_id), key=lambda i: (roles[i] != "primary", i))
        if ids:
            book["cats"] = ids  # the primary genre, if any, comes first
        if record["id"] in series:
            book["series"] = series[record["id"]]
        if exported is not None and record["goodreads_id"] not in exported:
            book["off_goodreads"] = True
        cover = _cover_version(cover_root, record.get("cover_path"))
        if cover:
            book["cover"] = cover
        books.append(book)
    categories = [
        {"id": node["id"], "facet": facet["facet"], "label": node["label"], "depth": node["depth"],
         "parent": taxonomy.get(node["id"]).parent_id}
        for facet in cat.taxonomy_tree(conn)
        for node in facet["categories"]
        if node["total"]
    ]
    return {"books": books, "categories": categories}


def _cover_version(cover_root: Path, cover_path: str | None) -> str | None:
    """Changes when the cover file does, so the phone knows to fetch it again."""
    if not cover_path:
        return None
    try:
        return format(int((cover_root / cover_path).stat().st_mtime), "x")
    except OSError:
        return None


def _shell_version() -> str:
    digest = hashlib.sha256()
    for name in ("mobile/index.html", "mobile/sw.js", *SHELL_ASSETS):
        digest.update((STATIC_DIR / name).read_bytes())
    return digest.hexdigest()[:12]


def mobile_router(get_conn: Callable[[], Iterator[sqlite3.Connection]], cover_root: Path) -> APIRouter:
    router = APIRouter(prefix="/m", include_in_schema=False)

    @router.get("", response_class=HTMLResponse)
    @router.get("/", response_class=HTMLResponse)
    def page() -> HTMLResponse:
        return HTMLResponse(
            (ASSET_DIR / "index.html").read_text(encoding="utf-8"),
            headers={"Content-Security-Policy": "default-src 'self'; img-src 'self' data:; base-uri 'none'; "
                     "form-action 'none'; frame-ancestors 'none'"},
        )

    @router.get("/sw.js")
    def service_worker() -> Response:
        # The version is part of the script, so any change to the app's files
        # changes the worker and the phone picks up the new version.
        source = (ASSET_DIR / "sw.js").read_text(encoding="utf-8")
        assets = ["/m/", *(f"/m/static/{name}" for name in SHELL_ASSETS)]
        source = source.replace("__VERSION__", _shell_version()).replace("[/*ASSETS*/]", json.dumps(assets))
        return Response(source, media_type="text/javascript", headers={"Cache-Control": "no-cache"})

    @router.get("/static/{name:path}")
    def asset(name: str) -> FileResponse:
        if name not in SHELL_ASSETS:
            raise HTTPException(status_code=404)
        path = STATIC_DIR / name
        return FileResponse(path, media_type=_MEDIA_TYPES[path.suffix], headers={"Cache-Control": "no-cache"})

    @router.get("/library.json")
    def library(request: Request, conn: sqlite3.Connection = Depends(get_conn)) -> Response:
        body = json.dumps(snapshot(conn, cover_root), ensure_ascii=False, separators=(",", ":")).encode()
        etag = f'W/"{hashlib.sha256(body).hexdigest()[:20]}"'
        headers = {"ETag": etag, "Cache-Control": "no-cache", "Vary": "Accept-Encoding"}
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers=headers)
        if "gzip" in request.headers.get("accept-encoding", ""):
            body = gzip.compress(body, 6)
            headers["Content-Encoding"] = "gzip"
        return Response(body, media_type="application/json", headers=headers)

    @router.get("/covers/{goodreads_id}")
    def cover(goodreads_id: str, conn: sqlite3.Connection = Depends(get_conn)) -> FileResponse:
        row = db.get_book_by_goodreads_id(conn, goodreads_id)
        path = cover_root / row["cover_path"] if row is not None and row["cover_path"] else None
        if path is None or not path.is_file():
            raise HTTPException(status_code=404)
        path = covers_service.cover_thumbnail(path) or path
        # The page asks with ?v=<cover version>, so a cached copy never goes stale.
        return FileResponse(path, headers={"Cache-Control": "private, max-age=31536000, immutable"})

    return router
