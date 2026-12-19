# Deployment modes for the Immich connection

Immich turns CORS on only in development mode. A page can therefore call the Immich API in two cases. Either it shares Immich's origin, or the reverse proxy in front of Immich adds CORS headers. The app has no backend in any mode.

| Mode | How | What works |
|---|---|---|
| A. Static, no Immich | GitHub Pages, `npm run serve`, or the Docker image | Local files only |
| B. Same origin as Immich (the owner's choice) | The reverse proxy in front of Immich serves `static/` under a path such as `/compressor/` | Everything in Phase 3 |
| C. Cross-origin with CORS | The app on another origin, such as GitHub Pages. The proxy in front of Immich adds CORS headers for that one origin | Everything in Phase 3. Immich must use HTTPS |
| D. Development-mode Immich | Immich started with its development environment setting, which allows every origin | A disposable test server only, never a real library |

The snippets below are for the proxy you already run in front of Immich. Replace `photos.example.com` with your Immich address, `immich-server:2283` with the address your proxy already forwards to, and `/srv/exif-preserving-compressor/static` with the folder that holds this repository's `static/` folder.

These snippets have not yet run on real nginx or Caddy. The mock server in `tests/helpers/mock-immich.js` sends the same headers, and `tests/browser/deployment.spec.js` checks the app against it. Test the snippet on your own proxy before you rely on it.

## Mode B: same origin

The page and the Immich web app share an origin, so the browser also sends the Immich login cookie with requests to `/api`. The app sends every API request with `credentials: 'omit'`, so only the API key you enter authenticates. A bug or an injected script in this app could still act as you while you are logged in to Immich in the same browser. The security policy below limits that. It allows scripts only from this origin, allows no inline scripts, and allows network requests only to this origin.

Playwright's WebKit build for Windows sends the login cookie anyway, even with `credentials: 'omit'`. Chromium and Firefox do not. Nobody has checked Safari yet. If Immich prefers the login session over the API key, such a request runs with every permission you have. The connection test therefore calls `GET /api/api-keys/me`, which answers only when the API key authenticated the request, and refuses the connection otherwise. Logging out of the Immich web app in that browser also avoids the problem.

The policy the proxy sends:

```
default-src 'self'; script-src 'self'; worker-src 'self'; connect-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'
```

`index.html` also has a policy in a meta tag, for hosts such as GitHub Pages that cannot send headers. The browser enforces both. The header narrows `connect-src` to this origin and adds `frame-ancestors 'none'`, which works only in a header.

### nginx, mode B

Add this inside the existing `server` block for Immich:

```nginx
location = /compressor {
    return 301 /compressor/;
}

location /compressor/ {
    alias /srv/exif-preserving-compressor/static/;
    index index.html;
    add_header Content-Security-Policy "default-src 'self'; script-src 'self'; worker-src 'self'; connect-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "no-referrer" always;
}
```

A location that adds its own headers stops inheriting the server block's `add_header` lines. The compressor location needs none of them.

### Caddy, mode B

Add the two `compressor` blocks to the existing site block for Immich, above `reverse_proxy`:

```caddyfile
photos.example.com {
    redir /compressor /compressor/

    handle_path /compressor/* {
        root * /srv/exif-preserving-compressor/static
        header {
            Content-Security-Policy "default-src 'self'; script-src 'self'; worker-src 'self'; connect-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'"
            X-Content-Type-Options "nosniff"
            Referrer-Policy "no-referrer"
        }
        file_server
    }

    reverse_proxy immich-server:2283
}
```

In the app, the server address field fills in the page's own origin, `https://photos.example.com`.

## Mode C: CORS for one origin

The proxy answers the CORS preflight that the `x-api-key` header causes, and adds `Access-Control-Allow-Origin` for exactly one origin. Never use `*`, and never send `Access-Control-Allow-Credentials`. The app does not use cookies.

The origin of the GitHub Pages copy is `https://obliviouspylon.github.io`. An origin has no path.

Requirements:

- Immich must use HTTPS. A page served over HTTPS cannot call an HTTP server.
- If Immich resolves to a private address, such as 192.168.x.x, Chrome 142 and later ask for Local Network Access permission the first time. If you deny it, the app reports "Local network access denied".

### nginx, mode C

```nginx
# In the http block: the one allowed origin, or an empty string.
map $http_origin $compressor_cors_origin {
    default "";
    "https://obliviouspylon.github.io" $http_origin;
}

# In the existing server block for Immich:
location /api/ {
    if ($request_method = OPTIONS) {
        add_header Access-Control-Allow-Origin $compressor_cors_origin always;
        add_header Access-Control-Allow-Methods "GET, POST, PUT, PATCH, DELETE" always;
        add_header Access-Control-Allow-Headers "x-api-key, content-type" always;
        add_header Access-Control-Max-Age 600 always;
        add_header Vary Origin always;
        return 204;
    }
    add_header Access-Control-Allow-Origin $compressor_cors_origin always;
    add_header Access-Control-Expose-Headers "Content-Length, Content-Disposition, Content-Type" always;
    add_header Vary Origin always;

    # Keep the proxy settings you already use for Immich here.
    proxy_pass http://immich-server:2283;
}
```

nginx sends no header when the value is empty, so other origins get no CORS headers. A location that adds its own headers stops inheriting the server block's `add_header` lines, so copy any you rely on into it.

### Caddy, mode C

```caddyfile
photos.example.com {
    @compressor_preflight {
        method OPTIONS
        path /api/*
        header Origin https://obliviouspylon.github.io
    }
    handle @compressor_preflight {
        header {
            Access-Control-Allow-Origin "https://obliviouspylon.github.io"
            Access-Control-Allow-Methods "GET, POST, PUT, PATCH, DELETE"
            Access-Control-Allow-Headers "x-api-key, content-type"
            Access-Control-Max-Age "600"
            Vary Origin
        }
        respond 204
    }

    @compressor_api {
        path /api/*
        header Origin https://obliviouspylon.github.io
    }
    header @compressor_api {
        Access-Control-Allow-Origin "https://obliviouspylon.github.io"
        Access-Control-Expose-Headers "Content-Length, Content-Disposition, Content-Type"
        Vary Origin
    }

    reverse_proxy immich-server:2283
}
```

## How the app reports a connection failure

The connection test first calls `GET /api/server/ping`, which needs no key. A browser reports most failures as the same bare error, so the app checks further where the browser allows it:

| Message | Cause | What to do |
|---|---|---|
| Blocked: HTTPS page, HTTP server | The page uses HTTPS and the address uses HTTP | Serve Immich over HTTPS, or use mode B |
| Blocked by the page security policy | The policy above refused the address | In mode B, enter the page's own origin |
| Blocked by CORS | The server answered, but without CORS headers for this page. A redirect to another address looks the same to the browser | Use mode B, or add the mode C headers. Check that the address does not redirect |
| Local network access denied | Chrome refused a private-network address | Allow local network access in the site settings |
| The server redirected the request | The address redirects, for example to a login page. The app can detect this only in mode B | Enter the final address |
| Server not reachable | Wrong address, server down, or a TLS certificate error. The browser does not say which | Check each |
| Not an Immich server | Something answered, but not the Immich API | Check the address and any path |
| Server unavailable | Immich or the proxy answered with an error, such as 502 or 503 | Try again later |
