import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GraphQLField } from 'graphql';
import { OUTCOME_CODES, type CommandRunner, type ExecuteResult, type OperationDescription } from 'graphql-command-runner';
import { callerOrRefusal, type Caller, type FailureLogger, type TokenCheck } from 'jwt-tenant-auth';
import {
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  admitRequest,
  answerAndClose,
  answerMediaType,
  headersOf,
  isBodySizeLimit,
  requestPath,
  utf8MediaType,
  type Refusal,
} from 'node-http-refusal';

/** The one path the surface answers. */
export const JSON_RPC_PATH = '/jsonrpc';
export const DEFAULT_MAX_BATCH_SIZE = 20;

/** The message every unexpected failure gets, and nothing else. */
export const MASKED_MESSAGE = 'Unexpected error.';

/** The token check's `authenticate`, from jwt-tenant-auth. The surface verifies no tokens itself. */
export type Authenticate = TokenCheck['authenticate'];

/** What the surface needs of the command runner. */
export type Runner = Pick<CommandRunner, 'service' | 'execute'>;

/** Where the surface logs its own failures. One that throws is ignored. */
export type Logger = FailureLogger;

export interface JsonRpcSurfaceOptions {
  runner: Runner;
  authenticate: Authenticate;
  /** The largest request body accepted, in bytes. 1 MiB by default. */
  maxRequestBodySize?: number;
  /** The most calls a batch may hold. 20 by default. */
  maxBatchSize?: number;
  logger?: Logger;
}

export interface JsonRpcSurface {
  /** The one path the surface answers: `/jsonrpc`. */
  readonly path: string;
  /** The request listener for `path`, for both `request` and `checkContinue`. It serves any request it is given: mount it at `path` exactly. */
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}

interface Method {
  info: OperationDescription;
  /** Every argument it takes, `idempotencyKey` included where the served schema adds it. */
  argumentNames: ReadonlySet<string>;
}

type Id = string | number | null;
interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}
type Reply = { jsonrpc: '2.0'; id: Id } & ({ result: unknown } | { error: RpcError });

// The JSON-RPC 2.0 specification's own codes.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
// A request the surface can't take at all (method, media type, Accept, size) is bad input, as the outcome table has it.
const BAD_INPUT = OUTCOME_CODES.badInput.jsonrpc;
const INTERNAL_ERROR = OUTCOME_CODES.internal.jsonrpc;


/**
 * The JSON-RPC 2.0 surface: one method per operation. Throws a TypeError
 * naming every problem with the options.
 */
export function createJsonRpcSurface(options: JsonRpcSurfaceOptions): JsonRpcSurface {
  const problems: string[] = [];
  const runner = options?.runner;
  if (!runner?.service?.schema || !Array.isArray(runner.service.operations) || typeof runner.execute !== 'function') {
    problems.push('runner must be a command runner, with its service and execute');
  }
  if (typeof options?.authenticate !== 'function') problems.push('authenticate must be a function');
  const limit = options?.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!isBodySizeLimit(limit)) problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  const batchCap = options?.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
  if (!Number.isSafeInteger(batchCap) || batchCap < 1) problems.push('maxBatchSize must be a whole number of calls, at least 1');
  if (problems.length) throw new TypeError(`The JSON-RPC surface can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  const { authenticate } = options;
  const logger = neverThrowing(options.logger ?? console);
  const methods = new Map<string, Method>();
  const { schema } = runner.service;
  for (const info of runner.service.operations) {
    const root = info.kind === 'query' ? schema.getQueryType() : schema.getMutationType();
    const field = root?.getFields()[info.name] as GraphQLField<unknown, unknown> | undefined;
    if (!field) throw new TypeError(`The JSON-RPC surface can't start: the schema has no ${info.kind} ${info.name}`);
    methods.set(info.name, { info, argumentNames: new Set(field.args.map((arg) => arg.name)) });
  }

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let caller!: Caller;
    // Every check the headers allow, the token check first; then the body, up to the limit.
    const body = await admitRequest(req, res, {
      async check() {
        const checked = await checkToken(req);
        if ('status' in checked) return checked;
        caller = checked.caller;
        if (req.method !== 'POST') return refusal(405, BAD_INPUT, 'JSON-RPC calls are sent with POST.', { allow: 'POST' });
        if (!answerMediaType(req.headers.accept, ['application/json'])) return refusal(406, BAD_INPUT, 'The answer is application/json, which the Accept header rules out.');
        if (utf8MediaType(req.headers['content-type']) !== 'application/json') return refusal(415, BAD_INPUT, 'Send the request as application/json, in UTF-8.');
        // The body is never decompressed, so the size limit is on the bytes the handler sees; a compressed body is refused whole.
        if (!isIdentityEncoding(req.headers['content-encoding']) || !isPlainTransfer(req.headers['transfer-encoding'])) {
          return refusal(415, BAD_INPUT, 'Send the request body uncompressed.');
        }
        return undefined;
      },
      maxBodySize: limit,
      tooLarge: () => refusal(413, BAD_INPUT, 'The request body is too large.'),
      // The generic answer a failure outside an operation gets.
      failure: refusal(500, INTERNAL_ERROR, MASKED_MESSAGE),
    }).catch((error: unknown) => {
      // admitRequest has answered with `failure` and closed: only the log is left.
      logger.error('the JSON-RPC surface failed', { method: req.method, path: requestPath(req.url), error: errorDetails(error) });
      return undefined;
    });
    if (body === undefined) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    } catch {
      return send(res, 200, errorReply(null, PARSE_ERROR, 'The request body is not valid UTF-8 JSON.'));
    }

    if (!Array.isArray(parsed)) {
      const reply = await runCall(parsed, caller);
      return reply ? send(res, 200, reply) : send(res, 204);
    }
    if (parsed.length === 0) return send(res, 200, errorReply(null, INVALID_REQUEST, 'A batch must hold at least one call.'));
    if (parsed.length > batchCap) return send(res, 200, errorReply(null, INVALID_REQUEST, `A batch holds at most ${batchCap} calls.`));
    // One after another, in the order sent: one request never runs calls in parallel.
    const replies: Reply[] = [];
    for (const item of parsed) {
      const reply = await runCall(item, caller);
      if (reply) replies.push(reply);
    }
    return replies.length === 0 ? send(res, 204) : send(res, 200, replies);
  }

  /** The caller, or the refusal to answer with. */
  async function checkToken(req: IncomingMessage): Promise<{ caller: Caller } | Refusal> {
    const result = await callerOrRefusal(() => authenticate(headersOf(req)), logger, { method: req.method, path: requestPath(req.url) });
    if (result.ok) return { caller: result.caller };
    switch (result.outcome) {
      case 'unauthenticated':
        return unauthenticatedRefusal(result.message);
      case 'notAllowed':
        return smallRefusal(OUTCOME_CODES.notAllowed.rest, OUTCOME_CODES.notAllowed.jsonrpc, result.message, 'The token does not allow this tenant.');
      // A call can't name its tenant anywhere but the Tenant-Id header, so a token that
      // lists several tenants and marks no default is bad input here. No tenant is
      // ever picked for the caller, even when only one is offered.
      case 'badInput':
      case 'tenantNotNamed':
        return smallRefusal(OUTCOME_CODES.badInput.rest, BAD_INPUT, result.message, 'Name the tenant with the Tenant-Id header.');
      default:
        return refusal(500, INTERNAL_ERROR, MASKED_MESSAGE);
    }
  }

  /** The reply to one call, or undefined for a notification. */
  async function runCall(item: unknown, caller: Caller): Promise<Reply | undefined> {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return errorReply(null, INVALID_REQUEST, 'A call must be a JSON object.');
    const call = item as Record<string, unknown>;
    const hasId = Object.hasOwn(call, 'id');
    const id = call['id'];
    const idOk = !hasId || id === null || typeof id === 'string' || typeof id === 'number';
    const replyId: Id = hasId && idOk ? (id as Id) : null;
    const params = call['params'];
    if (call['jsonrpc'] !== '2.0' || typeof call['method'] !== 'string' || !idOk || (params !== undefined && (params === null || typeof params !== 'object'))) {
      return errorReply(replyId, INVALID_REQUEST, 'Not a valid JSON-RPC 2.0 call.');
    }
    // From here the call is well formed: without an id it is a notification, which runs and gets no reply.
    let reply: Reply;
    try {
      reply = await execute(call['method'], params, replyId, caller);
    } catch (error) {
      logger.error('the JSON-RPC surface failed to run a call', { method: call['method'].slice(0, 64), error: errorDetails(error) });
      reply = errorReply(replyId, INTERNAL_ERROR, MASKED_MESSAGE);
    }
    return hasId ? reply : undefined;
  }

  async function execute(name: string, params: unknown, id: Id, caller: Caller): Promise<Reply> {
    const method = methods.get(name);
    if (!method) return errorReply(id, METHOD_NOT_FOUND, 'No operation has that name.');
    if (Array.isArray(params)) return errorReply(id, INVALID_PARAMS, 'Params are given by name, as an object.');
    const variables = (params ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(variables)) {
      if (!method.argumentNames.has(key)) return errorReply(id, INVALID_PARAMS, `${JSON.stringify(key.slice(0, 64))} is not an argument this operation takes.`);
    }

    const result = await runner.execute({ document: method.info.responseDocument, variables, operationName: method.info.name, caller });
    return replyTo(id, result);
  }

  /** A call's reply, from how it ended: the runner's `result` unchanged, or the outcome's code. */
  function replyTo(id: Id, result: ExecuteResult): Reply {
    switch (result.outcome) {
      case 'ok':
        return { jsonrpc: '2.0', id, result: result.result };
      case 'notFound':
      case 'declaredError': {
        // The payload itself, so a caller branches on __typename; a not-found entity has no payload, only its NotFound.
        const data = result.result ?? { errors: result.errors };
        return errorReply(id, OUTCOME_CODES[result.outcome].jsonrpc, result.errors[0].message, data);
      }
      case 'badInput':
      case 'missingScope':
      case 'notAllowed':
        return errorReply(id, OUTCOME_CODES[result.outcome].jsonrpc, result.message);
      default:
        return errorReply(id, INTERNAL_ERROR, MASKED_MESSAGE);
    }
  }

  return {
    path: JSON_RPC_PATH,
    async handle(req, res) {
      try {
        await serve(req, res);
      } catch (error) {
        logger.error('the JSON-RPC surface failed', { method: req.method, path: requestPath(req.url), error: errorDetails(error) });
        if (res.headersSent || res.writableEnded) res.destroy();
        else {
          const { status, headers, body } = refusal(500, INTERNAL_ERROR, MASKED_MESSAGE);
          answerAndClose(req, res, status, headers, body);
        }
      }
    },
  };
}

/** The largest body a refusal by the token check may have, in bytes. */
export const MAX_UNAUTHENTICATED_BODY_SIZE = 1024;
const UNAUTHENTICATED_MESSAGE = 'A valid bearer token is required.';

/** The 401 refusal, at most MAX_UNAUTHENTICATED_BODY_SIZE bytes. */
function unauthenticatedRefusal(message: unknown): Refusal {
  return smallRefusal(401, OUTCOME_CODES.unauthenticated.jsonrpc, message, UNAUTHENTICATED_MESSAGE, { 'www-authenticate': 'Bearer' });
}

/**
 * A token check refusal whose body is at most MAX_UNAUTHENTICATED_BODY_SIZE
 * bytes: a message that isn't a string, or would make it longer, gives way to
 * the fixed one. The token check may not have verified the token yet.
 */
function smallRefusal(status: number, code: number, message: unknown, fixed: string, headers: Record<string, string> = {}): Refusal {
  const answer = refusal(status, code, typeof message === 'string' ? message : fixed, headers);
  return Buffer.byteLength(answer.body ?? '') <= MAX_UNAUTHENTICATED_BODY_SIZE ? answer : refusal(status, code, fixed, headers);
}

/** Whether a Transfer-Encoding header names no coding but `chunked`: Node hands over a gzip transfer coding still compressed. */
function isPlainTransfer(header: string | undefined): boolean {
  if (header === undefined) return true;
  return header.split(',').every((coding) => coding.trim().toLowerCase() === 'chunked');
}

/** Whether a Content-Encoding header says the body is sent as it is: absent, empty, or only `identity`. */
function isIdentityEncoding(header: string | undefined): boolean {
  if (header === undefined) return true;
  return header.split(',').every((coding) => {
    const c = coding.trim().toLowerCase();
    return c === '' || c === 'identity';
  });
}

/** A logger that never throws, whatever the one given does. */
function neverThrowing(logger: Logger): Logger {
  return {
    error(message, details) {
      try {
        logger.error(message, details);
      } catch {}
    },
    warn(message, details) {
      try {
        logger.warn(message, details);
      } catch {}
    },
  };
}

/** What is logged of an error: its class, message, code and stack, and its causes, at most five deep. */
function errorDetails(error: unknown, depth = 0): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error };
  const details: Record<string, unknown> = { name: error.name, message: error.message, stack: error.stack };
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') details['code'] = code;
  if (error.cause !== undefined && depth < 5) details['cause'] = errorDetails(error.cause, depth + 1);
  return details;
}

function errorReply(id: Id, code: number, message: string, data?: unknown): Reply {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

const JSON_TYPE = { 'content-type': 'application/json; charset=utf-8' };

/** Writes the reply or batch of replies; no reply at all (only notifications) is 204. */
function send(res: ServerResponse, status: number, reply?: Reply | Reply[]): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  if (reply === undefined) {
    res.writeHead(status, { 'content-length': '0' });
    res.end();
    return;
  }
  const body = JSON.stringify(reply);
  res.writeHead(status, { ...JSON_TYPE, 'content-length': String(Buffer.byteLength(body)) });
  res.end(body);
}

/** The answer that refuses a request whose body hasn't been read. */
function refusal(status: number, code: number, message: string, headers: Record<string, string> = {}): Refusal {
  return { status, headers: { ...JSON_TYPE, ...headers }, body: JSON.stringify(errorReply(null, code, message)) };
}
