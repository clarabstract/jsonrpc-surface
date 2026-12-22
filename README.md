# jsonrpc-surface

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in one unattended session from a brief; no human has read the code. It has
> protocol tests and tests over HTTP against a real PostgreSQL 18, but treat
> it as unaudited: this is where the token check is enforced for JSON-RPC,
> and the first code a caller's text reaches. Details in
> [AI-DECLARATION.md](AI-DECLARATION.md).

The JSON-RPC 2.0 surface of a service: one method per operation of its
GraphQL schema, batches up to a cap, the token check before any body is read,
and a request body limit. It runs every operation through
[graphql-command-runner](../graphql-command-runner)'s `execute` with the
operation's generated response document, and verifies no tokens itself:
`authenticate` comes from [jwt-tenant-auth](../jwt-tenant-auth). Node's
built-in `http` only. It follows the
[JSON-RPC 2.0 specification](https://www.jsonrpc.org/specification).

## Mounting it

```ts
import { createJsonRpcSurface } from 'jsonrpc-surface';

const rpc = createJsonRpcSurface({
  runner,                                  // from createCommandRunner
  authenticate: tokenCheck.authenticate,   // from createTokenCheck
  maxRequestBodySize: 1024 * 1024,         // the default
  maxBatchSize: 20,                        // the default
  logger,                                  // { error, warn }; console by default; one that throws is ignored
});

// rpc.path is '/jsonrpc'. handle serves any request it is given, so mount it
// at that path exactly; in the host it is a mount:
mounts.push(rpc);
// And, as for every surface, the server's `checkContinue` goes to the router,
// so only the surface sends `100 Continue`, after the token check.
```

```ts
function createJsonRpcSurface(options: JsonRpcSurfaceOptions): JsonRpcSurface;

interface JsonRpcSurfaceOptions {
  runner: Pick<CommandRunner, 'service' | 'execute'>;
  authenticate: TokenCheck['authenticate'];
  maxRequestBodySize?: number;
  maxBatchSize?: number;
  logger?: Logger;
}

interface JsonRpcSurface {
  readonly path: string;                  // '/jsonrpc'
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}
```

It throws a `TypeError` naming every problem with the options.

## Methods and params

Each operation is a method named exactly after it (queries and mutations
alike). Params are named: an object of the operation's arguments, taken as
it is, explicit nulls included. No params means no arguments. The
`idempotencyKey` of a mutation the schema doesn't declare idempotent is an
ordinary param. Values use the framework's wire forms (IDs, dates,
date-times, decimals) as on every surface.

The result is the runner's `result`, sent unchanged: every field of the
operation's response shape in wire form, with each link to another entity as
that entity's bare ID (a list of links as a list of IDs).

```json
{"jsonrpc":"2.0","id":1,"method":"addNote","params":{"body":"hi","colour":"RED","folderId":"01..."}}
{"jsonrpc":"2.0","id":1,"result":{"note":{"id":"01...","body":"hi","colour":"RED","folder":"01...","alsoIn":[]},"errors":[]}}
```

A request is `POST /jsonrpc` with `Content-Type: application/json` (UTF-8)
and a bearer token. A call without an `id` is a notification: it runs and
gets no reply (a lone notification, or a batch of only notifications, gets
`204`).

## Errors

Codes are the `jsonrpc` column of the runner's outcome table, plus the
specification's own. Every error has `code` and `message`; a declared error
or not-found also has `data`, the payload itself (`{ errors: [{ __typename,
message, ...fields }] }`), so a caller branches on `__typename`.

| Outcome | Code |
|---|---|
| Body isn't valid UTF-8 JSON | -32700 |
| Not a valid call (not an object, `jsonrpc` not `"2.0"`, `method` not a string, `id` not a string, number or null, `params` present but not an object or array); an empty batch; a batch over the cap | -32600 |
| Unknown method | -32601 |
| A request the surface can't take (HTTP 405, 406, 415, 413); a `Tenant-Id` header that isn't an ID, or a request naming no tenant when the token marks no default and the token check can't choose one (HTTP 400); params by position, a param the operation doesn't take, or bad input (malformed value, missing argument, a handler's `badInput`) | -32602 |
| Not found: a well-formed ID that matches nothing, or a declared `NotFound` | -32004 |
| A declared error in the payload | -32009 |
| A role or scope not allowed, or a tenant the token doesn't list | -32003 |
| An unexpected failure | -32603, `Unexpected error.` and nothing else |
| No valid token | 401 |

An invalid call is answered with its `id` when that can be read, else
`null`. A notification that is itself invalid gets the -32600 reply (it
can't be known to be one); a valid notification that fails gets nothing.

**HTTP.** JSON-RPC results and errors are `200`. Refusals before the body is
read carry the HTTP status that names the reason and a JSON-RPC error body
with a null id (code -32602, bad input, for 405, 406, 415 and 413): the token check's (401 with `WWW-Authenticate: Bearer`; its
bad-input and tenant-not-named refusals are 400 with -32602, its not-allowed 403 with -32003; its failure 500), 405 with `Allow: POST`, 406 (an `Accept` that
rules out JSON), 415 (not `application/json`, a charset other than
UTF-8, a `Content-Encoding` other than `identity`, or a `Transfer-Encoding`
other than `chunked`: the body is never decompressed, so the size limit is on
the bytes that are parsed), 413. Every token check refusal, 401 included, has
a body of at most 1 KiB: a message that would make it longer gives way to a
fixed one. These carry `Connection: close` and the socket is closed once
the answer is written (`answerAndClose` from
[node-http-refusal](../node-http-refusal)), so nothing more is read. `100 Continue` is sent only after the token check
and every header check. Requests pipelined on one connection are taken in
turn. That order (turn, checks, refusal or `100 Continue`, then the body) is
node-http-refusal's `admitRequest`, called with the surface's checks. A token check that throws is logged by
jwt-tenant-auth's `callerOrRefusal`.

## Batches

- Up to `maxBatchSize` calls (20 by default; notifications count). Empty, or
  over the cap, the whole batch is refused with one -32600 error and no call
  runs.
- Calls run one after another in the order sent, never in parallel, each in
  its own transaction (the runner's). A failing call leaves the others'
  effects in place: a batch is not atomic.
- The replies come back in one array, in call order, without notifications'.

## Limits

Request body: 1 MiB by default. A stated length over it is refused (413)
before any is read; a chunked body is refused as soon as it crosses it;
exactly the limit is accepted. How long a body may take to arrive is the
host's `requestTimeout`. The work one request can start is bounded by the
batch cap, and runs one call at a time.

## Choices the plan left open

- The path is `/jsonrpc`. The surface doesn't look at the path: the host's
  router sends it only `/jsonrpc`, and answers any other path itself.
- The batch cap is an option, default 20; the plan gives no number.
- Calls in a batch run sequentially.
- Result and error shapes follow the REST surface: a declared error's `data`
  is the runner's `result` (the payload); a not-found entity's, which has no
  payload, is `{ errors }` with the runner's one `NotFound`. The message is the
  first declared error's.
- A token that lists several tenants and marks no default, when the request
  names none, is refused whole as bad input (400, -32602) before the body is
  read: a JSON-RPC call has nowhere but the `Tenant-Id` header to name its
  tenant. The surface never picks one for the caller, even when only one is
  offered, and doesn't send the token's tenants back.
- Unknown param names are refused as -32602 (as REST refuses unknown keys).
- The token check's refusals use the REST statuses (401/400/403/500) with the
  `jsonrpc` code in the body; the runner's table gives 401 as the code for
  unauthenticated.
- Which fields are links, and when a null is not found, is the runner's to
  say: the surface sends its `result` and `outcome` as they are. A null result
  is not found only when the operation's result is a nullable entity; any
  other null is a result of `null`.

## Shared with the other surfaces

The HTTP helpers (headers, path, media type, Accept, the bounded body read,
answering and closing, taking requests in turn) are node-http-refusal's; the
outcome codes are graphql-command-runner's `OUTCOME_CODES`. A failed
operation is logged by the runner (`logFailure`); the surface's `logger` only
gets failures outside an operation, and the token check's, through
jwt-tenant-auth's `callerOrRefusal`. Test
support (`cluster.ts`, `http.ts`, `memory-logger.ts`, fixtures) is still
copied from rest-surface's and graphql-command-runner's tests.

## Tests

```
npm install
npm test        # checks the sibling copies, builds, type-checks, runs every test
npm run test:unit
```

The database tests start one embedded PostgreSQL 18 cluster per run, give
each file its own database, and stop the cluster at the end. They need Node
24 or later for `--test-global-setup`. Siblings are installed as copies
(`.npmrc`); after rebuilding one, run `npm run refresh-siblings`.
