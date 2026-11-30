import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { Request, Response } from "express";
import { requireAllowedOrigin } from "../src/middleware/requireAllowedOrigin.js";

test("production mutations require the configured browser origin", () => {
  const middleware = requireAllowedOrigin("https://trade.example.com");
  const cases: Array<[string, string | undefined, boolean]> = [
    ["POST", "https://trade.example.com", true],
    ["POST", "https://other.example.com", false],
    ["POST", undefined, false],
    ["GET", undefined, true],
    ["OPTIONS", undefined, true],
  ];
  for (const [method, origin, allowed] of cases) {
    let status;
    let continued = false;
    middleware(
      { method, headers: { origin } } as Request,
      {
        status(code) { status = code; return this; },
        json() {},
      } as Response,
      () => { continued = true; }
    );
    assert.equal(continued, allowed, `${method} ${origin}`);
    if (!allowed) assert.equal(status, 403);
  }
});
