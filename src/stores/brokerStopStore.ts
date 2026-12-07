import type { DatabaseSync } from "node:sqlite";
import type { PositionSide } from "../types/domain.js";

export interface BrokerStopSpec {
  symbol: string;
  lotId: string | null;
  groupId?: string | null;
  exchange: string;
  product: string;
  instrument: string;
  lifecycle: string;
  side: PositionSide;
  quantity: number;
  trigger: number;
  limit?: number | null;
  target: number | null;
  step: number | null;
  tick: number;
}

export type StopEdit = Partial<Pick<BrokerStopSpec, "quantity" | "trigger" | "limit" | "target" | "step">>;
export interface StopOrderObservation {
  orderId: string;
  tsym: string;
  exch: string;
  prd: string;
  side: string;
  status: string;
  quantity: number | null;
  filledQuantity: number;
  averageFillPrice: number | null;
  remarks?: string;
  priceType?: string;
  triggerPrice?: number | string | null;
  price?: number | string | null;
  ret?: string;
}

export interface StopTerminal extends StopOrderObservation {
  role: "primary" | "partial_exit";
}

export interface BrokerStopRow extends BrokerStopSpec {
  id: string;
  version: number;
  account: string;
  orderId: string | null;
  filledQuantity: number;
  activated: boolean;
  identityConflict?: boolean;
  tick: number;
  state: "placing" | "armed" | "modifying" | "cancelling" | "exiting" |
    "splitting" | "working" | "uncertain" | "terminal" | "released";
  message: string | null;
  remarks: string;
  kind?: "emergency_exit";
  pending: { kind: "place" | "edit" | "cancel" | "exit" | "reduce"; since: number; edit?: StopEdit; price?: number } | null;
  partial: {
    quantity: number;
    price: number;
    remarks: string;
    orderId: string | null;
    selectedLotId?: string;
    requestedAt: number;
    uncoveredQuantity?: number;
    stage: "reducing" | "placing" | "open" | "blocked";
    terminal?: StopTerminal;
  } | null;
  terminal: StopTerminal | null;
}

export function stopError(status: number, message: string, code?: "BROKER_REJECTED" | "BROKER_UNCERTAIN") {
  return Object.assign(new Error(message), { status, code });
}

export function createBrokerStopStore(db: DatabaseSync) {
  // Rows exist for the entire ownership interval, including outstanding broker
  // requests and terminal callbacks. CAS includes the UUID to prevent ABA.
  db.exec(`CREATE TABLE IF NOT EXISTS broker_stop (
    id TEXT PRIMARY KEY, symbol TEXT NOT NULL, scope TEXT NOT NULL,
    version INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(symbol, scope)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS broker_stop_rejection (
    symbol TEXT NOT NULL, scope TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(symbol, scope)
  )`);
  const select = db.prepare("SELECT data FROM broker_stop WHERE symbol=? AND scope=?");
  const selectSymbol = db.prepare("SELECT data FROM broker_stop WHERE symbol=? ORDER BY scope");
  const selectAll = db.prepare("SELECT data FROM broker_stop ORDER BY symbol,scope");
  const insert = db.prepare("INSERT INTO broker_stop(id,symbol,scope,version,data) VALUES(?,?,?,?,?)");
  const update = db.prepare("UPDATE broker_stop SET data=?,version=? WHERE id=? AND version=?");
  const remove = db.prepare("DELETE FROM broker_stop WHERE id=? AND version=?");
  const selectRejection = db.prepare("SELECT data FROM broker_stop_rejection WHERE symbol=? AND scope=?");
  const removeRejection = db.prepare("DELETE FROM broker_stop_rejection WHERE symbol=? AND scope=?");
  const saveRejection = db.prepare(`INSERT OR REPLACE INTO broker_stop_rejection(symbol,scope,data) VALUES(?,?,?)`);
  const decode = (row: Record<string, unknown> | undefined): BrokerStopRow | null =>
    row ? JSON.parse(String(row.data)) : null;

  function transaction<T>(work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return {
    list: (symbol?: string): BrokerStopRow[] =>
      (symbol === undefined ? selectAll.all() : selectSymbol.all(symbol)).map(decode),
    get: (symbol: string, lotId: string | null) => decode(select.get(symbol, lotId ?? "")),
    rejected: (symbol: string, lotId: string | null) => decode(selectRejection.get(symbol, lotId ?? "")),
    insert(row: BrokerStopRow) {
      return transaction(() => {
        const scopes = selectSymbol.all(row.symbol).map(decode);
        if (scopes.some(other => row.kind === "emergency_exit" || other.kind === "emergency_exit" ||
            other.lotId === null || row.lotId === null || other.lotId === row.lotId ||
            other.groupId && other.groupId === row.groupId)) {
          throw stopError(409, "Broker protection already owns this position or lot");
        }
        if (row.kind === "emergency_exit") {
          const rejected = decode(selectRejection.get(row.symbol, row.lotId ?? ""));
          if (!rejected || rejected.account !== row.account || rejected.lifecycle !== row.lifecycle ||
              rejected.groupId !== row.groupId || rejected.side !== row.side || rejected.instrument !== row.instrument ||
              rejected.exchange !== row.exchange || rejected.product !== row.product || row.quantity > rejected.quantity) {
            throw stopError(409, "No definite protection rejection for this position lifecycle and lot group");
          }
        } else {
          removeRejection.run(row.symbol, row.lotId ?? "");
        }
        insert.run(row.id, row.symbol, row.lotId ?? "", row.version, JSON.stringify(row));
        return row;
      });
    },
    replace(row: BrokerStopRow, patch: Partial<BrokerStopRow>) {
      const next = { ...row, ...patch, version: row.version + 1 };
      if (!update.run(JSON.stringify(next), next.version, row.id, row.version).changes) {
        throw stopError(409, "Broker protection changed; refresh before acting");
      }
      return next;
    },
    release(row: BrokerStopRow) {
      if (!remove.run(row.id, row.version).changes) throw stopError(409, "Broker protection changed");
      return { ...row, state: "released" as const, version: row.version + 1 };
    },
    recordRejection(row: BrokerStopRow) {
      if (!remove.run(row.id, row.version).changes) throw stopError(409, "Broker protection changed");
      saveRejection.run(row.symbol, row.lotId ?? "", JSON.stringify(row));
    },
    rejectPlacement(row: BrokerStopRow) {
      return transaction(() => this.recordRejection(row));
    },
    transaction,
  };
}
