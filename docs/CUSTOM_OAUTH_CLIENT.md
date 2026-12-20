# Accounts restricted to one OAuth client

Some Google accounts are refused by the gateway's built-in OAuth client at the token
exchange:

```
POST https://www.googleapis.com/oauth2/v4/token  →  403
{ "error": "access_denied", "error_description": "Account Restricted" }
error_uri: https://accounts.google.com/info/servicerestricted
```

The same account can still sign in to the **official Gemini desktop app** on the same
machine, seconds apart. The restriction is attached to the OAuth client, not to the
account, the network or the gateway: Google allows that account to use one specific
client and rejects the rest.

[Back to README](../README.md) · Related: [Account Lifecycle](ACCOUNT_LIFECYCLE.md)

---

## What has to match

Three things are tied to the OAuth client and must agree, or the account signs in but
every generation request fails:

| Requirement | Symptom when it does not match |
|---|---|
| The client that minted the token is used for refresh too | `403 access_denied` at refresh |
| The **request-metadata client type** matches the client family | `grpc-status: 16`, `Invalid request metadata.` |
| The **terms acceptance** is recorded under the same client type | `grpc-status: 9`, `Before proceeding, please accept our terms of service.` — even though the admin endpoint reported `accepted` |

The gateway handles all three automatically once an account carries its own client: a
custom client is a desktop client, so the account is presented as client type `1`
instead of the built-in mobile type `21`, and the terms RPCs use the same value.

## Method 1 — the admin console (recommended)

1. Open **Accounts**.
2. Click **Custom OAuth client** (next to **Google sign-in**).
3. Paste the `clientId` and `clientSecret`, then continue.
4. Finish the Google consent screen; the account appears bound to that client.
5. Click **Test** on the account.

The secret is stored server-side only. The console reports whether an account is bound
(`oauthClientBound`) and never returns the secret.

## Method 2 — edit the state file by hand

Use this to restore an account whose `refreshToken` you already have.

```bash
# 1. Stop the gateway: state.json is rewritten by the running process.
docker compose stop

# 2. Back up, then add the account object to the top-level "accounts" array.
cp /data/state.json /data/state.json.bak

# 3. Start it again.
docker compose start
```

The account object needs these fields:

```json
{
  "id": "acc_0123456789abcdef0123",
  "label": "user@gmail.com",
  "googleSubject": "123456789012345678901",
  "enabled": true,
  "status": "ready",
  "refreshToken": "1//0g...",
  "createdAt": 1797763000000,
  "oauthClient": {
    "clientId": "839509190550-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.apps.googleusercontent.com",
    "clientSecret": "GOCSPX-..."
  },
  "grantedScopes": [
    "openid",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/assistant",
    "https://www.googleapis.com/auth/gemini"
  ]
}
```

- `oauthClient` is what makes the account use its own client **and** client type `1`.
  `clientType` may be set explicitly to `1`; when omitted it is derived from the presence
  of `oauthClient`, so an older binding keeps working.
- `grantedScopes` must be the scopes Google actually returned. Requesting the profile's
  full list from a restricted client is rejected with `invalid_scope`. Copy the `scope`
  string from the token response, split on spaces.
- Accounts without `oauthClient` keep using the shared profile client and client type
  `21` — nothing changes for them.

Then accept the terms **through the API**, because the acceptance is recorded per client
type and an earlier acceptance made under the mobile client will not be read:

```bash
curl -X POST http://127.0.0.1:18989/admin/api/accounts/<id>/terms/accept \
  -H 'Content-Type: application/json' \
  -H 'Origin: https://your-public-origin' \
  -H 'Cookie: gateway_admin=<session>' \
  -H 'X-CSRF-Token: <from POST /admin/api/login>' \
  -d '{"confirmed":true}'
```

Finally click **Test** on the account. If it still returns `NATIVE_PERMISSION_OR_AUTH`
with `grpc-status: 16`, the stored client type does not match the token's client family.

## Getting the client id and secret

The desktop app does not read its client from a config file, and the credential is not a
literal in `Gemini.exe`, `GeminiConnector.exe` or `app.asar` — it is assembled at runtime
and only exists inside the process while a token request is in flight. Read it from the
running process:

```powershell
# Windows. Start the app and sign in first, so it performs a token request.
pwsh -NoProfile -File scripts/win32-extract-oauth-client.ps1
```

```powershell
# Id only, for a bug report:
pwsh -NoProfile -File scripts/win32-extract-oauth-client.ps1 -NoSecret
```

The script scans the memory of every running `Gemini` process for the form-encoded token
request and prints the `client_id` / `client_secret` pair it finds, preferring a complete
pair over a bare id in a UI string. It writes nothing to disk.

> [!WARNING]
> The printed secret authorises token requests for your own Google account and is specific
> to your installation. Do not commit it, do not paste it into a public issue, and do not
> share it. Report the `clientId` only — that is enough to describe the problem.
