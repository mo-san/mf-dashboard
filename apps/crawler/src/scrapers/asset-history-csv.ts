import { formatIsoDateKey, getDaysInMonth } from "@mf-dashboard/date-utils";
import type { AssetHistory } from "@mf-dashboard/db/types";
import { parse } from "csv-parse/sync";

export function normalizeHistoryDate(value: string): string {
  const date = value.trim().match(/^(\d{4})([-/])(\d{1,2})\2(\d{1,2})$/);
  const monthEnd = value.trim().match(/^(\d{4})-(\d{1,2})月末$/);
  try {
    if (date) {
      return formatIsoDateKey({
        year: Number(date[1]),
        month: Number(date[3]),
        day: Number(date[4]),
      });
    }
    if (monthEnd) {
      const year = Number(monthEnd[1]);
      const month = Number(monthEnd[2]);
      return formatIsoDateKey({ year, month, day: getDaysInMonth(year, month) });
    }
  } catch {
    // Do not include financial record values in errors.
  }
  throw new Error("Invalid asset history date");
}

function parseAmount(value: string): number {
  if (!/^-?\d+$/.test(value)) throw new Error("Invalid asset history amount");
  const amount = Number(value);
  if (!Number.isSafeInteger(amount)) throw new Error("Asset history amount out of range");
  return amount;
}

export function parseAssetHistoryCsv(csv: string): AssetHistory {
  let records: string[][];
  try {
    records = parse(csv, { bom: true, skip_empty_lines: true }) as string[][];
  } catch {
    // csv-parse errors can include the original record, so do not propagate them.
    throw new Error("Invalid asset history CSV");
  }
  const [headers, ...rows] = records;
  if (!headers || headers.length < 3 || headers[0] !== "日付" || headers[1] !== "合計（円）") {
    throw new Error("Unexpected asset history CSV headers");
  }
  const categories = headers.slice(2).map((header) => {
    if (!header.endsWith("（円）")) throw new Error("Unexpected asset history category header");
    const name = header.slice(0, -3).trim();
    if (!name) throw new Error("Empty asset history category header");
    return name;
  });
  if (new Set(categories).size !== categories.length) {
    throw new Error("Duplicate asset history category headers");
  }
  const dates = new Set<string>();
  const points = rows
    .map((row) => {
      if (row.length !== headers.length) throw new Error("Unexpected asset history column count");
      const date = normalizeHistoryDate(row[0]);
      if (dates.has(date)) throw new Error("Duplicate asset history date");
      dates.add(date);
      return {
        date,
        totalAssets: parseAmount(row[1]),
        change: 0,
        categories: Object.fromEntries(
          categories.map((name, i) => [name, parseAmount(row[i + 2])]),
        ),
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date));
  for (let i = 0; i < points.length; i++) {
    const previous = points[i + 1];
    points[i].change = previous ? points[i].totalAssets - previous.totalAssets : 0;
    if (!Number.isSafeInteger(points[i].change))
      throw new Error("Asset history change out of range");
  }
  return { points };
}

export function validateHistoryCoverage(
  history: AssetHistory,
  dates: readonly string[],
  categories: readonly string[],
): void {
  const expectedDates = dates.map(normalizeHistoryDate).sort();
  const actualDates = history.points.map((point) => point.date).sort();
  const expectedCategories = [...categories].sort();
  if (
    JSON.stringify(actualDates) !== JSON.stringify(expectedDates) ||
    new Set(expectedDates).size !== expectedDates.length ||
    new Set(expectedCategories).size !== expectedCategories.length ||
    history.points.some(
      (point) =>
        JSON.stringify(Object.keys(point.categories).sort()) !== JSON.stringify(expectedCategories),
    )
  ) {
    throw new Error("Asset history CSV coverage differs from history page");
  }
}
