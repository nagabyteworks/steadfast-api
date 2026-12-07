import axios from "axios";
import { aggregateFills, asBook, getOrderState, orderFillMismatch, stopOrderObservations } from "./reconciliationService.js";
import { diagnostic, errorDetails } from "./diagnostics.js";
import { isDefiniteBrokerRejection } from "./brokerStops.js";
import type { BrokerSession } from "../types/domain.js";
import type { TrailingProtection } from "./trailingProtection.js";
import type { createRiskStore } from "../stores/riskStore.js";

type ExpectedOrder = {
  tsym: string; exch: string; prd: string; trantype: string; prctyp: string; token: string;
  qty: number; prc: number; trgprc?: number; fillshares: number;
};
export type PendingOrderPatch = { expected: ExpectedOrder; quantity?: number; price?: number; trigger?: number };
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const normalized = (value: unknown) => String(value ?? "").toUpperCase().replace(/ /g, "_");
const editable = new Set(["OPEN", "TRIGGER_PENDING", "PARTIAL", "PARTIALLY_FILLED"]);
const aligned = (value: unknown, tick: number): value is number => typeof value === "number" &&
  Number.isFinite(value) && value > 0 && Number.isSafeInteger(Math.round(value * 100)) &&
  Math.abs(value * 100 - Math.round(value * 100)) < 1e-6 &&
  Math.round(value * 100) % Math.round(tick * 100) === 0;

export function createPendingOrderEditor({ store, protection, getSession, account }: {
  store: ReturnType<typeof createRiskStore>; protection: TrailingProtection;
  getSession: () => BrokerSession; account: string;
}) {
  const read = async (endpoint: string, session: BrokerSession, fields = {}) => (
    await axios.post(`https://piconnect.flattrade.in/PiConnectAPI/${endpoint}`,
      new URLSearchParams({ jKey: session.usersession, jData: JSON.stringify({ uid: session.userid, ...fields }) }).toString(),
      { timeout: 10000, maxRedirects: 0, headers: { "Content-Type": "application/x-www-form-urlencoded" } })
  ).data;
  return async (orderId: string, body: PendingOrderPatch) => {
    const expected = body?.expected;
    if (!expected || !["tsym", "exch", "prd", "trantype", "prctyp", "token"].every(key =>
      typeof expected[key] === "string" && expected[key].trim()) ||
        !["NFO", "BFO"].includes(expected.exch) || !["I", "M"].includes(expected.prd) ||
        !["B", "S"].includes(expected.trantype) || !["LMT", "SL-LMT"].includes(expected.prctyp) ||
        !["quantity", "price", "trigger"].some(key => Object.hasOwn(body, key))) {
      throw fail(400, "An identified limit order and at least one editable field are required");
    }
    if (Object.keys(body).some(key => !["expected", "quantity", "price", "trigger"].includes(key)) ||
        ["quantity", "price", "trigger"].some(key => Object.hasOwn(body, key) &&
          (typeof body[key] !== "number" || !Number.isFinite(body[key]) || body[key] <= 0))) {
      throw fail(400, "Editable order fields must be positive numbers");
    }
    return protection.exclusive(expected.tsym, async () => {
      const session = getSession();
      if (!session?.usersession || session.userid !== account) throw fail(503, "A matching active broker session is required");
      const startedAt = Date.now();
      const [orders, trades, positions] = await Promise.all([
        read("OrderBook", session, { prd: expected.prd }).then(data => asBook(data, "OrderBook")),
        read("TradeBook", session, { actid: session.userid }).then(data => asBook(data, "TradeBook")),
        read("PositionBook", session, { actid: session.userid }).then(data => asBook(data, "PositionBook")),
      ]);
      const fills = aggregateFills(trades);
      if (new Set(orders.map(order => order.norenordno)).size !== orders.length || orderFillMismatch(orders, fills)) {
        throw fail(409, "Broker order and trade snapshots disagree; refresh before editing");
      }
      store.observeOrderEdits(session.userid, orders, startedAt);
      if (store.hasOrderEdit(session.userid, orderId)) throw fail(409, "Order modification is unconfirmed; refresh before retrying");
      const order = orders.find(item => item.norenordno === orderId);
      if (!order || !editable.has(normalized(order.status)) ||
          String(order.token) !== expected.token ||
          !["tsym", "exch", "prd", "trantype", "prctyp"].every(key => order[key] === expected[key]) ||
          !["qty", "prc", "fillshares", ...(expected.prctyp === "SL-LMT" ? ["trgprc"] : [])].every(key =>
            Number(order[key] ?? (key === "fillshares" ? 0 : NaN)) === expected[key])) {
        throw fail(409, "Order changed, completed, or is still pending broker confirmation; refresh before editing");
      }
      if (!["DAY", "IOC"].includes(order.ret)) throw fail(409, "Cannot verify order validity; modification was not sent");
      const info = await read("GetSecurityInfo", session, { exch: order.exch, token: order.token });
      const tick = Number(info?.ti);
      const size = Number(info?.ls);
      if (info?.stat !== "Ok" || !order.token || String(info.token) !== String(order.token) ||
          !aligned(tick, 0.01) || !Number.isSafeInteger(size) || size <= 0) {
        throw fail(409, "Unable to verify the contract tick and lot size");
      }
      const quantity = body.quantity ?? Number(order.qty);
      const filled = Number(order.fillshares || 0);
      const trigger = body.trigger ?? Number(order.trgprc);
      const automaticLimit = order.trantype === "S" ? trigger - 1 : trigger + 1;
      const price = body.price ?? (body.trigger == null ? Number(order.prc) :
        automaticLimit > 0 ? automaticLimit : Number(order.prc));
      if (!Number.isSafeInteger(quantity) || quantity <= filled || quantity % size !== 0 || quantity > size * 10 ||
          !aligned(price, tick) || order.prctyp === "SL-LMT" && (!aligned(trigger, tick) ||
            (order.trantype === "S" ? price > trigger : price < trigger)) ||
          order.prctyp !== "SL-LMT" && body.trigger != null) {
        throw fail(400, "Use 1-10 whole lots above filled quantity and positive tick-aligned prices; check the SL trigger/limit relationship");
      }
      if (body.trigger != null && trigger !== Number(order.trgprc) && normalized(order.status) !== "TRIGGER_PENDING") {
        throw fail(409, "The stop has activated; only its working limit and quantity can be edited");
      }
      if (Date.now() - startedAt > 15000) throw fail(409, "Broker snapshot is stale; refresh before editing");
      const associated = store.manualStopIntents(session.userid).some(intent => intent.order_id === orderId && intent.lot_id);
      if (associated && quantity !== Number(order.qty)) {
        throw fail(409, "Group protection quantity follows the entry group; use position exit controls");
      }
      const owned = protection.stops.list(order.tsym).find(row =>
        row.orderId === orderId || row.partial?.orderId === orderId);
      if (owned) {
        if (order.ret !== "DAY") throw fail(409, "Group protection order validity changed; reconcile before editing");
        if (protection.isVirtualUpdatePending(owned.lotId)) {
          throw fail(409, "Virtual SL or target trailing is awaiting broker reconciliation");
        }
        if (quantity !== owned.quantity || owned.orderId !== orderId || owned.kind === "emergency_exit") {
          throw fail(409, "Automatic protection quantity is tied to its entry group; use the position exit controls");
        }
        await protection.load(order.tsym);
        await protection.observe(stopOrderObservations(orders, fills), startedAt, positions, trades, order.tsym);
        const row = protection.stops.get(owned.symbol, owned.lotId);
        if (!row) throw fail(409, "Broker protection changed; refresh before editing");
        await protection.stops.edit(row, {
          ...(body.trigger != null && { trigger }),
          ...(body.price != null && { limit: price }),
        });
        return { awaitingConfirmation: protection.stops.get(owned.symbol, owned.lotId)?.state !== "armed" };
      }
      if (quantity !== Number(order.qty)) {
        const matching = positions.filter(position => position.tsym === order.tsym && position.exch === order.exch && position.prd === order.prd);
        if (matching.length > 1) throw fail(409, "No unique broker position for quantity validation");
        const net = matching.length ? Number(matching[0].netqty) : 0;
        if (!Number.isSafeInteger(net)) throw fail(409, "Cannot verify the open position quantity");
        if (net !== 0 && order.trantype === (net > 0 ? "S" : "B")) {
          const otherExits = orders.filter(item => item.norenordno !== orderId && item.tsym === order.tsym &&
            item.exch === order.exch && item.prd === order.prd && item.trantype === order.trantype && getOrderState(item) !== "final");
          const reserved = otherExits.reduce((sum, item) => sum + Number(item.qty) - Number(item.fillshares || 0), 0);
          if (!Number.isSafeInteger(reserved) || quantity - filled + reserved > Math.abs(net)) {
            throw fail(409, "Exit orders would exceed the remaining position quantity");
          }
        } else if (order.prctyp === "SL-LMT") {
          throw fail(409, "A stop-loss quantity requires a matching open position");
        }
      }
      if (getSession()?.usersession !== session.usersession || getSession()?.userid !== session.userid) {
        throw fail(401, "Broker session changed; modification was not sent");
      }
      const wanted = {
        tsym: order.tsym, exch: order.exch, prd: order.prd, trantype: order.trantype, prctyp: order.prctyp,
        token: String(order.token), ret: order.ret, qty: quantity, prc: price, ...(order.prctyp === "SL-LMT" && { trgprc: trigger }),
      };
      store.beginOrderEdit(session.userid, orderId, wanted);
      const rejection = data => {
        store.clearOrderEdit(session.userid, orderId);
        const message = errorDetails({ response: { data } }).brokerMessage;
        return fail(502, `Broker rejected modification${message ? `: ${message}` : "; verify order terms"}`);
      };
      try {
        const result = await read("ModifyOrder", session, {
          norenordno: orderId, exch: order.exch, tsym: order.tsym, qty: String(quantity),
          prc: price.toFixed(2), prctyp: order.prctyp, ret: order.ret,
          ...(order.prctyp === "SL-LMT" && { trgprc: trigger.toFixed(2) }),
        });
        if (isDefiniteBrokerRejection(result)) throw rejection(result);
        const confirmedId = result?.result ?? result?.norenordno;
        if (result?.stat !== "Ok" || confirmedId !== orderId) throw Object.assign(
          fail(502, "Order modification status is uncertain; check broker status before retrying"), { uncertain: true });
        return { awaitingConfirmation: true };
      } catch (error) {
        diagnostic("pending_order_edit_failed", { orderId, status: error.status || 502 });
        if (axios.isAxiosError(error) && error.response?.status >= 400 && error.response.status < 500 &&
            isDefiniteBrokerRejection(error.response.data)) throw rejection(error.response.data);
        if (error.status) throw error;
        throw Object.assign(fail(502, "Order modification status is uncertain; check broker status before retrying"), { uncertain: true });
      }
    });
  };
}
