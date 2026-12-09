import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import axios from "axios";
import { diagnostic, errorDetails } from "./diagnostics.js";
import { encodeSymbol, orderPayload } from "./flattradeOrderPayload.js";
import type { BrokerSession } from "../types/domain.js";
import {
  createBrokerStopStore, stopError,
  type BrokerStopRow, type BrokerStopSpec, type StopEdit, type StopOrderObservation, type StopTerminal,
} from "../stores/brokerStopStore.js";

export type { BrokerStopRow, BrokerStopSpec, StopOrderObservation, StopTerminal };
type Action = "PlaceOrder" | "ModifyOrder" | "CancelOrder";
type Request = (action: Action, fields: Record<string, string>, session: BrokerSession) => Promise<unknown>;
type TerminalHandler = (row: BrokerStopRow, order: StopTerminal) => void;
const requestBroker: Request = async (action, fields, session) => {
  const payload = orderPayload({
    ...fields, ...(fields.tsym !== undefined && { tsym: encodeSymbol(fields.tsym) }),
  }, session.usersession);
  const response = await axios.post(`https://piconnect.flattrade.in/PiConnectAPI/${action}`, payload, {
    headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10_000, maxRedirects: 0,
  });
  return response.data;
};
const tag = () => `sf${randomBytes(8).toString("hex")}`;
const sign = (row: BrokerStopSpec) => row.side === "long" ? 1 : -1;
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;
const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && value.trim() === value;
const statusOf = (order: StopOrderObservation) => order.status.toUpperCase().trim().replace(/[\s-]+/g, "_");
const finalStates = new Set(["COMPLETE", "COMPLETED", "FILLED", "CANCELED", "CANCELLED", "REJECTED"]);
const filledStates = new Set(["COMPLETE", "COMPLETED", "FILLED"]);
const workingStates = new Set(["OPEN", "PARTIAL", "PARTIALLY_FILLED"]);
const FRESH_MS = 15_000;
const paise = (value: number) => Math.round(value * 100);
const exactPaise = (value: number) => positive(value) && Number.isSafeInteger(paise(value)) &&
  Math.abs(value * 100 - paise(value)) < 0.000001;

export function isDefiniteBrokerRejection(response) {
  return response?.stat === "Not_Ok" && text(response.emsg) && !response.norenordno && !response.result &&
    /\b(reject(?:ed|ion)?|invalid|denied|insufficient|not allowed|not found|not permitted|not enabled)\b/i.test(response.emsg) &&
    !/\b(timed?\s*out|timeout|network|connection|internal|gateway|unavailable)\b/i.test(response.emsg);
}

function stopLimit(row: BrokerStopSpec & { tick: number }) {
  const unit = paise(row.tick);
  if (row.limit != null) {
    if (!exactPaise(row.limit) || paise(row.limit) % unit !== 0 || sign(row) * (row.trigger - row.limit) < 0) {
      throw stopError(400, "Stop limit must be positive, tick aligned and on the correct side of the trigger");
    }
    return row.limit;
  }
  const raw = paise(row.trigger) - sign(row) * 100;
  const tickCount = row.side === "long" ? Math.floor(raw / unit) : Math.ceil(raw / unit);
  if (tickCount <= 0) throw stopError(400, "A positive tick-aligned stop limit one rupee beyond the trigger is required");
  return tickCount * unit / 100;
}

export function validateBrokerStop(row: BrokerStopSpec & { tick: number }) {
  if (!["NFO", "BFO"].includes(row.exchange) || !text(row.symbol) || !["I", "M"].includes(row.product) ||
      !text(row.lifecycle) || (row.lotId !== null && !text(row.lotId)) ||
      (row.groupId != null && (!text(row.groupId) || row.lotId === null)) ||
      !new RegExp(`^${row.exchange}\\|\\d+$`).test(row.instrument) ||
      !["long", "short"].includes(row.side) || !Number.isSafeInteger(row.quantity) || row.quantity <= 0) {
    throw stopError(400, "Invalid broker stop identity, lifecycle, side or quantity");
  }
  if (!exactPaise(row.tick) || paise(row.tick) < 1 ||
      ![row.trigger, ...[row.target, row.step].filter(n => n !== null)]
        .every(n => exactPaise(n) && paise(n) % paise(row.tick) === 0) ||
      (row.target !== null && sign(row) * (row.target - row.trigger) <= 0) ||
      (row.step !== null && row.target === null)) {
    throw stopError(400, "Broker stop prices and step must be positive, tick aligned and correctly ordered");
  }
  stopLimit(row);
}

function exitPrice(row: BrokerStopRow, ltp: number) {
  if (!positive(ltp)) throw stopError(400, "A positive live price is required for exit");
  const ticks = ltp * (100 - sign(row) * 2) / paise(row.tick);
  const count = row.side === "long" ? Math.floor(ticks + 1e-10) : Math.ceil(ticks - 1e-10);
  const price = Math.max(1, count) * paise(row.tick) / 100;
  if (!exactPaise(price)) throw stopError(400, "Invalid marketable limit price");
  return price;
}

function orderFields(row: BrokerStopRow, place: boolean, quantity: number, price: number, trigger?: number) {
  const fields: Record<string, string> = {
    uid: row.account, exch: row.exchange, tsym: row.symbol, qty: String(quantity),
    prc: price.toFixed(2), ret: "DAY", prctyp: trigger === undefined ? "LMT" : "SL-LMT",
  };
  if (trigger !== undefined) fields.trgprc = trigger.toFixed(2);
  if (place) Object.assign(fields, {
    actid: row.account, prd: row.product, trantype: row.side === "long" ? "S" : "B",
    ordersource: "API", remarks: trigger === undefined && row.partial ? row.partial.remarks : row.remarks,
  });
  else fields.norenordno = row.orderId;
  return fields;
}

function matchesTerms(order: StopOrderObservation, row: BrokerStopRow, kind: "LMT" | "SL-LMT", price: number) {
  return order.priceType === kind && order.quantity === row.quantity && Number(order.price) === price &&
    (kind === "LMT" || Number(order.triggerPrice) === row.trigger);
}

function findOrder(row: BrokerStopRow, orders: StopOrderObservation[], child = false) {
  const leg = child ? row.partial : row;
  // Never infer identity from symbol/quantity: those may describe another lot or a manual order.
  const matches = orders.filter(o => leg.orderId ? o.orderId === leg.orderId : o.remarks === leg.remarks);
  if (matches.length !== 1) return null;
  const order = matches[0];
  if (!text(order.orderId) || !text(order.status) || order.tsym !== row.symbol ||
      order.exch !== row.exchange || order.prd !== row.product || order.side !== (row.side === "long" ? "S" : "B") ||
      order.ret != null && order.ret !== "DAY" ||
      !Number.isSafeInteger(order.quantity) || order.quantity <= 0 ||
      !Number.isSafeInteger(order.filledQuantity) || order.filledQuantity < 0 ||
      order.filledQuantity > order.quantity || (order.filledQuantity && !positive(order.averageFillPrice)) ||
      (filledStates.has(statusOf(order)) && order.filledQuantity !== order.quantity)) return null;
  return order;
}

export interface BrokerStopsOptions {
  db: DatabaseSync;
  getSession: () => BrokerSession | null | undefined;
  tradingEnabled?: () => boolean;
  request?: Request;
  onTerminal?: TerminalHandler;
  beforePartialExit?: (row: BrokerStopRow) => boolean | void | Promise<boolean | void>;
}

/** list/get return owned rows only. Acknowledgements never complete a fill, cancel, or quantity split.
 * observe consumes complete chronological, reconciled order snapshots (including priceType/price/triggerPrice/remarks).
 * Supply snapshotStartedAt (epoch ms, taken before fetching the book) to exclude snapshots predating an intent.
 * A synchronous terminal callback must apply effects idempotently by orderId; throw to retain ownership.
 * A partial_exit event belongs to the selected quantity, NOT the still-protected aggregate remainder.
 */
export function createBrokerStops({
  db, getSession, tradingEnabled = () => process.env.TRADING_ENABLED === "true",
  request = requestBroker, onTerminal, beforePartialExit,
}: BrokerStopsOptions) {
  const store = createBrokerStopStore(db);
  const fresh = new Map<string, { version: number; at: number }>();
  let transactionTransitions: Record<string, string | number | boolean | null>[] | null = null;
  const lastObservationIssue = new Map<string, string>();
  const observationIssue = (row: BrokerStopRow, details: Record<string, string | number | boolean | null>) => {
    const key = JSON.stringify(details);
    if (lastObservationIssue.get(row.id) === key) return;
    lastObservationIssue.set(row.id, key);
    diagnostic("broker_stop_observation_issue", { stopId: row.id, ...details });
  };
  const touch = (row: BrokerStopRow, at = Date.now()) => {
    fresh.set(row.id, { version: row.version, at });
    return row;
  };
  function sessionFor(account?: string) {
    if (!tradingEnabled()) throw stopError(403, "Trading is disabled");
    const session = getSession();
    if (!text(session?.userid) || !text(session.usersession) ||
        (session.expiresAt !== undefined && session.expiresAt <= Date.now()) ||
        (account !== undefined && account !== session.userid)) {
      throw stopError(503, "Broker action requires the matching active Flattrade session");
    }
    return session;
  }
  function latest(row: BrokerStopRow) {
    const current = store.get(row.symbol, row.lotId);
    return current?.id === row.id ? current : null;
  }
  function actionable(ref: BrokerStopRow, allowWorking = false) {
    sessionFor(ref.account);
    const row = latest(ref);
    const seen = fresh.get(ref.id);
    if (!row || row.version !== ref.version || !row.orderId || row.partial || row.pending || row.terminal ||
        (row.state !== "armed" && !(allowWorking && row.state === "working")) ||
        !seen || seen.version !== row.version || Date.now() - seen.at > FRESH_MS) {
      throw stopError(409, "Broker stop is stale, unconfirmed, or busy; refresh and reconcile");
    }
    return row;
  }
  function patch(row: BrokerStopRow, changes: Partial<BrokerStopRow>) {
    if (Object.entries(changes).every(([key, value]) => Object.is(row[key], value))) return row;
    const next = store.replace(row, changes);
    if (next.state !== row.state || next.orderId !== row.orderId || next.pending?.kind !== row.pending?.kind) {
      const details = {
        stopId: row.id, from: row.state, to: next.state,
        pending: next.pending?.kind ?? null, hasOrderId: !!next.orderId, version: next.version,
      };
      if (transactionTransitions) transactionTransitions.push(details);
      else diagnostic("broker_stop_transition", details);
    }
    return next;
  }

  // The intent is committed before this function. Losing a response, or even
  // crashing between commit and send, must never authorize a second submission.
  async function send(row: BrokerStopRow, action: Action, fields: Record<string, string>, session: BrokerSession, child = false) {
    let response: Record<string, unknown> | null = null;
    let responseStatus: number | null = null;
    let requestError: unknown = null;
    const started = Date.now();
    diagnostic("broker_stop_request", {
      stopId: row.id, action, child, state: row.state, quantity: Number(fields.qty) || null,
      priceType: fields.prctyp === "SL-LMT" || fields.prctyp === "LMT" ? fields.prctyp : null,
      price: Number(fields.prc) || null, trigger: Number(fields.trgprc) || null,
    });
    try { response = await request(action, fields, session) as Record<string, unknown>; }
    catch (error) {
      requestError = error;
      if (axios.isAxiosError(error) && error.response) {
        responseStatus = error.response.status;
        const data = error.response.data;
        if (data && typeof data === "object" && !Array.isArray(data)) response = data;
      }
      diagnostic("broker_stop_request_failed", {
        stopId: row.id, action, child, durationMs: Date.now() - started, ...errorDetails(error),
      });
    }
    const id = action === "PlaceOrder" ? response?.norenordno : response?.result ?? response?.norenordno;
    const explicitRejection = (!requestError || responseStatus !== null && responseStatus >= 400 && responseStatus < 500) &&
      isDefiniteBrokerRejection(response);
    diagnostic("broker_stop_response", {
      stopId: row.id, action, child, durationMs: Date.now() - started,
      hasOrderId: text(id), explicitRejection,
      orderId: typeof id === "string" && /^\d{1,32}$/.test(id) ? id : null,
      acknowledgement: !response ? "no_response" : requestError && !explicitRejection ? "http_error_uncertain" :
        response.stat !== "Ok" ? "not_ok" :
        !text(id) ? "missing_or_invalid_id" : action !== "PlaceOrder" && id !== row.orderId ?
          "order_id_mismatch" : "accepted",
      ...errorDetails({ response: { status: responseStatus, data: response } }),
    });
    const current = latest(row);
    if (!current) return { ...row, state: "released" as const };
    if (requestError || response?.stat !== "Ok" || !text(id) || (action !== "PlaceOrder" && id !== row.orderId)) {
      if (current.version === row.version) {
        if (explicitRejection && action === "PlaceOrder" && !child) {
          if (row.kind === "emergency_exit") store.release(row);
          else store.rejectPlacement(row);
        }
        else if (explicitRejection && child) patch(row, {
          state: "uncertain", partial: { ...row.partial, stage: "blocked", uncoveredQuantity: row.partial.quantity },
          message: "Selected exit rejected: remainder protected; verify the position directly with Flattrade",
        });
        else if (explicitRejection) patch(row, {
          state: "uncertain", pending: null, partial: null, message: "Broker rejected the change; awaiting current order",
        });
        else patch(row, { state: "uncertain", message: "Broker acknowledgement uncertain; verify Flattrade, do not resubmit" });
      }
      const details = errorDetails({ response: { data: response } });
      const reason = [details.brokerMessageCategory, details.brokerMessageSubject]
        .filter((value, index, values) => value && values.indexOf(value) === index).join(", ");
      const brokerMessage = details.brokerMessage || reason;
      throw stopError(502, explicitRejection ? `Flattrade rejected the order request${brokerMessage ? ` (${brokerMessage})` : ""}` :
        "Broker acknowledgement uncertain; verify Flattrade, do not resubmit",
        explicitRejection ? "BROKER_REJECTED" : "BROKER_UNCERTAIN");
    }
    // A book observation may already have confirmed this request while HTTP was in flight.
    if (action !== "PlaceOrder") return current;
    const leg = child ? current.partial : current;
    if (!leg) return current;
    if (leg.orderId && leg.orderId !== id) {
      patch(current, { state: "uncertain", identityConflict: true, message: "Conflicting broker order IDs; verify Flattrade" });
      throw stopError(502, "Conflicting broker order IDs", "BROKER_UNCERTAIN");
    }
    if (leg.orderId) return current;
    return child ? patch(current, { partial: { ...current.partial, orderId: id } }) : patch(current, { orderId: id });
  }

  async function arm(spec: BrokerStopSpec) {
    const row: BrokerStopRow = {
      ...spec, tick: spec.tick, id: randomUUID(), version: 1,
      orderId: null, state: "placing", message: null, remarks: tag(), pending: { kind: "place", since: Date.now() },
      partial: null, terminal: null, account: "", filledQuantity: 0, activated: false,
    };
    validateBrokerStop(row);
    const session = sessionFor();
    row.account = session.userid;
    store.insert(row);
    diagnostic("broker_stop_intent", {
      stopId: row.id, symbol: row.symbol, exchange: row.exchange, product: row.product,
      tag: row.remarks, quantity: row.quantity, trigger: row.trigger, target: row.target, step: row.step,
    });
    return send(row, "PlaceOrder", orderFields(row, true, row.quantity, stopLimit(row), row.trigger), session);
  }

  function attach(spec: BrokerStopSpec, order: StopOrderObservation, snapshotStartedAt: number) {
    const session = sessionFor();
    const row: BrokerStopRow = {
      ...spec, id: randomUUID(), version: 1, account: session.userid, orderId: order.orderId,
      state: "armed", message: null, remarks: order.remarks || tag(), pending: null,
      partial: null, terminal: null, filledQuantity: 0, activated: false,
    };
    validateBrokerStop(row);
    if (Date.now() - snapshotStartedAt > FRESH_MS || snapshotStartedAt > Date.now() ||
        statusOf(order) !== "TRIGGER_PENDING" || order.filledQuantity !== 0 || order.ret !== "DAY" ||
        !findOrder(row, [order]) || !matchesTerms(order, row, "SL-LMT", stopLimit(row)) ||
        store.list().some(item => item.orderId === order.orderId || item.partial?.orderId === order.orderId)) {
      throw stopError(409, "Only a fresh, identified, unfilled group SL-LMT can be linked");
    }
    store.insert(row);
    diagnostic("broker_stop_linked", { stopId: row.id, symbol: row.symbol, groupId: row.groupId });
    return touch(row, snapshotStartedAt);
  }

  async function emergencyExit(spec: BrokerStopSpec, price: number) {
    const row: BrokerStopRow = {
      ...spec, id: randomUUID(), version: 1, orderId: null, state: "exiting", message: "Emergency limit exit awaiting broker confirmation",
      remarks: tag(), pending: { kind: "exit", since: Date.now(), price }, partial: null, terminal: null,
      account: "", filledQuantity: 0, activated: false, kind: "emergency_exit",
    };
    validateBrokerStop(row);
    if (!exactPaise(price) || paise(price) % paise(row.tick) !== 0) throw stopError(400, "Invalid emergency exit limit");
    const session = sessionFor();
    row.account = session.userid;
    store.insert(row);
    diagnostic("emergency_exit_intent", {
      stopId: row.id, symbol: row.symbol, exchange: row.exchange, product: row.product,
      tag: row.remarks, quantity: row.quantity, price,
    });
    return send(row, "PlaceOrder", orderFields(row, true, row.quantity, price), session);
  }

  async function edit(ref: BrokerStopRow, changes: StopEdit) {
    const row = actionable(ref);
    const edit: StopEdit = {};
    for (const key of ["quantity", "trigger", "limit", "target", "step"] as const) {
      if (Object.hasOwn(changes, key)) edit[key] = changes[key];
    }
    if (Object.hasOwn(edit, "trigger") && !Object.hasOwn(edit, "limit")) {
      edit.limit = row.side === "long" && paise(edit.trigger) <= 100 ? row.limit ?? row.tick : null;
    }
    const wanted = { ...row, ...edit };
    validateBrokerStop(wanted);
    if (row.trigger === wanted.trigger && row.quantity === wanted.quantity && stopLimit(row) === stopLimit(wanted)) {
      return touch(patch(row, edit), fresh.get(row.id).at);
    }
    const session = sessionFor(row.account);
    const claimed = patch(row, { state: "modifying", pending: { kind: "edit", since: Date.now(), edit } });
    return send(claimed, "ModifyOrder", orderFields(row, false, wanted.quantity, stopLimit(wanted), wanted.trigger), session);
  }

  async function advance(ref: BrokerStopRow, ltp: number) {
    const row = actionable(ref);
    if (row.target === null || row.step === null) throw stopError(409, "Target trailing is not enabled for this stop");
    if (!positive(ltp)) throw stopError(400, "Invalid live price");
    const direction = sign(row);
    if (direction * (ltp - row.target) < 0) return row;
    const steps = Math.floor((direction * (ltp * 100 - paise(row.target)) + 1e-8) / paise(row.step));
    const trigger = (paise(row.target) + direction * steps * paise(row.step)) / 100;
    const target = (paise(trigger) + direction * paise(row.step)) / 100;
    return edit(row, { trigger, target });
  }

  async function exit(ref: BrokerStopRow, ltp: number, quantity?: number, selectedLotId?: string) {
    const row = actionable(ref, true);
    const remaining = row.quantity - row.filledQuantity;
    const selected = quantity === undefined ? remaining : quantity;
    if (!Number.isSafeInteger(selected) || selected <= 0 || selected > remaining) throw stopError(400, "Invalid exit quantity");
    if (selectedLotId !== undefined && (!text(selectedLotId) || row.lotId === null || !row.groupId)) {
      throw stopError(400, "Invalid selected lot");
    }
    const price = exitPrice(row, ltp);
    const session = sessionFor(row.account);
    if (selected === remaining) {
      const claimed = patch(row, { state: "exiting", pending: { kind: "exit", since: Date.now(), price } });
      return send(claimed, "ModifyOrder", orderFields(row, false, row.quantity, price), session);
    }
    if ((row.lotId !== null && !row.groupId) || row.state !== "armed") {
      throw stopError(409, "Partial exit requires an untriggered aggregate or group stop");
    }
    // The original protective order NEVER leaves the remainder. Flattrade's
    // ModifyOrder quantity is TOTAL, not unfilled quantity. Only after a book
    // confirms the reduction with zero fills can the selected LMT be placed.
    const remainder = row.quantity - selected;
    const claimed = patch(row, {
      state: "splitting", pending: { kind: "reduce", since: Date.now(), edit: { quantity: remainder } },
      partial: { quantity: selected, price, remarks: tag(), orderId: null, requestedAt: Date.now(), stage: "reducing",
        ...(selectedLotId !== undefined ? { selectedLotId } : {}) },
    });
    return send(claimed, "ModifyOrder", orderFields(row, false, remainder, stopLimit(row), row.trigger), session);
  }

  async function disable(ref: BrokerStopRow) {
    const row = actionable(ref, true);
    const session = sessionFor(row.account);
    const claimed = patch(row, { state: "cancelling", pending: { kind: "cancel", since: Date.now() } });
    return send(claimed, "CancelOrder", { uid: row.account, norenordno: row.orderId }, session);
  }

  function deliver(row: BrokerStopRow, handler: TerminalHandler | undefined) {
    if (!handler) return row;
    const transitions: Record<string, string | number | boolean | null>[] = [];
    transactionTransitions = transitions;
    try {
      const result = store.transaction(() => {
        const current = latest(row);
        if (!current || current.version !== row.version) return current;
        const callback = (order: StopTerminal) => {
          const result: unknown = handler(row, order);
          if (result === false || (result && typeof (result as PromiseLike<void>).then === "function")) {
            throw stopError(409, "A synchronous, successful terminal callback is required");
          }
        };
        if (row.partial?.terminal) {
          const { terminal, ...leg } = row.partial;
          callback(terminal);
          const uncoveredQuantity = leg.quantity - terminal.filledQuantity;
          row = uncoveredQuantity && !row.terminal ? patch(row, {
            state: "uncertain", partial: { ...leg, stage: "blocked", uncoveredQuantity },
            message: `Partial exit ${terminal.status}: ${uncoveredQuantity} not covered by the remaining broker stop; verify Flattrade`,
          }) : patch(row, { partial: null });
        }
        if (row.terminal && !row.partial) {
          callback(row.terminal);
          fresh.delete(row.id);
          lastObservationIssue.delete(row.id);
          if (row.kind !== "emergency_exit" && row.pending?.kind === "place" &&
              statusOf(row.terminal) === "REJECTED" && row.terminal.quantity === row.quantity &&
              row.terminal.filledQuantity === 0 && !row.activated) store.recordRejection(row);
          else store.release(row);
          return null;
        }
        return row;
      });
      for (const details of transitions) diagnostic("broker_stop_transition", details);
      return result;
    } finally {
      transactionTransitions = null;
    }
  }

  async function reconcile(ref: BrokerStopRow, orders: StopOrderObservation[], handler: TerminalHandler | undefined,
    snapshotStartedAt: number) {
    let row = latest(ref);
    if (!row || row.version !== ref.version || row.identityConflict || getSession()?.userid !== row.account) return;
    // Terminal facts are latched before invoking user code, even when the other
    // leg is outstanding. They can be delivered after restart without the book.
    if (row.terminal || row.partial?.terminal) {
      row = deliver(row, handler);
      if (!row) return;
    }
    if (Date.now() - snapshotStartedAt > FRESH_MS || snapshotStartedAt < (row.pending?.since ?? 0)) {
      observationIssue(row, {
        reason: snapshotStartedAt < (row.pending?.since ?? 0) ? "snapshot_predates_intent" : "snapshot_stale",
        state: row.state, pending: row.pending?.kind ?? null,
      });
      return;
    }
    const child = row.partial && !row.partial.terminal && ["placing", "open"].includes(row.partial.stage)
      ? findOrder(row, orders, true) : null;
    if (child && child.orderId !== row.orderId && row.partial.quantity === child.quantity) {
      if (finalStates.has(statusOf(child))) {
        row = patch(row, { partial: { ...row.partial, orderId: child.orderId, terminal: { ...child, role: "partial_exit" } } });
        row = deliver(row, handler);
        if (!row) return;
      } else if (row.partial.stage === "placing" && workingStates.has(statusOf(child)) &&
        child.priceType === "LMT" && Number(child.price) === row.partial.price) {
        row = patch(row, { partial: { ...row.partial, orderId: child.orderId, stage: "open" } });
      }
    }
    if (row.terminal) return;
    const order = findOrder(row, orders);
    if (!order) {
      fresh.delete(row.id);
      const candidates = orders.filter(item => row.orderId ? item.orderId === row.orderId : item.remarks === row.remarks);
      const candidate = candidates.length === 1 ? candidates[0] : null;
      observationIssue(row, {
        reason: candidates.length === 0 ? "order_not_found" :
          candidates.length > 1 ? "multiple_order_matches" : "invalid_order_observation",
        state: row.state, pending: row.pending?.kind ?? null, partialStage: row.partial?.stage ?? null,
        hasOrderId: !!row.orderId, candidateCount: candidates.length, snapshotOrderCount: orders.length,
        symbolMatches: candidate ? candidate.tsym === row.symbol : null,
        exchangeMatches: candidate ? candidate.exch === row.exchange : null,
        productMatches: candidate ? candidate.prd === row.product : null,
        sideMatches: candidate ? candidate.side === (row.side === "long" ? "S" : "B") : null,
        validQuantity: candidate ? Number.isSafeInteger(candidate.quantity) && candidate.quantity > 0 : null,
        validFill: candidate ? Number.isSafeInteger(candidate.filledQuantity) && candidate.filledQuantity >= 0 &&
          candidate.filledQuantity <= candidate.quantity : null,
        hasStatus: candidate ? text(candidate.status) : null,
      });
      // A missing snapshot during submission is not a rejection (and must not
      // change the CAS version while waiting for the definitive HTTP result).
      if (!row.pending && !row.partial) patch(row, { state: "uncertain", message: "Broker order missing or ambiguous" });
      return;
    }
    if (order.filledQuantity < row.filledQuantity) {
      fresh.delete(row.id);
      observationIssue(row, {
        reason: "regressive_fill", state: row.state,
        previousFilled: row.filledQuantity, observedFilled: order.filledQuantity,
      });
      patch(row, { state: "uncertain", message: "Regressive broker fill snapshot; verify Flattrade" });
      return;
    }
    if (row.kind === "emergency_exit" &&
        (order.quantity !== row.quantity || order.priceType !== "LMT" ||
          Number(order.price) !== row.pending?.price)) {
      observationIssue(row, { reason: "emergency_exit_terms_unconfirmed", state: row.state });
      patch(row, { state: "uncertain", message: "Emergency exit order terms do not match; verify Flattrade" });
      return;
    }
    if (row.orderId === null) {
      if (row.quantity !== order.quantity) {
        observationIssue(row, {
          reason: "unbound_quantity_mismatch", state: row.state,
          expectedQuantity: row.quantity, observedQuantity: order.quantity,
        });
        return;
      }
      row = patch(row, { orderId: order.orderId });
    }
    const status = statusOf(order);
    if (order.filledQuantity > row.filledQuantity || (!row.activated && workingStates.has(status))) {
      row = patch(row, { filledQuantity: order.filledQuantity, activated: true });
    }
    if (finalStates.has(status)) {
      // A failed/rejected child with no remaining order cannot fill. A child
      // whose submission was merely uncertain must retain ownership, however.
      const notSubmitted = row.partial?.stage === "reducing" || row.partial?.stage === "blocked";
      const desired = { ...row, ...row.pending?.edit };
      row = patch(row, {
        ...(row.pending?.edit && matchesTerms(order, desired, "SL-LMT", stopLimit(desired)) ? row.pending.edit : {}),
        state: "terminal", terminal: { ...order, role: "primary" }, partial: notSubmitted ? null : row.partial,
      });
      deliver(row, handler);
      return;
    }
    fresh.delete(row.id);
    const pending = row.pending;
    if (pending?.kind === "cancel") return;
    if (pending?.kind === "exit") {
      if (workingStates.has(status) && matchesTerms(order, row, "LMT", pending.price)) {
        patch(row, { state: "exiting", message: "Broker limit exit confirmed; awaiting terminal fills" });
      }
      return;
    }
    const desired = { ...row, ...pending?.edit };
    const confirmed = matchesTerms(order, desired, "SL-LMT", stopLimit(desired));
    if (!confirmed) {
      const numberOrNull = (value: unknown) => {
        const n = typeof value === "number" || typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
        return Number.isFinite(n) ? n : null;
      };
      observationIssue(row, {
        reason: "stop_terms_unconfirmed", state: row.state, pending: pending?.kind ?? null,
        status: [...finalStates, ...workingStates, "TRIGGER_PENDING"].includes(status) ? status : "OTHER",
        expectedQuantity: desired.quantity, observedQuantity: order.quantity,
        expectedTrigger: desired.trigger, observedTrigger: numberOrNull(order.triggerPrice),
        expectedLimit: stopLimit(desired), observedLimit: numberOrNull(order.price),
        priceType: ["SL-LMT", "LMT", "MKT", "SL-MKT"].includes(order.priceType) ? order.priceType : "OTHER",
        filledQuantity: order.filledQuantity,
      });
    } else {
      lastObservationIssue.delete(row.id);
    }
    if (!row.activated && status === "TRIGGER_PENDING" && !order.filledQuantity &&
        confirmed) {
      if (pending?.kind === "reduce" && row.partial?.stage === "reducing") {
        // Session/gate checked AGAIN at the actual second submission, not just
        // at the user's initial exit. No second placement on a stale/failed leg.
        row = patch(row, { ...pending.edit });
        const block = (message: string) => {
          if (latest(row)?.version !== row.version) return;
          patch(row, {
            pending: null, state: "uncertain", message,
            partial: { ...row.partial, stage: "blocked", uncoveredQuantity: row.partial.quantity },
          });
        };
        let session: BrokerSession;
        try {
          if (beforePartialExit && await beforePartialExit(row) === false) throw new Error();
          session = sessionFor(row.account);
        } catch {
          block("Selected exit not sent: could not verify current position, reserved orders or session; only the remainder is protected");
          return;
        }
        if (latest(row)?.version !== row.version) return;
        if (Date.now() - row.partial.requestedAt > FRESH_MS || Date.now() - snapshotStartedAt > FRESH_MS) {
          block("Partial exit not sent: quote expired; only the remainder is protected");
          return;
        }
        row = patch(row, {
          pending: null, state: "splitting", message: null,
          partial: { ...row.partial, stage: "placing" },
        });
        await send(row, "PlaceOrder", orderFields(row, true, row.partial.quantity, row.partial.price), session, true);
      } else if (!row.partial) {
        touch(patch(row, { ...pending?.edit, state: "armed", pending: null, message: null }), snapshotStartedAt);
      }
      return;
    }
    if (row.partial?.stage === "reducing" && row.activated) {
      if (order.quantity === desired.quantity) patch(row, {
        ...pending.edit, pending: null, state: "uncertain",
        partial: { ...row.partial, stage: "blocked", uncoveredQuantity: row.partial.quantity },
        message: "Stop triggered during quantity reduction; selected exit not sent. Verify uncovered quantity with Flattrade",
      });
      else patch(row, { state: "uncertain", message: "Stop triggered during quantity reduction; verify Flattrade" });
    } else if (!row.partial && workingStates.has(status) &&
      (confirmed || (order.priceType === "LMT" && matchesTerms(order, desired, "LMT", stopLimit(desired))))) {
      touch(patch(row, { ...pending?.edit, pending: null, state: "working",
        message: "Stop has triggered or is partially filled" }), snapshotStartedAt);
    } else if (!pending && !row.partial) {
      patch(row, { state: "uncertain", message: "Unexpected broker order terms or status; verify Flattrade" });
    }
  }

  async function observe(orders: StopOrderObservation[], handler: TerminalHandler = onTerminal, snapshotStartedAt = Date.now(), symbol?: string) {
    if (!Array.isArray(orders)) throw stopError(400, "A full reconciled order snapshot is required");
    if (!Number.isSafeInteger(snapshotStartedAt) || snapshotStartedAt > Date.now()) throw stopError(400, "Invalid broker snapshot time");
    // Process other scopes even if one callback or broker operation fails.
    const failures: unknown[] = [];
    for (const row of store.list(symbol)) {
      try { await reconcile(row, orders, handler, snapshotStartedAt); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw failures[0];
    return store.list();
  }

  return { list: store.list, get: store.get, rejected: store.rejected, arm, attach, emergencyExit, edit, advance, exit, disable, observe,
    resize: (row: BrokerStopRow, quantity: number) => edit(row, { quantity }) };
}
