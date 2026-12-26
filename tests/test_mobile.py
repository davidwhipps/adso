"""The phone companion under /m and `adso phone`."""

from __future__ import annotations

import io
import json
import re
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

from adso import categorize, cli, db, phone
from adso.errors import AdsoError

try:  # TestClient requires httpx; the web extra may not be installed.
    import httpx  # noqa: F401
    from fastapi.testclient import TestClient

    _HAS_TESTCLIENT = True
except Exception:  # pragma: no cover - exercised only without the web extra
    _HAS_TESTCLIENT = False


@unittest.skipUnless(_HAS_TESTCLIENT, "fastapi TestClient (httpx) not installed")
class MobileRouteTests(unittest.TestCase):
    def setUp(self) -> None:
        from adso.web.app import create_app

        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.db_path = str(self.root / "adso.sqlite")
        conn = db.connect(self.db_path)
        db.initialize(conn)
        run = db.create_import_run(conn, source="goodreads", source_path="x.csv", mode="import", row_count=2)
        for gid, title, shelf in (("1", "The Clockwork Herbarium", "read"), ("2", "Unread Pile", "to-read")):
            db.insert_book_from_goodreads(
                conn,
                {"goodreads_id": gid, "title": title, "author": "Mara Ellison", "exclusive_shelf": shelf,
                 "private_notes": "SECRET", "shelves_json": "[]"},
                import_run_id=run,
            )
        db.update_local_fields(conn, "1", {"tags_json": ["botany"], "format": "physical"})
        book_id = conn.execute("SELECT id FROM books WHERE goodreads_id = '1'").fetchone()[0]
        self.genre = categorize.set_primary_genre(conn, book_id, "Science Fiction")
        (self.root / "covers").mkdir()
        (self.root / "covers" / "1.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
        conn.execute("UPDATE books SET cover_path = 'covers/1.png' WHERE goodreads_id = '1'")
        conn.commit()
        conn.close()
        self.client = TestClient(create_app(self.db_path))

    def _books(self) -> dict:
        return {b["goodreads_id"]: b for b in self.client.get("/m/library.json").json()["books"]}

    def test_snapshot_has_what_the_filters_need(self) -> None:
        data = self.client.get("/m/library.json").json()
        book = self._books()["1"]
        self.assertEqual((book["exclusive_shelf"], book["format"], book["tags"]), ("read", "physical", ["botany"]))
        self.assertIn(book["cats"][0], [c["id"] for c in data["categories"] if c["label"] == "Science Fiction"])
        self.assertTrue(book["cover"])
        self.assertNotIn("format", self._books()["2"])

    def test_private_notes_never_leave(self) -> None:
        body = self.client.get("/m/library.json").text
        self.assertNotIn("SECRET", body)
        self.assertNotIn("private_notes", body)

    def test_unchanged_library_is_a_304_and_an_edit_is_not(self) -> None:
        etag = self.client.get("/m/library.json").headers["etag"]
        self.assertEqual(self.client.get("/m/library.json", headers={"If-None-Match": etag}).status_code, 304)
        conn = db.connect(self.db_path)
        db.update_local_fields(conn, "2", {"format": "ebook"})
        conn.commit()
        conn.close()
        self.assertEqual(self.client.get("/m/library.json", headers={"If-None-Match": etag}).status_code, 200)

    def test_everything_the_page_uses_is_under_m(self) -> None:
        """Only /m is shared with the phone, so a link outside it would break there."""
        page = self.client.get("/m/")
        self.assertEqual(page.status_code, 200)
        self.assertEqual(self.client.get("/m", follow_redirects=False).status_code, 200)
        css = self.client.get("/m/static/mobile/mobile.css").text
        urls = re.findall(r'(?:href|src)="([^"]+)"', page.text) + re.findall(r'url\("([^"]+)"\)', css)
        manifest = self.client.get("/m/static/mobile/manifest.webmanifest").json()
        urls += [manifest["start_url"], *(i["src"] for i in manifest["icons"])]
        for url in urls:
            self.assertTrue(url.startswith("/m/"), url)
            self.assertEqual(self.client.get(url).status_code, 200, url)

    def test_service_worker_lists_real_assets(self) -> None:
        source = self.client.get("/m/sw.js").text
        self.assertNotIn("__VERSION__", source)
        assets = json.loads(re.search(r"const ASSETS = (\[.*?\]);", source).group(1))
        for url in assets:
            self.assertEqual(self.client.get(url).status_code, 200, url)

    def test_only_listed_files_and_only_reads(self) -> None:
        self.assertEqual(self.client.get("/m/static/adso.js").status_code, 404)
        self.assertEqual(self.client.get("/m/static/..%2Fapp.py").status_code, 404)
        self.assertEqual(self.client.get("/m/covers/2").status_code, 404)
        self.assertEqual(self.client.get("/m/covers/1").status_code, 200)
        for path in ("/m/", "/m/library.json", "/m/covers/1"):
            self.assertEqual(self.client.post(path).status_code, 405, path)


class PhoneCommandTests(unittest.TestCase):
    STATUS = json.dumps({"BackendState": "Running", "Self": {"DNSName": "mac.example.ts.net."}})

    def _run(self, *argv: str, status: str | None = None, serve_code: int = 0):
        calls = []

        def fake_run(args, **kwargs):
            calls.append(args[1:])
            if args[1] == "status":
                return subprocess.CompletedProcess(args, 0, stdout=self.STATUS if status is None else status)
            return subprocess.CompletedProcess(args, serve_code)

        out = io.StringIO()
        with mock.patch.object(phone, "find_tailscale", return_value="tailscale"), \
                mock.patch.object(phone, "check_server"), \
                mock.patch.object(phone.subprocess, "run", fake_run), \
                redirect_stdout(out), redirect_stderr(out):
            code = cli.main(["phone", *argv])
        return code, out.getvalue(), calls

    def test_on_shares_only_the_companion(self) -> None:
        code, out, calls = self._run("on", "--port", "9000")
        self.assertEqual(code, 0)
        self.assertIn("https://mac.example.ts.net/m/", out)
        self.assertEqual(calls[-1], ["serve", "--bg", "--set-path=/m", "http://127.0.0.1:9000/m"])

    def test_off(self) -> None:
        code, _, calls = self._run("off")
        self.assertEqual((code, calls), (0, [["serve", "--set-path=/m", "off"]]))

    def test_failures_say_what_to_do(self) -> None:
        code, out, calls = self._run("on", status='{"BackendState": "Stopped"}')
        self.assertEqual((code, len(calls)), (1, 1))
        self.assertIn("isn't connected", out)
        code, out, _ = self._run("on", serve_code=1)
        self.assertEqual(code, 1)
        with mock.patch.object(phone.shutil, "which", return_value=None), \
                mock.patch.object(phone, "MAC_CLI", Path("/nonexistent")), \
                self.assertRaises(AdsoError):
            phone.find_tailscale()


if __name__ == "__main__":
    unittest.main()
