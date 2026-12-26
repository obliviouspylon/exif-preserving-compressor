# Running the photo app

The app runs in one of two modes. Spec section "Browser-only mode and server mode" has the reasons; this guide has the steps.

| Mode | How | What works |
|---|---|---|
| Browser-only | GitHub Pages, any static file host, or `npm run serve` | Local files: compression, the optimizer, PNG optimization and conversion, the byte-for-byte metadata copy, ZIP and report downloads |
| Server | The photo server, `server/index.mjs`, run with Node or in Docker | Everything above, plus the Immich library |

In browser-only mode the Immich tab says it needs the photo server, and its key field and button are off. Nothing else changes.

## Why a server

Immich turns CORS on only in development mode, so a page on another origin cannot call the Immich API. The photo server calls Immich from Node, where CORS does not apply. The page then calls only its own origin, and Immich needs no change.

The photo server:

- serves `static/`, the same files as GitHub Pages;
- answers `/api/status`, which the page reads to choose its mode;
- passes the Immich routes the app uses through to `IMMICH_URL`, and nothing else.

It keeps no state. Each request from the page carries the user's API key in the `x-api-key` header, and the server forwards it to Immich without storing or logging it. Several people can use one server, each with their own key, and each sees only what their key allows. A reload of the page drops the key, and the user enters it again.

The server also drops cookies, does not follow redirects, and returns only the content type, length and file name from Immich's answers.

## Settings

All settings are environment variables.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 8080 | Listening port |
| `HOST` | `127.0.0.1` | Listening address. The default answers only this computer. The container uses `0.0.0.0` inside, and `docker-compose.yml` publishes its port on `127.0.0.1` only |
| `IMMICH_URL` | none | Your Immich server, for example `http://immich-server:2283`. Without it the app runs, and the Immich tab says the server has no Immich address |
| `VIDEO_PORT` | 8081 | Port of the video tool on the same computer. "Replace videos" on the start page looks for it there and links to it |
| `EXIFTOOL_DIR` | none | The unpacked ExifTool folder from exiftool.org, run as `perl <folder>/exiftool`. See "ExifTool" below |
| `EXIFTOOL_PATH` | none | An ExifTool program to run directly, such as the Windows `exiftool.exe` |

`IMMICH_URL` may use plain HTTP, such as Immich's internal address on a Docker network, because the server makes the call, not the browser. It must not contain a user name, password, `?` or `#`. A path such as `/immich` is fine; `/api` is added for you.

## ExifTool

Metadata editing needs ExifTool. The repository does not include it; you install it. Without it the server runs, the Immich library works, and the Immich tab says why metadata editing is off.

The server looks in this order: `EXIFTOOL_DIR`, then `EXIFTOOL_PATH`, then the newest `.cache/tools/exiftool/Image-ExifTool-<version>` in the repository, then `exiftool` on `PATH`. The video tool uses the same order. At start-up it runs `-ver`, then writes one tag into a small JPEG and reads it back, through pipes. It prints the result and reports it in `/api/status`. The Immich tab shows the version, or the reason ExifTool is off. An ExifTool older than 13.70, the tested version, works but gets a warning.

To install it for Docker or `EXIFTOOL_DIR`:

1. Download `Image-ExifTool-<version>.tar.gz` from https://exiftool.org/. Its download link goes to the project's SourceForge page.
2. Check the file's SHA-256 against https://exiftool.org/checksums.txt.
3. Unpack it. The folder you name is the one that holds the `exiftool` file and the `lib` folder.

On Windows without Docker, you can instead unpack the Windows zip from exiftool.org and set `EXIFTOOL_PATH` to its `exiftool.exe`.

To update ExifTool, replace the folder and restart the server.

With ExifTool available, the server answers `POST /api/metadata/read` and `POST /api/metadata/write`. Each call starts its own ExifTool, and the photo goes in and out through pipes, so nothing is written to disk. [docs/phase4/m01b-engine.md](../phase4/m01b-engine.md) describes them.

## Run it with Node

Node 22 or later. The server uses Node's built-in modules only, so there is nothing to install.

```powershell
$env:IMMICH_URL = 'http://192.168.1.20:2283'
$env:EXIFTOOL_DIR = 'C:\Tools\Image-ExifTool-13.70'
node server/index.mjs
```

You need no `EXIFTOOL_DIR` when ExifTool is unpacked in `.cache/tools/exiftool/`. Both ways need Perl on `PATH`. Git for Windows includes one.

Then open `http://localhost:8080/`.

`npm run server` starts the video tool as well, as a second program on `VIDEO_PORT`. The video tool answers only its own computer, also when `HOST` opens the photo server to others. If ffmpeg is missing, the photo server runs alone. `npm run server:photo` does the same as the command above.

## Run it in Docker

`docker-compose.yml` runs the stock `node:slim` image with no build step. It mounts `static/`, `server/` and your ExifTool folder read-only.

1. Copy the repository to the machine (`git clone`, then `git pull` to update).
2. Set `IMMICH_URL` in a `.env` file beside `docker-compose.yml`, for example `IMMICH_URL=http://immich-server:2283`. If the photo service is not on Immich's Docker network, use an address the container can reach.
3. Unpack ExifTool into a folder named `exiftool` beside `docker-compose.yml`, so that `exiftool/exiftool` and `exiftool/lib` exist. To keep it elsewhere, set `EXIFTOOL_HOST_DIR` in `.env`.
4. Run `docker compose up -d`, then `docker compose logs` to see the ExifTool check.

ExifTool runs on the image's Perl. `node:slim` has only Debian's reduced Perl. If the log says Perl lacks a module, change the image in `docker-compose.yml` to `node:lts`.

The compose file has not run yet, because Docker is not installed on the test machine (`manual-checks.md`). Whether ExifTool runs on `node:slim` is therefore not known.

## HTTPS for other machines

The page checks downloads with the browser's `crypto.subtle`, which works only in a secure context: HTTPS, or `localhost` on the same machine. Opened over plain HTTP from another machine, the page turns the Immich tab off and says why. The key would also cross the network unencrypted.

By default only the computer that runs the photo server can open it, with Node and with Docker. To use the app from other machines, put it behind the reverse proxy you already run for Immich, on its own host name. A separate host name keeps the browser from sending Immich's login cookie to the photo server; the server drops cookies anyway.

nginx:

```nginx
server {
    listen 443 ssl;
    server_name compressor.photos.example.com;
    # ssl_certificate and ssl_certificate_key as for your Immich server block.

    # Originals can be large.
    client_max_body_size 50m;
    proxy_read_timeout 600s;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_buffering off;
    }
}
```

Caddy:

```caddy
compressor.photos.example.com {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
    }
}
```

Both examples need the proxy on the same computer as the photo server. A proxy in a container reaches it over a shared Docker network instead, as `photo-compressor:8080`.

The photo server sends its own security headers, so the proxy needs to add none. The owner's proxy checks passed on 2026-12-22: HTTPS from another machine, the security headers, and a large download. The proxy was Caddy 2.11.9. The nginx snippet has not run on a real server, so test it before you rely on it.

## Security headers

The photo server sends these with every answer, also the ones it passes on from Immich:

```
Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cross-Origin-Resource-Policy: same-origin
```

`index.html` carries the same policy in a meta tag for static hosts, without `frame-ancestors`, which works only in a header. Workers take their policy from their own response header, not from the page, so `'wasm-unsafe-eval'` in the header is what lets oxipng run in the worker. `tests/unit/immich-deployment.test.js` keeps the two policies in step.

## What the person running the server can see

Keys pass through the server's memory while requests run, and originals pass through it on their way to the browser. Whoever runs the server could read them, as the Immich administrator can read Immich's storage. Users must trust that person.

## Earlier modes

Until 2026-12-21 the browser called Immich directly. That needed the app on Immich's origin behind the reverse proxy (mode B), or CORS headers from the proxy (mode C). Both are gone. The old proxy snippets also sent a policy without `'wasm-unsafe-eval'`, which would have stopped PNG optimization in the worker; no test covered it then.
