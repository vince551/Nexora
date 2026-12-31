import test from "node:test";
import assert from "node:assert/strict";
import { calculateKenyaMonthlyPayroll } from "../src/payroll/kenya-payroll.ts";

test("calculates 2026 NSSF Year 4 tiers and matched employer contribution", () => {
  const result = calculateKenyaMonthlyPayroll({ payPeriodStart: "2026-02-01", basicSalary: 108000 });
  assert.equal(result.deductions.employeeNssf, 6480);
  assert.equal(result.deductions.nssfTier1, 540);
  assert.equal(result.deductions.nssfTier2, 5940);
  assert.equal(result.employerContributions.employerNssf, 6480);
});


test("keeps the verified Year 4 schedule for January 2027 before the Year 5 change", () => {
  const result = calculateKenyaMonthlyPayroll({ payPeriodStart: "2027-01-01", basicSalary: 108000 });
  assert.equal(result.deductions.employeeNssf, 6480);
  assert.equal(result.deductions.nssfTier1, 540);
  assert.equal(result.deductions.nssfTier2, 5940);
  assert.equal(result.employerContributions.employerNssf, 6480);
});

test("caps NSSF at the 2026 upper earnings limit", () => {
  const result = calculateKenyaMonthlyPayroll({ payPeriodStart: "2026-03-01", basicSalary: 250000 });
  assert.equal(result.deductions.employeeNssf, 6480);
});

test("applies the KES 300 SHIF minimum until 2.75% of gross exceeds the minimum", () => {
  const belowThreshold = calculateKenyaMonthlyPayroll({ payPeriodStart: "2026-02-01", basicSalary: 5000 });
  const atSixThousand = calculateKenyaMonthlyPayroll({ payPeriodStart: "2026-02-01", basicSalary: 6000 });
  const aboveMinimum = calculateKenyaMonthlyPayroll({ payPeriodStart: "2026-02-01", basicSalary: 12000 });
  assert.equal(belowThreshold.deductions.shif, 300);
  assert.equal(atSixThousand.deductions.shif, 300);
  assert.equal(aboveMinimum.deductions.shif, 330);
});

test("calculates SHIF and AHL using their distinct gross-pay bases", () => {
  const result = calculateKenyaMonthlyPayroll({
    payPeriodStart: "2026-04-01",
    basicSalary: 80000,
    regularCashAllowances: 20000,
    bonusAndIrregularCashPay: 10000,
  });
  assert.equal(result.deductions.shif, 3025);
  assert.equal(result.deductions.employeeAhl, 1500);
  assert.equal(result.employerContributions.employerAhl, 1500);
});

test("applies resident personal relief and non-resident exclusion", () => {
  const resident = calculateKenyaMonthlyPayroll({ payPeriodStart: "2026-05-01", basicSalary: 50000 });
  const nonResident = calculateKenyaMonthlyPayroll({ payPeriodStart: "2026-05-01", basicSalary: 50000, resident: false });
  assert.equal(resident.tax.personalRelief, 2400);
  assert.equal(nonResident.tax.personalRelief, 0);
  assert.equal(nonResident.tax.paye - resident.tax.paye, 2400);
});

test("caps declared PAYE deductions at published monthly limits", () => {
  const result = calculateKenyaMonthlyPayroll({
    payPeriodStart: "2026-06-01",
    basicSalary: 120000,
    registeredPensionContribution: 40000,
    postRetirementMedicalContribution: 20000,
    mortgageInterest: 35000,
    insurancePremiums: 50000,
  });
  assert.equal(result.tax.insuranceRelief, 5000);
  assert.equal(result.taxableEmploymentIncome, 120000 - result.deductions.employeeAhl - result.deductions.shif - 30000 - 15000 - 30000);
});

test("rejects unsupported periods and invalid amounts rather than applying stale rates", () => {
  assert.throws(() => calculateKenyaMonthlyPayroll({ payPeriodStart: "2026-01-01", basicSalary: 10000 }), /February 2026 through January 2027/);
  assert.throws(() => calculateKenyaMonthlyPayroll({ payPeriodStart: "2026-02-01", basicSalary: -1 }), /non-negative/);
});
