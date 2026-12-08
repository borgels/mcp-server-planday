# Configuration

## Getting the app's credentials

An administrator creates an app in Planday under **Settings > Integrations > API Access**, chooses its scopes and authorizes it. The table then shows the app's **App Id** (the client id) and a **Token** (the refresh token). The server exchanges the refresh token for an access token (`POST https://id.planday.com/connect/token`, valid one hour) and renews it a minute before it expires. Planday documents that refresh tokens do not expire; if a new one ever comes back, it is used from then on (and handed to an embedding host through `onRefreshToken`).

Give the app read access to departments, employees, employee groups, shifts, shift types, positions, punch clock records and absence, and for the writes the right to create, update and delete shifts, approve shift requests, update punch clock records, create absence, and create and update employees; nothing more. The app needs no access to special fields (CPR number, bank account, birth date) or security groups.
## Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-planday`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name planday-mcp -p 127.0.0.1:3000:3000 \
  -e PLANDAY_CLIENT_ID=<app id> \
  -e PLANDAY_REFRESH_TOKEN=<token> \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-planday:latest

claude mcp add --transport http planday http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

To keep an audit log in the container, mount a writable directory and point `PLANDAY_AUDIT_LOG` into it (e.g. `-v planday-audit:/audit -e PLANDAY_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.

## Configuration

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Upstream API

| Variable | Default | Description |
|---|---|---|
| `PLANDAY_CLIENT_ID` | – | **Required.** The app's App Id. Sent as `X-ClientId` and in the token request; not a secret. |
| `PLANDAY_REFRESH_TOKEN` | – | **Required.** The app's Token (refresh token). A secret. |
| `PLANDAY_BASE_URL` | `https://openapi.planday.com` | API address. Must be on `openapi.planday.com` unless custom addresses are allowed (loopback `http` is allowed for local mocks). |
| `PLANDAY_TOKEN_URL` | `https://id.planday.com/connect/token` | Token endpoint. Must be on `id.planday.com` unless custom addresses are allowed. |
| `PLANDAY_ALLOW_CUSTOM_BASE_URL` | `false` | Allow addresses outside Planday's hosts. |
| `PLANDAY_TIMEOUT_MS` | `30000` | Timeout per request attempt. |
| `PLANDAY_MAX_CONCURRENCY` | `4` | Maximum concurrent upstream requests. |
| `PLANDAY_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

### Access control

| Variable | Default | Description |
|---|---|---|
| `PLANDAY_ENABLE_WRITES` | `false` | Enable the write tools. |
| `PLANDAY_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `planday_` prefix. |
| `PLANDAY_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with ids, dates and times in clear text and no free text at all, duration, status and the caller passed by an embedding host. Write tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |
