import { describe, expect, test } from "vitest";
import {
  normalizeHistoryDate,
  parseAssetHistoryCsv,
  validateHistoryCoverage,
} from "./asset-history-csv.js";

const header = '"日付","合計（円）","Category A（円）","Category B（円）"';

describe("normalizeHistoryDate", () => {
  test.each([
    ["2024/2/29", "2024-02-29"],
    ["2024-02月末", "2024-02-29"],
    ["2023-02月末", "2023-02-28"],
    ["2024-12-31", "2024-12-31"],
  ])("%s を保存先の日付キーに合わせる", (value, expected) => {
    expect(normalizeHistoryDate(value)).toBe(expected);
  });
  test.each([
    "",
    "2023/02/29",
    "2024/13/01",
    "2024/00/01",
    "2024/01/00",
    "2024/04/31",
    "2024-13月末",
    "01/01",
    "2024/01-01",
    "2024/01/01 suffix",
  ])("無効な日付を拒否する: %s", (value) => {
    expect(() => normalizeHistoryDate(value)).toThrow("Invalid asset history date");
  });
});

describe("parseAssetHistoryCsv", () => {
  test("BOM・CRLF・末尾改行を受け入れ、日付降順・カテゴリ対応・前回差分を保持する", () => {
    expect(
      parseAssetHistoryCsv(
        `\uFEFF${header}\r\n"2024/01/01","0","-5","5"\r\n"2024/02/29","30","10","20"\r\n`,
      ),
    ).toEqual({
      points: [
        {
          date: "2024-02-29",
          totalAssets: 30,
          change: 30,
          categories: { "Category A": 10, "Category B": 20 },
        },
        {
          date: "2024-01-01",
          totalAssets: 0,
          change: 0,
          categories: { "Category A": -5, "Category B": 5 },
        },
      ],
    });
  });
  test("カテゴリ名中の括弧を保持する", () => {
    const history = parseAssetHistoryCsv("日付,合計（円）,Category (A)（円）\n2024/01/01,1,1");
    expect(history.points[0].categories).toEqual({ "Category (A)": 1 });
  });
  test("ヘッダーだけなら空履歴を返す", () => {
    expect(parseAssetHistoryCsv(header)).toEqual({ points: [] });
  });
  test.each([
    "",
    "<html>Sign in</html>",
    "Date,Total,Category",
    "日付,合計（円）,Category",
    "日付,合計（円）,（円）",
    "日付,合計（円）,A（円）,A（円）",
    `${header}\n2024/01/01,1,1`,
    `${header}\n2024/01/01,1,1,0,0`,
    `${header}\n2024/01/01,1,1,0\n2024-01-01,1,1,0`,
    `${header}\n2024/02/30,1,1,0`,
    `${header}\n"unterminated`,
  ])("不正な形式や日付の重複を拒否する", (csv) => {
    expect(() => parseAssetHistoryCsv(csv)).toThrow(/asset history/i);
  });
  test.each(["", "NaN", "1.5", "1abc", "1,000", "9007199254740992"])(
    "金額をゼロへ置き換えず拒否する: %s",
    (amount) => {
      expect(() => parseAssetHistoryCsv(`${header}\n2024/01/01,"${amount}",0,0`)).toThrow("amount");
      expect(() => parseAssetHistoryCsv(`${header}\n2024/01/01,0,"${amount}",0`)).toThrow("amount");
    },
  );
  test("パーサー例外に元のレコードを含めない", () => {
    expect(() => parseAssetHistoryCsv(`${header}\n"PRIVATE_RECORD`)).toThrow(
      /^Invalid asset history CSV$/,
    );
  });
});

describe("validateHistoryCoverage", () => {
  const history = parseAssetHistoryCsv(`${header}\n2024/02/29,10,5,5\n2024/01/31,0,0,0`);
  test("HTMLの月末表示とCSVの日付を照合し、列の並び替えを許容する", () => {
    expect(() =>
      validateHistoryCoverage(history, ["2024-01月末", "2024-02-29"], ["Category B", "Category A"]),
    ).not.toThrow();
  });
  test.each([
    { dates: ["2024-02-29"], categories: ["Category A", "Category B"] },
    { dates: ["2024-02-29", "2024-02-29"], categories: ["Category A", "Category B"] },
    { dates: ["2024-02-29", "2024-01-31"], categories: ["Category A"] },
    { dates: ["2024-02-29", "2024-01-31"], categories: ["Category A", "Category A"] },
  ])("取得範囲・カテゴリの不一致を拒否する", ({ dates, categories }) => {
    expect(() => validateHistoryCoverage(history, dates, categories)).toThrow("coverage");
  });
  test("空のCSVが既存の履歴を置き換えない", () => {
    expect(() => validateHistoryCoverage({ points: [] }, ["2024-01-31"], ["Category A"])).toThrow(
      "coverage",
    );
    expect(() => validateHistoryCoverage({ points: [] }, [], ["Category A"])).not.toThrow();
  });
});
