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
  };
}

export const requestDiagnostics: RequestHandler = (req, res, next) => {
  const started = Date.now();
  const requestId = randomUUID();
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
