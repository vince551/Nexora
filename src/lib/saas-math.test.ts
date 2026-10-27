import { describe, expect, it } from "vitest";
import { annualSubscriptionPrice, attendanceHours, departmentDistribution, revenueSummary } from "./saas-math";

describe("SaaS and workforce calculations", () => {
  it("calculates an annual price after discount", () => {
    expect(annualSubscriptionPrice(500, 15)).toBe(5100);
    expect(() => annualSubscriptionPrice(500, 101)).toThrow(RangeError);
  });

  it("calculates revenue and profit", () => {
    expect(revenueSummary(30, 500, 4000)).toMatchObject({
      monthlyRevenueKes: 15000,
      annualizedRevenueKes: 180000,
      monthlyProfitKes: 11000,
      profitMarginPercent: 73.33,
    });
  });

  it("calculates hours including overnight shifts and unpaid breaks", () => {
    expect(attendanceHours("08:00", "17:00", 60)).toBe(8);
    expect(attendanceHours("22:00", "06:00", 30)).toBe(7.5);
  });

  it("calculates department distribution", () => {
    expect(departmentDistribution(["Engineering", "People", "Engineering", " "])).toEqual([
      { department: "Engineering", count: 2, percent: 50 },
      { department: "People", count: 1, percent: 25 },
      { department: "Unassigned", count: 1, percent: 25 },
    ]);
  });
});
