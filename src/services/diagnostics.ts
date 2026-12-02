import axios, { type AxiosInstance } from "axios";
import type { RequestHandler } from "express";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

type Details = Record<string, string | number | boolean | null>;
const context = new AsyncLocalStorage<{ requestId: string }>();

export function diagnostic(event: string, details: Details) {
  console.log(JSON.stringify({ event, requestId: context.getStore()?.requestId ?? null, ...details }));
}

const networkCodes = new Set([
  "ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND",
  "EAI_AGAIN", "ERR_NETWORK", "ERR_BAD_REQUEST", "ERR_BAD_RESPONSE",
]);

const safeBrokerWords = new Set([
  "a", "account", "actid", "allowed", "amount", "and", "api", "band", "be", "below", "belongs", "broker",
  "buy", "cannot", "check", "contract", "denied", "different", "disabled", "distance", "enabled", "exchange",
  "exch", "expired", "field", "for", "fund", "funds", "greater", "in", "input", "insufficient",
  "instrument", "invalid", "is", "key", "less", "lifecycle", "limit", "lmt", "lot", "margin", "missing",
  "must", "not", "of", "or", "order", "permitted", "prc", "prctyp", "prd", "price", "product",
  "position", "protection", "qty", "quantity", "rejected", "required", "sell", "session", "size", "sl", "stop", "symbol",
  "than", "the", "tick", "to", "trading", "trigger", "trgprc", "tsym", "type", "uid", "value",
]);

const brokerFields = ["uid", "actid", "exch", "tsym", "qty", "prc", "prctyp", "prd", "trgprc"];

function safeBrokerMessage(message: string): string | null {
  if (!message || message.length > 500 || !/^[a-zA-Z _.,:;/-]+$/.test(message)) return null;
  const words = message.match(/[a-zA-Z]+/g);
  return words?.length && words.every(word => safeBrokerWords.has(word.toLowerCase())) ? message : null;
}

export function errorDetails(error: unknown): Details {
  const value = error && typeof error === "object" ? error as {
    code?: unknown; response?: { status?: unknown; data?: unknown };
  } : {};
  const data = value.response?.data;
  const body = data && typeof data === "object" ? data as { stat?: unknown; emsg?: unknown } : {};
  const message = typeof body.emsg === "string" ? body.emsg : "";
  const category = /timeout|timed out/i.test(message) ? "timeout" :
    /margin|funds|balance/i.test(message) ? "funds_or_margin" :
      /invalid/i.test(message) ? "invalid_request" :
        /\b(session|token|authentication|unauthorized)\b/i.test(message) ? "authentication" :
          /reject|denied|not allowed|not permitted/i.test(message) ? "rejected" :
            message ? "other" : null;
  const reason = /trigger/i.test(message) ? "trigger" :
    /price|tick|band/i.test(message) ? "price" :
      /quantity|lot size/i.test(message) ? "quantity" :
        /margin|funds|balance/i.test(message) ? "funds_or_margin" :
          /session|token|authentication/i.test(message) ? "authentication" :
            /symbol|instrument|contract/i.test(message) ? "instrument" : null;
  return {
    errorCode: typeof value.code === "string" && networkCodes.has(value.code) ? value.code : null,
    httpStatus: typeof value.response?.status === "number" ? value.response.status : null,
    responseShape: Array.isArray(data) ? "array" : data === null ? "null" :
      typeof data === "object" ? "object" : typeof data === "undefined" ? "missing" : typeof data,
    brokerStatusShape: body.stat === "Ok" || body.stat === "Not_Ok" ? "recognized" :
      body.stat === undefined ? "missing" : "unrecognized",
    brokerStatus: body.stat === "Ok" || body.stat === "Not_Ok" ? body.stat : null,
    brokerMessageCategory: category,
    brokerMessageSubject: reason,
    brokerMessageFields: brokerFields.filter(field =>
      new RegExp(`\\b${field}\\b`, "i").test(message)).join(",") || null,
    brokerMessage: safeBrokerMessage(message),
  };
}

export const requestDiagnostics: RequestHandler = (req, res, next) => {
  const started = Date.now();
  const requestId = randomUUID();
  let responseMessage: string | null = null;
  let responseError: string | null = null;
  const json = res.json;
  res.json = function (body) {
    if (res.statusCode >= 400 && body && typeof body === "object" && !Array.isArray(body)) {
      if (typeof body.message === "string") responseMessage = safeBrokerMessage(body.message);
      if (typeof body.error === "string") responseError = safeBrokerMessage(body.error);
    }
    return json.call(this, body);
  };
  // Only application-owned route templates are logged; URLs can contain credentials.
  const prefix = /^\/(flattrade|shoonya|virtual)(?:\/|$)/i.exec(req.path)?.[1]?.toLowerCase() ?? "system";
  let logged = false;
  const finish = (completed: boolean) => {
    if (logged) return;
    logged = true;
    diagnostic("api_request", {
      requestId,
      method: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(req.method) ? req.method : "OTHER",
      area: prefix,
      route: typeof req.route?.path === "string" ? req.route.path : "unmatched",
      status: res.statusCode,
      durationMs: Date.now() - started,
      completed,
      responseMessage,
      responseError,
    });
  };
  res.once("finish", () => finish(true));
  res.once("close", () => finish(false));
  context.run({ requestId }, next);
};

const brokerEndpoints = new Set([
  "PlaceOrder", "ModifyOrder", "CancelOrder", "PositionBook", "OrderBook", "TradeBook",
  "GetSecurityInfo", "GetQuotes", "Limits", "OptionGreek",
]);

export function installOutboundDiagnostics(client: AxiosInstance = axios) {
  const started = new WeakMap<object, number>();
  const endpoint = (url: unknown) => {
    if (typeof url !== "string") return "other";
    try {
      const parsed = new URL(url);
      if (parsed.hostname !== "piconnect.flattrade.in") return "other";
      const name = parsed.pathname.split("/").pop();
      return brokerEndpoints.has(name) ? name : "other";
    } catch { return "other"; }
  };
  const destination = (url: unknown) => {
    if (typeof url !== "string") return "other";
    try {
      const host = new URL(url).hostname;
      return host === "piconnect.flattrade.in" ? "flattrade_api" :
        host === "authapi.flattrade.in" ? "flattrade_auth" :
          host === "api.shoonya.com" ? "shoonya_api" : "other";
    } catch { return "other"; }
  };
  const method = (value: unknown) =>
    typeof value === "string" && ["get", "post", "put", "patch", "delete", "head"].includes(value.toLowerCase())
      ? value.toUpperCase() : "OTHER";
  const requestId = client.interceptors.request.use(config => {
    started.set(config, Date.now());
    return config;
  });
  const responseId = client.interceptors.response.use(response => {
    diagnostic("api_outbound", {
      destination: destination(response.config.url),
      endpoint: endpoint(response.config.url),
      method: method(response.config.method),
      status: response.status,
      responseRows: Array.isArray(response.data) ? response.data.length : null,
      durationMs: Date.now() - (started.get(response.config) ?? Date.now()),
      ...errorDetails({ response: { status: response.status, data: response.data } }),
    });
    return response;
  }, error => {
    diagnostic("api_outbound", {
      destination: destination(error?.config?.url),
      endpoint: endpoint(error?.config?.url),
      method: method(error?.config?.method),
      status: "failed",
      durationMs: error?.config && started.has(error.config) ? Date.now() - started.get(error.config) : null,
      ...errorDetails(error),
    });
    return Promise.reject(error);
  });
  return () => {
    client.interceptors.request.eject(requestId);
    client.interceptors.response.eject(responseId);
  };
}
