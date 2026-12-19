# Adso for Goodreads (Chrome extension)

On any Goodreads book page, a small panel in the bottom-right corner shows
whether the book is in your Adso library. If it is, you can set the format you
own it in (none, physical, ebook, audio) without leaving Goodreads. Click the
panel's header to collapse it.

The panel finds the book by the Goodreads ID in the page address. If that
misses, it tries the page's ISBN, so another edition's page still finds the
copy you catalogued (the panel says when it matched this way).

## Set up

1. Get a token (it's stored beside your database, in `extension-token`):

   ```bash
   adso extension token
   ```

2. In Chrome, open `chrome://extensions`, turn on **Developer mode**, click
   **Load unpacked** and choose this `extension/` folder.
3. The extension's options page opens from **Details → Extension options**.
   Paste the token, check the address (`http://127.0.0.1:8420` for the
   always-on service, port 8000 for `adso serve`) and click **Test
   connection**.

Adso has to be running for the panel to work; when it isn't, the panel says
so.

After changing the extension's files, click the reload icon on its card in
`chrome://extensions` and refresh the Goodreads tab.

## How it talks to Adso

- The background worker (`background.js`) makes every request, because the
  extension's host permission for `127.0.0.1`/`localhost` lets it reach your
  local server. The Goodreads page itself never talks to Adso.
- Requests go to `/api/extension/*` and carry the token in an `X-Adso-Token`
  header. Adso rejects requests without it, so other websites can't read or
  change your catalogue through these routes.
- `adso extension token --rotate` replaces the token; paste the new one into
  the options page afterwards.
