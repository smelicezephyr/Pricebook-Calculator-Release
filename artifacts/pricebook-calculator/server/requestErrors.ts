/**
 * The last error handler. Error messages, stacks and request bodies are never logged or returned: parser
 * and database errors quote what was submitted (tokens, addresses, credentials). Only fixed messages,
 * bounded codes and a random reference leave this file.
 */
import { randomUUID } from "node:crypto";
import type { ErrorRequestHandler } from "express";

const BODY_ERRORS: Record<string, [number, string, string]> = {
  "entity.parse.failed": [400, "invalid_json", "The request body is not valid JSON."],
  "entity.too.large": [413, "payload_too_large", "The request is too large."],
  "parameters.too.many": [413, "payload_too_large", "The request has too many parameters."],
  "encoding.unsupported": [415, "unsupported_encoding", "The request encoding is not supported."],
  "charset.unsupported": [415, "unsupported_charset", "The request character set is not supported."],
  "request.aborted": [400, "request_aborted", "The request was interrupted."],
  "request.size.invalid": [400, "invalid_request_size", "The request size did not match its declared length."],
  "entity.verify.failed": [403, "request_rejected", "The request was rejected."],
};

const bounded = (value: unknown, pattern: RegExp) => (typeof value === "string" && pattern.test(value) ? value : undefined);

export const requestErrorHandler: ErrorRequestHandler = (err: any, req, res, _next) => {
  const known = typeof err?.type === "string" && Object.hasOwn(BODY_ERRORS, err.type) ? BODY_ERRORS[err.type] : undefined;
  const declared = Number(err?.status ?? err?.statusCode);
  const status = known?.[0] ?? (Number.isInteger(declared) && declared >= 400 && declared <= 599 ? declared : 500);
  const code = known?.[1] ?? (status < 500 ? "request_failed" : "internal_error");
  const message = known?.[2] ?? (status < 500 ? "The request could not be processed." : "Internal Server Error");
  const reference = randomUUID();
  const detail = [
    `ref=${reference}`,
    `status=${status}`,
    `code=${code}`,
    `method=${bounded(req.method, /^[A-Z]{1,10}$/) ?? "?"}`,
    // The declared route pattern, never the requested URL.
    `route=${typeof req.route?.path === "string" ? req.route.path : "-"}`,
    `error=${bounded(err?.name, /^[A-Za-z]{1,60}$/) ?? "Error"}`,
    `errorCode=${bounded(err?.code, /^[A-Z0-9_]{1,40}$/) ?? "-"}`,
  ].join(" ");
  console.error(`[RequestError] ${detail}`);
  // Passing the error on would make Express print its stack.
  if (res.headersSent) return void res.destroy();
  res.status(status).json({ code, message, reference });
};
