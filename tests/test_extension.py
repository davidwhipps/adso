"""The Goodreads browser extension's server side: token and /api/extension routes."""

from __future__ import annotations

import os
import stat
import tempfile
import unittest
from pathlib import Path

from adso import db
from adso import extension as ext

try:  # TestClient requires httpx; the web extra may not be installed.
    import httpx  # noqa: F401
    from fastapi.testclient import TestClient

    _HAS_TESTCLIENT = True
except Exception:  # pragma: no cover - exercised only without the web extra
    _HAS_TESTCLIENT = False


def _seed(db_path: str) -> None:
    conn = db.connect(db_path)
    db.initialize(conn)
    run = db.create_import_run(conn, source="goodreads", source_path="x.csv", mode="import", row_count=2)
    for gid, title, isbn13 in (("1", "The Clockwork Herbarium", "9780000000011"), ("2", "A Winter Almanac", None)):
        db.insert_book_from_goodreads(
            conn,
            {"goodreads_id": gid, "title": title, "author": "Mara Ellison", "exclusive_shelf": "read",
             "isbn13": isbn13, "shelves_json": "[]"},
            import_run_id=run,
        )
    conn.commit()
    conn.close()


class TokenTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self.tmp.name) / "adso.sqlite")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_token_is_created_once_and_private(self) -> None:
        self.assertIsNone(ext.read_token(self.db_path))
        first = ext.ensure_token(self.db_path)
        self.assertEqual(ext.ensure_token(self.db_path), first)
        mode = stat.S_IMODE(os.stat(ext.token_path(self.db_path)).st_mode)
        self.assertEqual(mode, 0o600)

    def test_rotate_replaces_token(self) -> None:
        first = ext.ensure_token(self.db_path)
        second = ext.ensure_token(self.db_path, rotate=True)
        self.assertNotEqual(first, second)
        self.assertFalse(ext.token_matches(self.db_path, first))
        self.assertTrue(ext.token_matches(self.db_path, second))

    def test_no_token_file_matches_nothing(self) -> None:
        self.assertFalse(ext.token_matches(self.db_path, ""))
        self.assertFalse(ext.token_matches(self.db_path, "anything"))


class NormalizeUpdatesTests(unittest.TestCase):
    def test_maps_fields_and_clears_empty_strings(self) -> None:
        self.assertEqual(
            ext.normalize_updates({"format": "physical", "loaned_to": "  ", "tags": ["A"]}),
            {"format": "physical", "loaned_to": None, "tags_json": ["A"]},
        )

    def test_rejects_unknown_and_badly_typed_fields(self) -> None:
        with self.assertRaises(ValueError):
            ext.normalize_updates({"title": "x"})
        with self.assertRaises(ValueError):
            ext.normalize_updates({"tags": "a,b"})
        with self.assertRaises(ValueError):
            ext.normalize_updates({"format": 3})


@unittest.skipUnless(_HAS_TESTCLIENT, "web test stack (httpx) not installed")
class ExtensionApiTests(unittest.TestCase):
    def setUp(self) -> None:
        from adso.web.app import create_app

        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self.tmp.name) / "adso.sqlite")
        _seed(self.db_path)
        self.token = ext.ensure_token(self.db_path)
        self.client = TestClient(create_app(self.db_path))
        self.auth = {ext.TOKEN_HEADER: self.token}

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_routes_reject_missing_or_wrong_token(self) -> None:
        for headers in ({}, {ext.TOKEN_HEADER: "nope"}):
            self.assertEqual(self.client.get("/api/extension/ping", headers=headers).status_code, 401)
            self.assertEqual(
                self.client.get("/api/extension/lookup?goodreads_id=1", headers=headers).status_code, 401
            )
            resp = self.client.patch("/api/extension/books/1", json={"format": "physical"}, headers=headers)
            self.assertEqual(resp.status_code, 401)
        self.assertEqual(self.client.get("/api/books/1").json()["format"], None)

    def test_ping(self) -> None:
        self.assertEqual(self.client.get("/api/extension/ping", headers=self.auth).json(), {"ok": True})

    def test_lookup_by_goodreads_id_then_isbn(self) -> None:
        body = self.client.get("/api/extension/lookup?goodreads_id=1", headers=self.auth).json()
        self.assertEqual((body["match"], body["book"]["title"]), ("goodreads_id", "The Clockwork Herbarium"))
        self.assertEqual(body["formats"], ["physical", "ebook", "audiobook"])

        # Another edition's page: unknown Goodreads ID, but a shared ISBN.
        body = self.client.get(
            "/api/extension/lookup?goodreads_id=999&isbn=978-0-00-000001-1", headers=self.auth
        ).json()
        self.assertEqual((body["match"], body["book"]["goodreads_id"]), ("isbn", "1"))

        body = self.client.get("/api/extension/lookup?goodreads_id=999&isbn=123", headers=self.auth).json()
        self.assertEqual((body["match"], body["book"]), (None, None))

    def test_lookup_never_exposes_private_notes(self) -> None:
        body = self.client.get("/api/extension/lookup?goodreads_id=1", headers=self.auth).json()
        self.assertNotIn("private_notes", body["book"])

    def test_patch_sets_and_clears_local_fields(self) -> None:
        resp = self.client.patch(
            "/api/extension/books/1",
            json={"format": "physical", "loaned_to": "Sam", "tags": ["Botany", "botany "]},
            headers=self.auth,
        )
        self.assertEqual(resp.status_code, 200)
        book = resp.json()["book"]
        self.assertEqual((book["format"], book["loaned_to"], book["tags"]), ("physical", "Sam", ["botany"]))
        self.assertEqual(resp.json()["all_tags"], ["botany"])

        book = self.client.patch(
            "/api/extension/books/1", json={"format": "", "loaned_to": None}, headers=self.auth
        ).json()["book"]
        self.assertEqual((book["format"], book["loaned_to"]), (None, None))

    def test_patch_errors(self) -> None:
        bad_format = self.client.patch("/api/extension/books/1", json={"format": "vinyl"}, headers=self.auth)
        self.assertEqual(bad_format.status_code, 422)
        self.assertIn("Unsupported format", bad_format.json()["detail"])
        unknown = self.client.patch("/api/extension/books/1", json={"title": "x"}, headers=self.auth)
        self.assertEqual(unknown.status_code, 422)
        missing = self.client.patch("/api/extension/books/999", json={"format": "ebook"}, headers=self.auth)
        self.assertEqual(missing.status_code, 404)

    def test_no_cors_headers_for_web_pages(self) -> None:
        resp = self.client.get(
            "/api/extension/ping", headers={**self.auth, "Origin": "https://www.goodreads.com"}
        )
        self.assertNotIn("access-control-allow-origin", resp.headers)


if __name__ == "__main__":
    unittest.main()
