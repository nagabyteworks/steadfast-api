import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import axios from "./helpers/axios.js";
import {
  createBrokerStops, type BrokerStopRow, type BrokerStopSpec, type StopOrderObservation,
} from "../src/services/brokerStops.js";

const spec: BrokerStopSpec = {
  symbol: "INDEX CE", lotId: null, instrument: "NFO|123", exchange: "NFO", product: "M",
  lifecycle: "session:opening-fill", side: "long", quantity: 100, trigger: 90, target: 120, step: 10, tick: 0.05,
};
const account = { userid: "mock-account", usersession: "mock-session" };
function snapshot(row: BrokerStopRow, changes: Partial<StopOrderObservation> = {}): StopOrderObservation {
  return {
    orderId: row.orderId, tsym: row.symbol, exch: row.exchange, prd: row.product,
    side: row.side === "long" ? "S" : "B", quantity: row.quantity, filledQuantity: 0, averageFillPrice: null,
    status: "TRIGGER_PENDING", remarks: row.remarks, triggerPrice: row.trigger, priceType: "SL-LMT",
    price: row.trigger + (row.side === "long" ? -1 : 1), ...changes,
  };
}
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const calls: { action: string; fields: Record<string, string> }[] = [];
  let trading = true;
  const options = {
    db, getSession: () => account, tradingEnabled: () => trading,
    request: async (action, fields) => {
      calls.push({ action, fields });
      return action === "PlaceOrder" ? { stat: "Ok", norenordno: `order-${calls.length}` } : { stat: "Ok", result: fields.norenordno };
    },
  };
  const stops = createBrokerStops(options);
  const ready = async (input = spec) => {
    const placed = await stops.arm(input);
    await stops.observe([snapshot(placed)]);
    return stops.get(input.symbol, input.lotId);
  };
  return { db, calls, stops, options, ready, disableTrading: () => { trading = false; } };
}

test("places a protective stop then advances every crossed milestone on the same ID only after confirmation", async t => {
  const { stops, calls } = fixture(t);
  const requested = await stops.arm(spec);
  assert.equal(requested.state, "placing");
  assert.deepEqual(calls[0].fields, {
    uid: account.userid, actid: account.userid, exch: "NFO", tsym: spec.symbol, qty: "100", prc: "89.00",
    trgprc: "90.00", prctyp: "SL-LMT", ret: "DAY", prd: "M", trantype: "S", ordersource: "API", remarks: requested.remarks,
  });
  await assert.rejects(stops.advance(requested, 120), /unconfirmed/);
  const [armed] = await stops.observe([snapshot(requested)]);
  assert.equal((await stops.advance(armed, 85)).state, "armed");
  assert.equal(calls.length, 1, "broker, not the application, executes SL hits");
  const [first, duplicate] = await Promise.allSettled([stops.advance(armed, 144), stops.advance(armed, 144)]);
  assert.equal(first.status, "fulfilled");
  assert.equal(duplicate.status, "rejected");
  assert.deepEqual(calls[1], { action: "ModifyOrder", fields: {
    uid: account.userid, exch: "NFO", tsym: spec.symbol, qty: "100", prc: "139.00",
    ret: "DAY", prctyp: "SL-LMT", trgprc: "140.00", norenordno: requested.orderId,
  } });
  assert.equal((await stops.observe([snapshot(armed)]))[0].state, "modifying");
  const [moved] = await stops.observe([snapshot(armed, { triggerPrice: "140.00", price: "139.00" })]);
  assert.equal(moved.target, 150);
  assert.equal(moved.trigger, 140);
  assert.equal(moved.state, "armed");
  const edited = await stops.edit(moved, { target: 151, step: 2 });
  assert.equal(calls.length, 2, "virtual-only edits do not change the broker order");
  await stops.resize(edited, 125);
  assert.equal(calls[2].fields.qty, "125");
  assert.equal(calls[2].fields.norenordno, armed.orderId);
});

test("short milestones and marketable buy exit use tick-aligned prices on the original order", async t => {
  const { stops, calls, ready } = fixture(t);
  const short = await ready({ ...spec, side: "short", exchange: "BFO", instrument: "BFO|145", trigger: 110, target: 80, tick: 0.25 });
  assert.equal(calls[0].fields.trantype, "B");
  assert.equal(calls[0].fields.prc, "111.00");
  await stops.advance(short, 69);
  assert.equal(calls[1].fields.trgprc, "70.00");
  assert.equal(calls[1].fields.prc, "71.00");
  const [advanced] = await stops.observe([snapshot(short, { triggerPrice: 70, price: 71 })]);
  assert.equal(advanced.target, 60);
  await stops.exit(advanced, 71);
  assert.equal(calls[2].fields.prc, "72.50");
  assert.equal(calls[2].fields.prctyp, "LMT");
  assert.ok(!("trgprc" in calls[2].fields));
  assert.equal(calls[2].fields.norenordno, short.orderId);
  assert.equal((await stops.observe([snapshot(advanced)]))[0].state, "exiting");
});

test("custom manual stop limits persist after confirmation and subsequent milestones restore the default offset", async t => {
  const { stops, calls, ready, options } = fixture(t);
  const armed = await ready();
  await assert.rejects(stops.edit(armed, { limit: 91 }), /correct side/);
  await assert.rejects(stops.edit(armed, { limit: 88.51 }), /tick aligned/);
  await stops.edit(armed, { limit: 88.5 });
  assert.equal(calls[1].fields.prc, "88.50", "a price-only change must modify the order");
  const restarted = createBrokerStops(options);
  const [confirmed] = await restarted.observe([snapshot(armed, { price: 88.5 })]);
  assert.equal(confirmed.limit, 88.5);
  await restarted.advance(confirmed, 120);
  assert.equal(calls[2].fields.prc, "119.00");
  const [advanced] = await restarted.observe([snapshot(armed, { triggerPrice: 120, price: 119 })]);
  assert.equal(advanced.limit, null);
});

test("editing a low-priced stop retains its valid floor until the one-rupee limit is possible", async t => {
  const { stops, calls } = fixture(t);
  const placed = await stops.arm({ ...spec, trigger: 0.1, limit: 0.1 });
  const [armed] = await stops.observe([snapshot(placed, { price: 0.1 })]);
  await stops.edit(armed, { trigger: 0.2 });
  assert.equal(calls[1].fields.trgprc, "0.20");
  assert.equal(calls[1].fields.prc, "0.10");
  const [confirmed] = await stops.observe([snapshot(armed, { triggerPrice: 0.2, price: 0.1 })]);
  await stops.edit(confirmed, { trigger: 2 });
  assert.equal(calls[2].fields.prc, "1.00");
});

test("blocks invalid terms, gates submission, and excludes overlapping lot/aggregate claims", async t => {
  const { stops, calls, disableTrading } = fixture(t);
  for (const edit of [{ trigger: 0.9 }, { tick: undefined }, { tick: 0.001 }, { tick: 0.3 },
    { instrument: "BFO|123" }, { step: Infinity }, { trigger: 120 }, { quantity: -1 }]) {
    await assert.rejects(stops.arm({ ...spec, ...edit }));
  }
  assert.equal(calls.length, 0);
  const lots = await Promise.all([stops.arm({ ...spec, lotId: "A" }), stops.arm({ ...spec, lotId: "B" })]);
  assert.equal(stops.list(spec.symbol).length, 2);
  await assert.rejects(stops.arm({ ...spec, lotId: "A" }), /owns/);
  await assert.rejects(stops.arm(spec), /owns/);
  await stops.observe(lots.map(row => snapshot(row)));
  await assert.rejects(stops.exit(stops.get(spec.symbol, "A"), 115, 10), /aggregate/);
  disableTrading();
  await assert.rejects(stops.disable(stops.get(spec.symbol, "B")), /disabled/);
  assert.equal(calls.length, 2);
});

test("commits intent before I/O, never resends an ambiguous placement, rediscovers it only by unique broker tag", async t => {
  const { db, options } = fixture(t);
  let attempt = 0;
  const failing = createBrokerStops({ ...options, request: async (_action, fields) => {
    attempt++;
    const durable = db.prepare("SELECT data FROM broker_stop").get();
    assert.equal(JSON.parse(String(durable.data)).remarks, fields.remarks);
    throw new Error("mock timeout");
  } });
  await assert.rejects(failing.arm(spec), /uncertain/);
  const restart = createBrokerStops(options);
  const pending = restart.get(spec.symbol, null);
  assert.equal(pending.state, "uncertain");
  await assert.rejects(restart.arm(spec), /owns/);
  const recovered = snapshot(pending, { orderId: "original" });
  await restart.observe([{ ...recovered, remarks: "manual" }]);
  await restart.observe([{ ...recovered, tsym: "different" }]);
  await restart.observe([recovered, { ...recovered, orderId: "other" }]);
  assert.equal(restart.get(spec.symbol, null).orderId, null);
  const [row] = await restart.observe([recovered]);
  assert.equal(row.orderId, "original");
  assert.equal(row.state, "armed");
  assert.equal(attempt, 1);
});

test("logs ambiguous broker responses without leaking request or response secrets", async t => {
  const { options } = fixture(t);
  const lines: string[] = [];
  const original = console.log;
  console.log = line => lines.push(String(line));
  t.after(() => { console.log = original; });
  const stops = createBrokerStops({ ...options, request: async () => {
    throw Object.assign(new Error("secret-message"), {
      code: "ETIMEDOUT",
      response: { status: 503, data: { stat: "Not_Ok", emsg: "gateway timeout secret-token" } },
    });
  } });
  await assert.rejects(stops.arm(spec), /uncertain/);
  const entries = lines.map(line => JSON.parse(line));
  const failure = entries.find(entry => entry.event === "broker_stop_request_failed");
  assert.equal(failure.errorCode, "ETIMEDOUT");
  assert.equal(failure.httpStatus, 503);
  assert.equal(failure.brokerMessageCategory, "timeout");
  assert.equal(entries.find(entry => entry.event === "broker_stop_response").acknowledgement, "no_response");
  assert.ok(entries.some(entry => entry.event === "broker_stop_transition" && entry.to === "uncertain"));
  assert.equal(stops.list()[0].state, "uncertain");
  assert.doesNotMatch(lines.join(" "), /secret-|mock-account|mock-session/);
});

test("records why snapshots cannot confirm an uncertain stop without repeating unchanged issues", async t => {
  const { options } = fixture(t);
  const stops = createBrokerStops({ ...options, request: async () => { throw new Error("offline"); } });
  const lines: string[] = [];
  const original = console.log;
  console.log = line => lines.push(String(line));
  t.after(() => { console.log = original; });
  await assert.rejects(stops.arm(spec), /uncertain/);
  const pending = stops.get(spec.symbol, null);
  await stops.observe([]);
  await stops.observe([]);
  const invalid = snapshot(pending, { orderId: "original", quantity: 0 });
  await stops.observe([invalid]);
  const unconfirmed = snapshot(pending, { orderId: "original", triggerPrice: 91 });
  await stops.observe([unconfirmed]);
  const issues = lines.map(line => JSON.parse(line)).filter(entry => entry.event === "broker_stop_observation_issue");
  assert.deepEqual(issues.map(entry => entry.reason), [
    "order_not_found", "invalid_order_observation", "stop_terms_unconfirmed",
  ]);
  assert.equal(issues[0].candidateCount, 0);
  assert.equal(issues[1].symbolMatches, true);
  assert.equal(issues[1].validQuantity, false);
  assert.equal(issues[2].expectedTrigger, 90);
  assert.equal(issues[2].observedTrigger, 91);
  assert.equal(stops.list()[0].state, "uncertain");
  assert.doesNotMatch(lines.join(" "), /mock-account|mock-session/);
});

test("definite placement rejection releases ownership; gateway failures do not", async t => {
  const { options } = fixture(t);
  const rejected = createBrokerStops({ ...options, request: async () => ({ stat: "Not_Ok", emsg: "Rejected: invalid quantity" }) });
  await assert.rejects(rejected.arm(spec), { code: "BROKER_REJECTED", status: 502 });
  assert.equal(rejected.get(spec.symbol, null), null);
  const ambiguous = createBrokerStops({ ...options, request: async () => ({ stat: "Not_Ok", emsg: "Gateway timeout" }) });
  await assert.rejects(ambiguous.arm(spec), { code: "BROKER_UNCERTAIN", status: 502 });
  assert.equal(ambiguous.list().length, 1);
});

test("classifies an Axios HTTP 400 broker rejection without exposing broker text", async t => {
  const { db } = fixture(t);
  const lines: string[] = [];
  const original = console.log;
  console.log = line => lines.push(String(line));
  t.after(() => { console.log = original; });
  let calls = 0;
  const mock = t.mock.method(axios, "post", async () => {
    calls++;
    throw Object.assign(new Error("request failed"), {
      isAxiosError: true, code: "ERR_BAD_REQUEST",
      response: { status: 400, data: { stat: "Not_Ok", emsg: "Invalid input mock-account mock-session unexpected-secret" } },
    });
  });
  const stops = createBrokerStops({ db, getSession: () => account, tradingEnabled: () => true });
  await assert.rejects(stops.arm(spec), error => {
    assert.ok(error instanceof Error);
    assert.ok("code" in error);
    assert.equal(error.code, "BROKER_REJECTED");
    assert.match(error.message, /invalid_request/);
    assert.doesNotMatch(error.message, /mock-account|mock-session|unexpected-secret/);
    return true;
  });
  assert.equal(stops.list().length, 0);
  assert.equal(calls, 1);
  const result = lines.map(line => JSON.parse(line)).find(entry => entry.event === "broker_stop_response");
  assert.equal(result.acknowledgement, "not_ok");
  assert.equal(result.httpStatus, 400);
  assert.equal(result.brokerStatus, "Not_Ok");
  assert.doesNotMatch(lines.join(" "), /mock-account|mock-session|unexpected-secret/);
  mock.mock.restore();
});

test("HTTP 500 and invalid or missing acknowledgements retain ownership without retries", async t => {
  const { options } = fixture(t);
  for (const response of [
    { status: 500, data: { stat: "Not_Ok", emsg: "Invalid input" } },
    { status: 400, data: { stat: "Ok", norenordno: "unexpected" } },
    { status: 400, data: { stat: "Not_Ok", emsg: "Gateway timeout" } },
    { status: 400, data: "unparseable" },
  ]) {
    let calls = 0;
    const stops = createBrokerStops({ ...options, request: async () => {
      calls++;
      throw Object.assign(new Error("failed"), { isAxiosError: true, response });
    } });
    await assert.rejects(stops.arm(spec), { code: "BROKER_UNCERTAIN" });
    await assert.rejects(stops.arm(spec), /owns/);
    assert.equal(calls, 1);
    const row = stops.get(spec.symbol, null);
    assert.equal(row.state, "uncertain");
    options.db.prepare("DELETE FROM broker_stop WHERE id=?").run(row.id);
  }
});

test("emergency intent requires a matching definite rejection and survives an uncertain submission", async t => {
  const path = `.emergency-exit-${randomUUID()}.sqlite`;
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); unlinkSync(path); });
  let submissions = 0;
  const options = { getSession: () => account, tradingEnabled: () => true,
    request: async () => {
      submissions++;
      if (submissions === 1) return { stat: "Not_Ok", emsg: "Invalid input" };
      throw Object.assign(new Error("network timeout"), { isAxiosError: true, code: "ETIMEDOUT" });
    } };
  const stops = createBrokerStops({ db, ...options });
  await assert.rejects(stops.emergencyExit(spec, 99.95), /No definite protection rejection/);
  await assert.rejects(stops.arm(spec), { code: "BROKER_REJECTED" });
  assert.ok(stops.rejected(spec.symbol, spec.lotId));
  await assert.rejects(stops.emergencyExit({ ...spec, lifecycle: "different" }, 99.95), /No definite protection rejection/);
  await assert.rejects(stops.emergencyExit(spec, 99.95), { code: "BROKER_UNCERTAIN" });
  db.close();
  db = new DatabaseSync(path);
  const restarted = createBrokerStops({ db, ...options });
  await restarted.observe([]);
  await assert.rejects(restarted.emergencyExit(spec, 99.95), /already owns/);
  await assert.rejects(restarted.arm(spec), /already owns/);
  assert.equal(submissions, 2);
  const pending = restarted.get(spec.symbol, spec.lotId);
  assert.equal(pending.kind, "emergency_exit");
  const matching = snapshot(pending, { orderId: "broker-1", status: "OPEN", priceType: "LMT", price: 99.95 });
  await restarted.observe([{ ...matching, price: 99.9 }]);
  assert.equal(restarted.get(spec.symbol, spec.lotId).orderId, null);
  await restarted.observe([matching]);
  assert.equal(restarted.get(spec.symbol, spec.lotId).orderId, "broker-1");
});

test("a confirmed unfilled rejection in the order book is retained as rejection evidence", async t => {
  const { stops } = fixture(t);
  const placed = await stops.arm(spec);
  await stops.observe([snapshot(placed, { status: "REJECTED" })], () => {});
  assert.equal(stops.get(spec.symbol, spec.lotId), null);
  assert.equal(stops.rejected(spec.symbol, spec.lotId).lifecycle, spec.lifecycle);
});

test("lost modification response never authorizes a duplicate: only fresh matching order terms recover it", async t => {
  const { options, ready } = fixture(t);
  const row = await ready();
  let modified = 0;
  const restart = createBrokerStops({ ...options, request: async () => { modified++; throw new Error("offline"); } });
  await restart.observe([snapshot(row)]);
  await assert.rejects(restart.advance(row, 120), /uncertain/);
  const pending = restart.get(row.symbol, null);
  await assert.rejects(restart.advance(pending, 120), /busy/);
  await restart.observe([snapshot(row)]);
  assert.equal(restart.get(row.symbol, null).state, "uncertain");
  const match = snapshot(row, { triggerPrice: 120, price: 119 });
  await restart.observe([match], undefined, pending.pending.since - 10);
  assert.equal(restart.get(row.symbol, null).trigger, 90);
  const [recovered] = await restart.observe([match]);
  assert.equal(recovered.trigger, 120);
  assert.equal(recovered.state, "armed");
  assert.equal(modified, 1);
});

test("cancel acknowledgement retains ownership; durable terminal survives callback failure and database reopen", async t => {
  const path = `.broker-stops-${randomUUID()}.sqlite`;
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); unlinkSync(path); });
  const options = {
    getSession: () => account, tradingEnabled: () => true,
    request: async (action) => action === "PlaceOrder" ? { stat: "Ok", norenordno: "one" } : { stat: "Ok", result: "one" },
  };
  let stops = createBrokerStops({ db, ...options });
  const row = await stops.arm(spec);
  const [armed] = await stops.observe([snapshot(row)]);
  await stops.disable(armed);
  assert.equal((await stops.observe([snapshot(armed)]))[0].state, "cancelling");
  await assert.rejects(stops.observe([snapshot(armed, { status: "CANCELED" })], () => {
    assert.equal(stops.get(spec.symbol, null).state, "terminal");
    throw new Error("virtual handoff failed");
  }), /handoff failed/);
  db.close();
  db = new DatabaseSync(path);
  stops = createBrokerStops({ db, ...options });
  assert.equal(stops.get(spec.symbol, null).terminal.status, "CANCELED");
  await assert.rejects(stops.arm(spec), /owns/);
  const handled: string[] = [];
  await stops.observe([], (_row, event) => { handled.push(`${event.orderId}:${event.role}`); });
  await stops.observe([], () => assert.fail("duplicate terminal callback"));
  assert.deepEqual(handled, ["one:primary"]);
  const replacement = await stops.arm(spec);
  assert.notEqual(replacement.id, row.id);
  await assert.rejects(stops.exit(armed, 110), /stale/);
});

test("triggered orders cannot trail: manual close after partial fill converts remaining with the broker's TOTAL quantity", async t => {
  const { stops, calls, ready, options } = fixture(t);
  const armed = await ready();
  const restart = createBrokerStops(options);
  await assert.rejects(restart.exit(armed, 90), /stale/);
  const [part] = await restart.observe([snapshot(armed, { status: "PARTIALLY_FILLED", filledQuantity: 25, averageFillPrice: 90 })]);
  assert.equal(part.filledQuantity, 25);
  await assert.rejects(restart.advance(part, 120), /busy/);
  await assert.rejects(restart.exit(part, 90, 50), /untriggered/);
  await assert.rejects(restart.exit(part, 90, 100), /quantity/);
  await restart.exit(part, 90, 75);
  assert.equal(calls[1].fields.qty, "100");
  assert.equal(calls[1].fields.norenordno, armed.orderId);
  assert.equal(calls[1].fields.prctyp, "LMT");
  assert.equal(stops.list().length, 1);
});

test("a split retains the original remainder and never places the selected exit from an ack or stale/wrong order terms", async t => {
  const { stops, calls, ready, options } = fixture(t);
  const groupedSpec = { ...spec, lotId: "anchor-lot", groupId: "ENTRY-1" };
  const row = await ready(groupedSpec);
  await stops.exit(row, 110, 25, "selected-lot-2");
  assert.equal(calls[1].fields.qty, "75");
  assert.equal(calls[1].fields.prctyp, "SL-LMT");
  assert.equal(calls[1].fields.norenordno, row.orderId);
  await stops.observe([snapshot(row)]);
  await stops.observe([snapshot(row, { quantity: 75, triggerPrice: 80 })]);
  const restart = createBrokerStops(options);
  assert.equal(restart.get(spec.symbol, groupedSpec.lotId).partial.selectedLotId, "selected-lot-2");
  const reduced = snapshot(row, { quantity: 75 });
  await Promise.all([restart.observe([reduced]), stops.observe([reduced])]);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].action, "PlaceOrder");
  assert.equal(calls[2].fields.qty, "25");
  assert.equal(calls[2].fields.prctyp, "LMT");
  const splitting = restart.get(spec.symbol, groupedSpec.lotId);
  assert.equal(splitting.orderId, row.orderId);
  assert.equal(splitting.quantity, 75);
  assert.equal(splitting.partial.orderId, "order-3");
  await assert.rejects(restart.exit(splitting, 107), /busy/);
  const child = { ...reduced, orderId: splitting.partial.orderId, quantity: 25, filledQuantity: 25,
    status: "COMPLETE", averageFillPrice: 110, remarks: splitting.partial.remarks, priceType: "LMT" };
  let delivered = 0;
  const [rearmed] = await restart.observe([reduced, child], (current, event) => {
    delivered++;
    assert.equal(current.partial.selectedLotId, "selected-lot-2");
    assert.equal(event.role, "partial_exit");
  });
  assert.equal(delivered, 1);
  assert.equal(rearmed.state, "armed");
  assert.equal(rearmed.quantity, 75);
  assert.equal(rearmed.orderId, row.orderId);
});

test("partly cancelled child blocks automatic action and reports uncovered quantity until the original order terminates", async t => {
  const { stops, ready } = fixture(t);
  const row = await ready();
  await stops.exit(row, 115, 50);
  const reduced = snapshot(row, { quantity: 50 });
  const [split] = await stops.observe([reduced]);
  const child = { ...reduced, orderId: split.partial.orderId, status: "CANCELLED", filledQuantity: 10, averageFillPrice: 114 };
  const events: string[] = [];
  const callback = (_row, event) => { events.push(event.role); };
  const [blocked] = await stops.observe([reduced, child], callback);
  assert.equal(blocked.state, "uncertain");
  assert.equal(blocked.partial.uncoveredQuantity, 40);
  await assert.rejects(stops.advance(blocked, 130), /busy/);
  await stops.observe([{ ...reduced, status: "CANCELLED" }, child], callback);
  assert.deepEqual(events, ["partial_exit", "primary"]);
  assert.equal(stops.list().length, 0);
});

test("primary fill during split never loses ownership of the outstanding child or places another exit", async t => {
  const { stops, calls, ready } = fixture(t);
  const row = await ready();
  await stops.exit(row, 110, 25);
  const reduced = snapshot(row, { quantity: 75 });
  const [split] = await stops.observe([reduced]);
  const done = { ...reduced, status: "COMPLETE", filledQuantity: 75, averageFillPrice: 90 };
  const callbacks: string[] = [];
  const handle = (_row, order) => { callbacks.push(order.role); };
  await stops.observe([done], handle);
  assert.equal(stops.get(row.symbol, null).state, "terminal");
  assert.deepEqual(callbacks, []);
  await stops.observe([{
    ...done, quantity: 25, filledQuantity: 25, orderId: split.partial.orderId, remarks: split.partial.remarks,
  }], handle);
  assert.deepEqual(callbacks, ["partial_exit", "primary"]);
  assert.equal(stops.list().length, 0);
  assert.equal(calls.length, 3);
});

test("broker activation racing a split prevents second submission even after an out-of-order trigger-pending observation", async t => {
  const { stops, calls, ready } = fixture(t);
  const row = await ready();
  await stops.exit(row, 110, 25);
  await stops.observe([snapshot(row, { quantity: 75, status: "OPEN" })]);
  await stops.observe([snapshot(row, { quantity: 75 })]);
  assert.equal(calls.length, 2);
  assert.equal(stops.list()[0].partial.uncoveredQuantity, 25);
});

test("disabled trading between split legs never sends a stale second order", async t => {
  const { stops, calls, ready, disableTrading } = fixture(t);
  const row = await ready();
  await stops.exit(row, 110, 25);
  disableTrading();
  const [blocked] = await stops.observe([snapshot(row, { quantity: 75 })]);
  assert.equal(calls.length, 2);
  assert.equal(blocked.state, "uncertain");
  assert.equal(blocked.partial.uncoveredQuantity, 25);
  assert.equal(blocked.quantity, 75);
});

test("rechecks live position reservations before splitting and retains ownership on validation failure", async t => {
  const { options, ready, calls } = fixture(t);
  const row = await ready();
  const stops = createBrokerStops({ ...options, beforePartialExit: async current => {
    assert.equal(current.quantity, 75);
    assert.equal(current.partial.quantity, 25);
    assert.equal(current.orderId, row.orderId);
    return false;
  } });
  await stops.observe([snapshot(row)]);
  await stops.exit(row, 110, 25);
  const [blocked] = await stops.observe([snapshot(row, { quantity: 75 })]);
  assert.equal(calls.length, 2);
  assert.equal(blocked.state, "uncertain");
  assert.equal(blocked.partial.uncoveredQuantity, 25);
  assert.match(blocked.message, /could not verify/);
});

test("a terminal observation wins the race with a slow partial exit validation", async t => {
  const { options, ready, calls } = fixture(t);
  const row = await ready();
  let resume: () => void;
  const stops = createBrokerStops({ ...options, beforePartialExit: () => new Promise<void>(resolve => { resume = resolve; }) });
  await stops.observe([snapshot(row)]);
  await stops.exit(row, 110, 25);
  const current = snapshot(row, { quantity: 75 });
  const waiting = stops.observe([current]);
  assert.ok(resume);
  await stops.observe([{ ...current, status: "CANCELLED" }], () => {});
  resume();
  await waiting;
  assert.equal(calls.length, 2);
  assert.equal(stops.list().length, 0);
});

test("does not adopt a regressive fill or release a malformed COMPLETE order", async t => {
  const { stops, ready } = fixture(t);
  const row = await ready();
  const partial = { status: "PARTIALLY_FILLED", filledQuantity: 25, averageFillPrice: 91 };
  await stops.observe([snapshot(row, partial)]);
  await stops.observe([snapshot(row)]);
  assert.equal(stops.list()[0].state, "uncertain");
  assert.equal(stops.list()[0].filledQuantity, 25);
  await stops.observe([snapshot(row, { ...partial, status: "COMPLETE" })], () => assert.fail("not filled"));
  assert.equal(stops.list().length, 1);
  let handled = false;
  await stops.observe([snapshot(row, { ...partial, status: "CANCELLED" })], (_row, event) => {
    handled = true;
    assert.equal(event.filledQuantity, 25);
  });
  assert.ok(handled);
  assert.equal(stops.list().length, 0);
});

test("owned stop placement, modification and cancellation use the SDK literal JSON envelope", async t => {
  const { db } = fixture(t);
  const symbol = "M&M +CE!'()*";
  const actions: string[] = [];
  const mock = t.mock.method(axios, "post", async (url, body, config) => {
    const action = url.split("/").pop();
    actions.push(action);
    assert.ok(body.startsWith('jData={"'), "Flattrade expects literal JSON, not form-encoded jData");
    assert.ok(body.endsWith("&jKey=a+b&c"));
    const fields = JSON.parse(body.slice("jData=".length, body.length - "&jKey=a+b&c".length));
    assert.equal(fields.uid, account.userid);
    assert.equal(config.headers["Content-Type"], "application/x-www-form-urlencoded");
    if (action === "CancelOrder") {
      assert.deepEqual(fields, { uid: account.userid, norenordno: "mocked" });
    } else {
      assert.equal(fields.tsym, "M%26M+%2BCE%21%27%28%29%2A");
      assert.equal(fields.prctyp, "SL-LMT");
      assert.equal(fields.trgprc, action === "PlaceOrder" ? "90.00" : "95.00");
      assert.equal(fields.prc, action === "PlaceOrder" ? "89.00" : "94.00");
      if (action === "PlaceOrder") assert.match(fields.remarks, /^sf[0-9a-f]{16}$/);
      else assert.equal(fields.norenordno, "mocked");
    }
    return { data: action === "PlaceOrder" ? { stat: "Ok", norenordno: "mocked" } : { stat: "Ok", result: "mocked" } };
  });
  const stops = createBrokerStops({ db, getSession: () => ({ ...account, usersession: "a+b&c" }), tradingEnabled: () => true });
  const placed = await stops.arm({ ...spec, symbol });
  const [armed] = await stops.observe([snapshot(placed)]);
  await stops.edit(armed, { trigger: 95 });
  const [modified] = await stops.observe([snapshot(armed, { triggerPrice: 95, price: 94 })]);
  await stops.disable(modified);
  assert.deepEqual(actions, ["PlaceOrder", "ModifyOrder", "CancelOrder"]);
  assert.equal(mock.mock.callCount(), 3);
});
