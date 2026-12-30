import { describe, expect, it, vi } from "vitest";

import {
  hasSqlState,
  isDeadlockError,
  isReservationLimitError,
  isRpcRaisedError,
  isSlotTakenError,
  retryOnceOnDeadlock,
} from "./db-errors";

describe("hasSqlState: SQLSTATE の一致判定", () => {
  it("code が一致する文字列の object なら true", () => {
    expect(hasSqlState({ code: "23P01" }, "23P01")).toBe(true);
  });

  it("code が違う object なら false", () => {
    expect(hasSqlState({ code: "23505" }, "23P01")).toBe(false);
  });

  it("code を持たない object なら false", () => {
    expect(hasSqlState({}, "23P01")).toBe(false);
    expect(hasSqlState({ message: "23P01" }, "23P01")).toBe(false);
  });

  it("null / undefined / 文字列 / 数値なら false", () => {
    expect(hasSqlState(null, "23P01")).toBe(false);
    expect(hasSqlState(undefined, "23P01")).toBe(false);
    expect(hasSqlState("23P01", "23P01")).toBe(false);
    expect(hasSqlState(23505, "23505")).toBe(false);
  });

  it("code が文字列でない object なら false", () => {
    expect(hasSqlState({ code: 23505 }, "23505")).toBe(false);
    expect(hasSqlState({ code: null }, "23P01")).toBe(false);
    expect(hasSqlState({ code: ["23P01"] }, "23P01")).toBe(false);
  });

  it("Error インスタンスに code を付けたものも判定できる", () => {
    const error = Object.assign(new Error("conflict"), { code: "23P01" });
    expect(hasSqlState(error, "23P01")).toBe(true);
    expect(hasSqlState(error, "P0001")).toBe(false);
    expect(hasSqlState(new Error("network"), "23P01")).toBe(false);
  });
});

describe("isRpcRaisedError: RPCが raise した業務エラーの判定", () => {
  it("SQLSTATE P0001 のエラーをRPCの業務エラーと判定する", () => {
    expect(isRpcRaisedError({ code: "P0001" })).toBe(true);
  });

  it("それ以外のエラーはRPCの業務エラーではない", () => {
    expect(isRpcRaisedError({ code: "23P01" })).toBe(false);
    expect(isRpcRaisedError({ code: "R0001" })).toBe(false);
    expect(isRpcRaisedError({ code: "42501" })).toBe(false); // 権限なし(forbidden)
    expect(isRpcRaisedError(null)).toBe(false);
    expect(isRpcRaisedError(new Error("network"))).toBe(false);
  });
});

describe("isSlotTakenError: EXCLUDE制約違反の判定", () => {
  it("SQLSTATE 23P01 のエラーを枠埋まりと判定する(ADR-004)", () => {
    expect(isSlotTakenError({ code: "23P01" })).toBe(true);
  });

  it("それ以外のエラーは枠埋まりではない", () => {
    expect(isSlotTakenError({ code: "P0001" })).toBe(false);
    expect(isSlotTakenError(null)).toBe(false);
    expect(isSlotTakenError(new Error("network"))).toBe(false);
  });
});

describe("isReservationLimitError: 1人あたりの予約上限超過の判定", () => {
  it("SQLSTATE R0001 のエラーを予約上限超過と判定する", () => {
    expect(isReservationLimitError({ code: "R0001" })).toBe(true);
  });

  it("それ以外のエラーは予約上限超過ではない", () => {
    expect(isReservationLimitError({ code: "23P01" })).toBe(false);
    expect(isReservationLimitError({ code: "P0001" })).toBe(false);
    expect(isReservationLimitError(null)).toBe(false);
    expect(isReservationLimitError(new Error("network"))).toBe(false);
  });
});

describe("isDeadlockError: デッドロックで取り消されたことの判定", () => {
  it("SQLSTATE 40P01 のエラーをデッドロックと判定する", () => {
    expect(isDeadlockError({ code: "40P01" })).toBe(true);
  });

  it("それ以外のエラーはデッドロックではない", () => {
    expect(isDeadlockError({ code: "23P01" })).toBe(false);
    expect(isDeadlockError({ code: "40001" })).toBe(false);
    expect(isDeadlockError(null)).toBe(false);
    expect(isDeadlockError(new Error("network"))).toBe(false);
  });
});

describe("retryOnceOnDeadlock: デッドロックのときだけ1回やり直す", () => {
  const deadlock = { data: null, error: { code: "40P01" } };
  const slotTaken = { data: null, error: { code: "23P01" } };
  const success = { data: "予約ID", error: null };

  it("成功したら、やり直さずにその結果を返す", async () => {
    const run = vi.fn().mockResolvedValueOnce(success);
    expect(await retryOnceOnDeadlock(run)).toBe(success);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("枠埋まり(23P01)なら、やり直さずにその結果を返す", async () => {
    const run = vi.fn().mockResolvedValueOnce(slotTaken);
    expect(await retryOnceOnDeadlock(run)).toBe(slotTaken);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("デッドロックのあとで枠が埋まっていたら、枠埋まりの結果を返す", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce(deadlock)
      .mockResolvedValueOnce(slotTaken);
    expect(await retryOnceOnDeadlock(run)).toBe(slotTaken);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("デッドロックのあとで枠が空いていたら、成功の結果を返す", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce(deadlock)
      .mockResolvedValueOnce(success);
    expect(await retryOnceOnDeadlock(run)).toBe(success);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("やり直してもデッドロックなら、2回であきらめてその結果を返す", async () => {
    const run = vi.fn().mockResolvedValue(deadlock);
    expect(await retryOnceOnDeadlock(run)).toBe(deadlock);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("例外が投げられたら、保存されたか分からないのでやり直さない", async () => {
    const run = vi.fn().mockRejectedValue(new Error("network"));
    await expect(retryOnceOnDeadlock(run)).rejects.toThrow("network");
    expect(run).toHaveBeenCalledTimes(1);
  });
});
