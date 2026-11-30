export type PositionSide = "long" | "short";

export type RiskMode = "static" | "trailing_sl" | "target_trail";

export type RiskMonitor = "server" | "ui";

export interface BrokerSession {
  usersession: string;
  userid: string;
  expiresAt?: number;
}

export interface StoredCredentials {
  flattrade: BrokerSession;
  shoonya: BrokerSession;
}

export interface BrokerPositionSnapshot {
  tsym: string;
  exch: string;
  prd: string;
  netqty: string | number;
  daybuyqty: string | number;
  daysellqty: string | number;
  cfbuyqty: string | number;
  cfsellqty: string | number;
}

export interface BrokerTradeExecution {
  tsym: string;
  exch: string;
  prd: string;
  norenordno: string;
  flid: string;
  trantype: "B" | "S";
  flqty: string | number;
  flprc: string | number;
  fltm: string;
}

export interface SymbolStrike {
  tradingSymbol: string;
  securityId: string;
  expiryDate: string;
  strikePrice: string;
  lotSize?: number | null;
}

export interface ReconciliationPositionMetrics {
  side: PositionSide;
  netQuantity: number;
  openingOrderId: string;
  openingFillId: string;
  openingPrice: number;
  averageEntryPrice: number | null;
}

export type OpeningFillResult =
  | { status: "flat" }
  | {
      status: "open";
      side: PositionSide;
      quantity: number;
      openingOrderId: string;
      openingFillId: string;
      openingPrice: number;
    };

export interface RiskRule {
  tsym: string;
  instrument: string;
  side: PositionSide;
  entry: number;
  mode: RiskMode;
  slPrice: number | null;
  slPoints: number | null;
  targetPrice: number | null;
  trailPoints: number | null;
  status: string;
  message: string | null;
  rev: number;
  updatedAt: number;
  monitor: RiskMonitor;
}
