import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { Request, Response } from "express";
import { requireInternalToken } from "../src/middleware/requireInternalToken.js";

test("internal access requires the configured token", () => {
  const secret = "a".repeat(32);
  const middleware = requireInternalToken(secret);
  const cases: Array<[string | undefined, boolean]> = [
    [undefined, false],
    ["wrong", false],
    ["b".repeat(32), false],
    [secret, true],
  ];
  for (const [provided, allowed] of cases) {
    let status;
    let continued = false;
    middleware(
      { headers: { "x-steadfast-internal-token": provided } } as unknown as Request,
      {
        status(code) { status = code; return this; },
        json() {},
      } as Response,
      () => { continued = true; }
    );
    assert.equal(continued, allowed);
    if (!allowed) assert.equal(status, 403);
  }
});
