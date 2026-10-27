export function percentage(numerator: number, denominator: number): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || numerator < 0 || denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 10_000) / 100;
}

export function annualSubscriptionPrice(monthlyPriceKes: number, discountPercent = 0): number {
  if (!Number.isFinite(monthlyPriceKes) || monthlyPriceKes < 0) {
    throw new RangeError("Monthly price must be non-negative.");
  }
  if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) {
    throw new RangeError("Discount must be between 0 and 100 percent.");
  }
  return Math.round(monthlyPriceKes * 12 * (1 - discountPercent / 100));
}

export function revenueSummary(payingOrganizations: number, monthlyPriceKes: number, monthlyCostsKes = 0) {
  if (![payingOrganizations, monthlyPriceKes, monthlyCostsKes].every(Number.isFinite)
    || payingOrganizations < 0 || monthlyPriceKes < 0 || monthlyCostsKes < 0) {
    throw new RangeError("Customers, price and costs must be non-negative numbers.");
  }
  const monthlyRevenueKes = Math.round(payingOrganizations * monthlyPriceKes);
  const monthlyProfitKes = monthlyRevenueKes - Math.round(monthlyCostsKes);
  return {
    monthlyRevenueKes,
    annualizedRevenueKes: monthlyRevenueKes * 12,
    monthlyCostsKes: Math.round(monthlyCostsKes),
    monthlyProfitKes,
    profitMarginPercent: monthlyRevenueKes > 0
      ? percentage(Math.max(0, monthlyProfitKes), monthlyRevenueKes)
      : 0,
  };
}

export function attendanceHours(clockIn: string, clockOut: string, unpaidBreakMinutes = 0): number {
  const parse = (value: string) => {
    const match = /^(\d{2}):(\d{2})$/.exec(value);
    if (!match) throw new RangeError("Time must use HH:mm format.");
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (hours > 23 || minutes > 59) throw new RangeError("Invalid time.");
    return hours * 60 + minutes;
  };
  if (!Number.isFinite(unpaidBreakMinutes) || unpaidBreakMinutes < 0 || unpaidBreakMinutes > 24 * 60) {
    throw new RangeError("Break minutes must be between 0 and 1440.");
  }
  const start = parse(clockIn);
  const end = parse(clockOut);
  let workedMinutes = end - start;
  if (workedMinutes < 0) workedMinutes += 24 * 60;
  workedMinutes = Math.max(0, workedMinutes - unpaidBreakMinutes);
  return Math.round((workedMinutes / 60) * 100) / 100;
}

export function departmentDistribution(departments: Array<string | null | undefined>) {
  const counts: Record<string, number> = {};
  for (const value of departments) {
    const name = value?.trim() || "Unassigned";
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return Object.entries(counts)
    .map(([department, count]) => ({ department, count, percent: percentage(count, departments.length) }))
    .sort((a, b) => b.count - a.count);
}
