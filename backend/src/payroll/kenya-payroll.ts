export type KenyaPayrollInput = {
  payPeriodStart: string;
  basicSalary: number;
  regularCashAllowances?: number;
  bonusAndIrregularCashPay?: number;
  taxableNonCashBenefits?: number;
  pensionablePay?: number;
  registeredPensionContribution?: number;
  postRetirementMedicalContribution?: number;
  mortgageInterest?: number;
  insurancePremiums?: number;
  resident?: boolean;
};

const money = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const amount = (value: number | undefined, field: string) => {
  const normalized = value ?? 0;
  if (!Number.isFinite(normalized) || normalized < 0) throw new RangeError(`${field} must be a finite, non-negative amount.`);
  return normalized;
};

function progressiveTax(taxableIncome: number) {
  const bands = [
    { limit: 288000 / 12, rate: 0.10 },
    { limit: 100000 / 12, rate: 0.25 },
    { limit: 5612000 / 12, rate: 0.30 },
    { limit: 3600000 / 12, rate: 0.325 },
    { limit: Number.POSITIVE_INFINITY, rate: 0.35 },
  ];
  let remaining = Math.max(0, taxableIncome);
  let tax = 0;
  for (const band of bands) {
    const taxableInBand = Math.min(remaining, band.limit);
    tax += taxableInBand * band.rate;
    remaining -= taxableInBand;
    if (remaining <= 0) break;
  }
  return money(tax);
}

/**
 * Kenya PAYE estimate for monthly salaried employment.
 * Rates are deliberately pinned to the verified 2026 NSSF Year 4 schedule.
 * It is an estimate, not a substitute for KRA payroll filing or professional review.
 */
export function calculateKenyaMonthlyPayroll(input: KenyaPayrollInput) {
  if (!/^(2026-(0[2-9]|1[0-2])|2027-01)-01$/.test(input.payPeriodStart)) {
    throw new RangeError("This calculator supports monthly payroll periods from February 2026 through January 2027. February 2027 onward requires the official Year 5 NSSF limits before calculations can resume.");
  }

  const basicSalary = amount(input.basicSalary, "basicSalary");
  const regularCashAllowances = amount(input.regularCashAllowances, "regularCashAllowances");
  const bonusAndIrregularCashPay = amount(input.bonusAndIrregularCashPay, "bonusAndIrregularCashPay");
  const taxableNonCashBenefits = amount(input.taxableNonCashBenefits, "taxableNonCashBenefits");
  const pensionablePay = amount(input.pensionablePay ?? basicSalary + regularCashAllowances, "pensionablePay");
  const registeredPensionContribution = amount(input.registeredPensionContribution, "registeredPensionContribution");
  const postRetirementMedicalContribution = amount(input.postRetirementMedicalContribution, "postRetirementMedicalContribution");
  const mortgageInterest = amount(input.mortgageInterest, "mortgageInterest");
  const insurancePremiums = amount(input.insurancePremiums, "insurancePremiums");

  const grossCashPay = money(basicSalary + regularCashAllowances + bonusAndIrregularCashPay);
  const ahlableGrossSalary = money(basicSalary + regularCashAllowances);
  const shif = grossCashPay > 0 ? money(grossCashPay < 6000 ? 300 : grossCashPay * 0.0275) : 0;
  const employeeAhl = money(ahlableGrossSalary * 0.015);
  const employerAhl = employeeAhl;

  const nssfPensionablePay = Math.min(pensionablePay, 108000);
  const nssfTier1 = money(Math.min(nssfPensionablePay, 9000) * 0.06);
  const nssfTier2 = money(Math.max(0, nssfPensionablePay - 9000) * 0.06);
  const employeeNssf = money(nssfTier1 + nssfTier2);
  const employerNssf = employeeNssf;

  const allowablePension = Math.min(registeredPensionContribution, 30000);
  const allowablePostRetirementMedical = Math.min(postRetirementMedicalContribution, 15000);
  const allowableMortgageInterest = Math.min(mortgageInterest, 30000);
  const taxableEmploymentIncome = money(Math.max(0,
    grossCashPay + taxableNonCashBenefits - employeeAhl - shif -
    allowablePension - allowablePostRetirementMedical - allowableMortgageInterest
  ));

  const taxBeforeRelief = progressiveTax(taxableEmploymentIncome);
  const personalRelief = input.resident === false ? 0 : 2400;
  const insuranceRelief = money(Math.min(insurancePremiums * 0.15, 5000));
  const paye = money(Math.max(0, taxBeforeRelief - personalRelief - insuranceRelief));

  const employeeDeductions = money(employeeNssf + shif + employeeAhl + paye + registeredPensionContribution + postRetirementMedicalContribution);
  const netPay = money(Math.max(0, grossCashPay - employeeDeductions));
  const employerStatutoryCost = money(employerNssf + employerAhl);

  return {
    currency: "KES",
    payPeriodStart: input.payPeriodStart,
    grossCashPay,
    ahlableGrossSalary,
    taxableEmploymentIncome,
    deductions: {
      employeeNssf,
      nssfTier1,
      nssfTier2,
      shif,
      employeeAhl,
      paye,
      registeredPensionContribution,
      postRetirementMedicalContribution,
      total: employeeDeductions,
    },
    employerContributions: {
      employerNssf,
      employerAhl,
      total: employerStatutoryCost,
    },
    tax: {
      taxBeforeRelief,
      personalRelief,
      insuranceRelief,
      paye,
    },
    netPay,
    employerCost: money(grossCashPay + employerStatutoryCost),
    assumptions: [
      "NSSF Year 4 rates apply from February 2026: 6% employee and employer, KES 9,000 lower limit and KES 108,000 upper limit.",
      "SHIF follows the KRA calculator: KES 300 for gross monthly employment income below KES 6,000, otherwise 2.75%.",
      "AHL is 1.5% each for employee and employer on basic salary plus regular cash allowances; irregular bonuses are excluded from this AHL base.",
      "PAYE applies KRA monthly-equivalent tax bands, employee AHL and SHIF deductions, declared allowable pension, post-retirement medical and mortgage-interest deductions, personal relief and declared insurance relief.",
      "NSSF is shown as a payroll deduction and employer cost; it is not subtracted from PAYE taxable income in this implementation.",
      "This estimate does not cover arrears, annualization, expatriate rules, benefits-in-kind valuation, disability exemptions, tax-exemption certificates, pension scheme-specific limits or statutory filing/remittance."
    ],
  };
}
