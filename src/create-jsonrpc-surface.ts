import type { IncomingMessage, ServerResponse } from 'node:http';
import { parse, type DocumentNode, type GraphQLField } from 'graphql';
import { MASKED_MESSAGE, outcomeCode, outcomeOf, type CommandRunner, type Logger } from 'graphql-command-runner';
import { closeConnectionAfterAnswer, logAuthenticateFailure, takeRequestInTurn } from 'graphql-surface';
import type { AuthenticateResult, Caller, RequestHeaders } from 'jwt-tenant-auth';
import { EXPECTS_CONTINUE, TOO_LARGE, acceptsJson, errorDetails, headersOf, mediaType, readBody, requestPath } from './http.ts';
import { responseShape, toBody, type Shape } from './response-shape.ts';

/** The one path the surface answers. */
export const JSON_RPC_PATH = '/jsonrpc';
export const DEFAULT_MAX_REQUEST_BODY_SIZE = 1024 * 1024;
export const DEFAULT_MAX_BATCH_SIZE = 20;

/** The token check's `authenticate`, from jwt-tenant-auth. The surface verifies no tokens itself. */
export type Authenticate = (headers: RequestHeaders) => Promise<AuthenticateResult>;

/** What the surface needs of the command runner. */
export type Runner = Pick<CommandRunner, 'schema' | 'operations' | 'execute'>;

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
  /** Every path the surface answers: `/jsonrpc`. */
  readonly paths: readonly string[];
  /** The request listener for any of `paths`, for both `request` and `checkContinue`. */
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}

interface Method {
  field: GraphQLField<unknown, unknown>;
  document: DocumentNode;
  shape: Shape;
  name: string;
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
const BAD_INPUT = outcomeCode('badInput', 'jsonrpc') as number;
const INTERNAL_ERROR = -32603;

const REFUSED = new Set(['unauthenticated', 'badInput', 'notAllowed']);

const consoleLogger: Logger = {
  error: (message, details) => console.error(message, details ?? ''),
  warn: (message, details) => console.warn(message, details ?? ''),
};

/**
 * The JSON-RPC 2.0 surface: one method per operation. Throws a TypeError
 * naming every problem with the options.
 */
export function createJsonRpcSurface(options: JsonRpcSurfaceOptions): JsonRpcSurface {
  const problems: string[] = [];
  const runner = options?.runner;
  if (!runner?.schema || !Array.isArray(runner.operations) || typeof runner.execute !== 'function') {
    problems.push('runner must be a command runner with a schema, operations and execute');
  }
  if (typeof options?.authenticate !== 'function') problems.push('authenticate must be a function');
  const limit = options?.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!Number.isSafeInteger(limit) || limit < 1) problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  const batchCap = options?.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
  if (!Number.isSafeInteger(batchCap) || batchCap < 1) problems.push('maxBatchSize must be a whole number of calls, at least 1');
  if (problems.length) throw new TypeError(`The JSON-RPC surface can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  const { authenticate } = options;
  const logger = options.logger ?? consoleLogger;
  const methods = new Map<string, Method>();
  for (const info of runner.operations) {
    const root = info.kind === 'query' ? runner.schema.getQueryType() : runner.schema.getMutationType();
    const field = root?.getFields()[info.name] as GraphQLField<unknown, unknown> | undefined;
    if (!field) throw new TypeError(`The JSON-RPC surface can't start: the schema has no ${info.kind} ${info.name}`);
    methods.set(info.name, { name: info.name, field, shape: responseShape(runner.schema, info.responseDocument), document: parse(info.responseDocument) });
  }

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The token check comes first: before the method, media type or any body is looked at.
    const caller = await checkToken(req, res);
    if (!caller) return;
    if (requestPath(req.url) !== JSON_RPC_PATH) return refuse(req, res, 404, INVALID_REQUEST, 'Nothing is served at that path.');
    if (req.method !== 'POST') return refuse(req, res, 405, BAD_INPUT, 'JSON-RPC calls are sent with POST.', { allow: 'POST' });
    if (!acceptsJson(req.headers.accept)) return refuse(req, res, 406, BAD_INPUT, 'The answer is application/json, which the Accept header rules out.');
    if (mediaType(req.headers['content-type']) !== 'application/json') {
      return refuse(req, res, 415, BAD_INPUT, 'Send the request as application/json, in UTF-8.');
    }
    if (Number(req.headers['content-length']) > limit) return refuse(req, res, 413, BAD_INPUT, 'The request body is too large.');
    // Every check the headers allow has passed, the token check first.
    if (req.httpVersion === '1.1' && EXPECTS_CONTINUE.test(req.headers.expect ?? '')) res.writeContinue();
    let body: Buffer | typeof TOO_LARGE;
    try {
      body = await readBody(req, limit);
    } catch {
      // The client went away mid-body: nobody to answer.
      res.destroy();
      return;
    }
    if (body === TOO_LARGE) return refuse(req, res, 413, BAD_INPUT, 'The request body is too large.');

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

  /** The caller, or undefined once a refusal has been answered. */
  async function checkToken(req: IncomingMessage, res: ServerResponse): Promise<Caller | undefined> {
    let result: AuthenticateResult;
    try {
      result = await authenticate(headersOf(req));
    } catch (error) {
      logAuthenticateFailure(logger, error, { method: req.method, path: requestPath(req.url) });
      refuse(req, res, 500, INTERNAL_ERROR, MASKED_MESSAGE);
      return undefined;
    }
    if (result?.ok === true && result.caller !== null && typeof result.caller === 'object') return result.caller;
    if (result?.ok === false && REFUSED.has(result.outcome) && typeof result.message === 'string') {
      const status = outcomeCode(result.outcome, 'rest') as number;
      const code = outcomeCode(result.outcome, 'jsonrpc') as number;
      refuse(req, res, status, code, result.message, status === 401 ? { 'www-authenticate': 'Bearer' } : {});
      return undefined;
    }
    logger.error('authenticate returned something that is neither a caller nor a refusal');
    refuse(req, res, 500, INTERNAL_ERROR, MASKED_MESSAGE);
    return undefined;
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
    const names = new Set(method.field.args.map((arg) => arg.name));
    for (const key of Object.keys(variables)) {
      if (!names.has(key)) return errorReply(id, INVALID_PARAMS, `${JSON.stringify(key.slice(0, 64))} is not an argument this operation takes.`);
    }

    const result = await runner.execute({ document: method.document, variables, operationName: method.name, caller });
    const outcome = outcomeOf(result, method.name);
    const payload = result.data?.[method.name];
    if (outcome === undefined) return { jsonrpc: '2.0', id, result: toBody(method.shape, payload) };
    const code = outcomeCode(outcome, 'jsonrpc') as number;
    if (result.errors?.length) return errorReply(id, code, result.errors[0]!.message);
    if (outcome === 'notFound' && payload === null) {
      const data = { errors: [{ __typename: 'NotFound', message: 'Nothing in this tenant has that ID.' }] };
      return errorReply(id, code, 'Nothing in this tenant has that ID.', data);
    }
    if (outcome === 'notFound' || outcome === 'declaredError') {
      const data = toBody(method.shape, payload) as { errors?: { message?: string }[] };
      return errorReply(id, code, data.errors?.[0]?.message ?? 'The operation declared an error.', data);
    }
    return errorReply(id, INTERNAL_ERROR, MASKED_MESSAGE);
  }

  return {
    paths: [JSON_RPC_PATH],
    handle(req, res) {
      return takeRequestInTurn(req, res, async () => {
        try {
          await serve(req, res);
        } catch (error) {
          logger.error('the JSON-RPC surface failed', { method: req.method, path: requestPath(req.url), error: errorDetails(error) });
          if (res.headersSent || res.writableEnded) res.destroy();
          else refuse(req, res, 500, INTERNAL_ERROR, MASKED_MESSAGE);
        }
      });
    },
  };
}

function errorReply(id: Id, code: number, message: string, data?: unknown): Reply {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

/** Writes the reply or batch of replies; no reply at all (only notifications) is 204. */
function send(res: ServerResponse, status: number, reply?: Reply | Reply[], headers: Record<string, string> = {}): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  if (reply === undefined) {
    res.writeHead(status, { ...headers, 'content-length': '0' });
    res.end();
    return;
  }
  const body = JSON.stringify(reply);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers, 'content-length': String(Buffer.byteLength(body)) });
  res.end(body);
}

/**
 * Refuses a request whose body hasn't been read: answers, then destroys the
 * connection once the answer is written, so nothing more of it is read.
 */
function refuse(req: IncomingMessage, res: ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}): void {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    res.destroy();
    return;
  }
  closeConnectionAfterAnswer(req, res);
  send(res, status, errorReply(null, code, message), { ...headers, connection: 'close' });
}
