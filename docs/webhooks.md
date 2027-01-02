# Webhooks

A webhook sends an HTTP request to your address right after something happens in a project, so a script or an automation does not have to poll the API. Workspace admins add webhooks in the project's settings or with `flint webhook create <KEY> <url>`, up to ten per project. From then on everything in the requests goes to that address, so the settings and `flint webhook list` show who added each webhook and whether an API token did.

## Requests

Flint sends a `POST` with a JSON body for these events:

| Event | When |
| --- | --- |
| `issue.created` | An issue is created; labels it starts with are in `issue.labels` and send no event of their own |
| `issue.status_changed` | The status changes; `previousStatus` holds the old one |
| `issue.label_added`, `issue.label_removed` | One event per label; `label` names it. Deleting a label in the workspace settings sends nothing |
| `comment.created` | Someone comments; `comment` holds the Markdown |

```json
{
  "id": "01a0cbd2-7c35-7d0e-9f7b-0c8f8f1f2a11",
  "event": "issue.label_added",
  "createdAt": "2026-10-23T09:30:00.000Z",
  "actor": {
    "id": "…",
    "username": "alice",
    "displayName": "Alice",
    "avatarUrl": "…"
  },
  "viaApi": false,
  "viaJev": false,
  "project": { "id": "…", "key": "ENG", "name": "Engineering" },
  "issue": {
    "id": "…",
    "key": "ENG-12",
    "title": "Keep the query string on login redirect",
    "url": "https://flint.example.com/issue/ENG-12",
    "priority": 2,
    "status": { "id": "…", "name": "Todo", "category": "unstarted" },
    "assignee": null,
    "labels": [{ "id": "…", "name": "Bug" }]
  },
  "previousStatus": null,
  "label": { "id": "…", "name": "Bug" },
  "comment": null
}
```

`issue` is the issue right after the change. `viaApi` is true when an API token made the change; an automation that writes back to Flint uses it, or `actor`, to ignore its own changes.

The headers `X-Flint-Event` and `X-Flint-Delivery` repeat `event` and `id`.

## Signature

`X-Flint-Signature-256` is `sha256=` and the hex HMAC-SHA256 of the raw body with the webhook's secret, which Flint shows once, when you add the webhook. Signing needs the secret itself, so the database and its backups hold it readable; to replace a secret that leaked, delete the webhook and add it again. Check it before you parse the body:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

const isFromFlint = (body: string, header: string, secret: string) => {
  const expected = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

  return (
    header.length === expected.length &&
    timingSafeEqual(Buffer.from(header), Buffer.from(expected))
  );
};
```

Titles and comments are text from other people. Treat them as data, also when an agent reads them.

Receivers that check GitHub's signatures work too once they look at Flint's header. A scheduled task of T3 Code, for example, takes the header `x-flint-signature-256`, the encoding hex, the prefix `sha256=`, the filters `body.event` equals `issue.label_added` and `body.label.name` equals `Agent`, and `{{body.id}}` as the key for duplicates.

## Deliveries

Any 2xx answer within ten seconds counts as delivered; Flint ignores its body and does not follow redirects. Otherwise it repeats the same request after 30 seconds, 5 minutes, 30 minutes, 2 hours and 8 hours. After the last attempt, about 10.5 hours in all, Flint gives up and never sends that event again, so a receiver that was down for longer has to read what it missed from the API. A request can arrive twice or after a later one, so skip an `id` you have seen and compare `createdAt` if the order matters.

**Deliveries** in the project's settings and `flint webhook log <id>` show the last 50 requests with their attempts and answers. Flint keeps them for a week, or until the issue is deleted for good.

## Addresses

Every user can create a workspace and is its admin, so Flint does not let a webhook reach into the network of its server: the URL must use `https` and every address of its host must be public. Flint checks this when the webhook is added and again for each request, and connects only to the addresses it has checked.

To send webhooks into your own network, or without TLS, list the exact origins in `FLINT_WEBHOOK_PRIVATE_ORIGINS`, such as `http://automation.internal:8080`. Admins of every workspace can then send requests there.
