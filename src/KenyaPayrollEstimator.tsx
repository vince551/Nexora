import { useState, type FormEvent } from "react";
import { apiRequest } from "./lib/api";

type EmployeeOption = { id: string; name: string; department: string };
type Estimate = {
  grossCashPay: number;
  taxableEmploymentIncome: number;
  deductions: { employeeNssf: number; nssfTier1: number; nssfTier2: number; shif: number; employeeAhl: number; paye: number; registeredPensionContribution: number; postRetirementMedicalContribution: number; total: number };
  employerContributions: { employerNssf: number; employerAhl: number; total: number };
  tax: { taxBeforeRelief: number; personalRelief: number; insuranceRelief: number; paye: number };
  netPay: number;
  employerCost: number;
  assumptions: string[];
};
const kes = (value: number) => new Intl.NumberFormat("en-KE", { style: "currency", currency: "KES", minimumFractionDigits: 2 }).format(value);
const lastDayOfMonth = (value: string) => {
  const parts = value.slice(0, 7).split("-").map(Number);
  return new Date(Date.UTC(parts[0], parts[1], 0)).toISOString().slice(0, 10);
};

export default function KenyaPayrollEstimator({ organizationId, runId, periodStart, periodEnd, employees, onSaved }: {
  organizationId: string;
  runId: string;
  periodStart: string;
  periodEnd: string;
  employees: EmployeeOption[];
  onSaved: () => Promise<void> | void;
}) {
  const period = periodStart.slice(0, 10);
  const supported = /^(2026-(0[2-9]|1[0-2])|2027-01)-01$/.test(period) && periodEnd.slice(0, 10) === lastDayOfMonth(period);
  const [employeeId, setEmployeeId] = useState("");
  const [basicSalary, setBasicSalary] = useState("");
  const [regularAllowances, setRegularAllowances] = useState("0");
  const [bonus, setBonus] = useState("0");
  const [taxableBenefits, setTaxableBenefits] = useState("0");
  const [pensionablePay, setPensionablePay] = useState("");
  const [registeredPension, setRegisteredPension] = useState("0");
  const [postRetirementMedical, setPostRetirementMedical] = useState("0");
  const [mortgageInterest, setMortgageInterest] = useState("0");
  const [insurancePremiums, setInsurancePremiums] = useState("0");
  const [resident, setResident] = useState(true);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function calculate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supported || !employeeId || !basicSalary) return;
    setBusy(true); setError(""); setEstimate(null);
    try {
      const result = await apiRequest<{ estimate: Estimate }>("/api/payroll/kenya/estimate", {
        method: "POST",
        body: JSON.stringify({ payPeriodStart: period, basicSalary: Number(basicSalary), regularCashAllowances: Number(regularAllowances), bonusAndIrregularCashPay: Number(bonus), taxableNonCashBenefits: Number(taxableBenefits), pensionablePay: pensionablePay ? Number(pensionablePay) : undefined, registeredPensionContribution: Number(registeredPension), postRetirementMedicalContribution: Number(postRetirementMedical), mortgageInterest: Number(mortgageInterest), insurancePremiums: Number(insurancePremiums), resident }),
      }, organizationId);
      setEstimate(result.estimate);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not calculate the statutory estimate.");
    } finally { setBusy(false); }
  }

  async function addToDraft() {
    if (!estimate || !employeeId) return;
    setSaving(true); setError("");
    const notes = [
      "KE PAYROLL ESTIMATE 2026/27",
      "NSSF " + estimate.deductions.employeeNssf.toFixed(2),
      "SHIF " + estimate.deductions.shif.toFixed(2),
      "AHL " + estimate.deductions.employeeAhl.toFixed(2),
      "PAYE " + estimate.deductions.paye.toFixed(2),
      "PENSION " + estimate.deductions.registeredPensionContribution.toFixed(2),
      "PRMF " + estimate.deductions.postRetirementMedicalContribution.toFixed(2),
      "NET " + estimate.netPay.toFixed(2),
    ].join(" | ");
    try {
      await apiRequest("/api/payroll-runs/" + runId + "/items", {
        method: "POST",
        body: JSON.stringify({ employeeId, grossPay: estimate.grossCashPay, deductions: estimate.deductions.total, notes, statutoryBreakdown: estimate }),
      }, organizationId);
      setEstimate(null); setBasicSalary(""); setRegularAllowances("0"); setBonus("0"); setTaxableBenefits("0"); setPensionablePay(""); setRegisteredPension("0"); setPostRetirementMedical("0"); setMortgageInterest("0"); setInsurancePremiums("0"); setEmployeeId("");
      await onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not add this estimate to the draft payroll.");
    } finally { setSaving(false); }
  }

  return <section className="panel simple-panel payroll-card ke-payroll-estimator">
    <div className="panel-title"><div><h2>Kenya statutory payroll estimate</h2><p>Calculate employee deductions using the verified 2026 schedule, then add the estimate to this draft run.</p></div><span className="demo-tag">KES · 2026–JAN 2027</span></div>
    {!supported ? <div className="platform-alert" role="status">This calculator currently supports complete monthly payroll periods from February 2026 through January 2027. The selected run must start on the first day and end on the last day of the same month.</div> : <>
      <form className="leave-form" onSubmit={calculate}>
        <label>Employee<select required value={employeeId} onChange={event=>{setEmployeeId(event.target.value);setEstimate(null)}}><option value="">Select employee</option>{employees.map(employee=><option key={employee.id} value={employee.id}>{employee.name} — {employee.department}</option>)}</select></label>
        <label>Basic monthly salary (KES)<input required type="number" min="0" max="999999999.99" step="0.01" value={basicSalary} onChange={event=>{setBasicSalary(event.target.value);setEstimate(null)}}/></label>
        <label>Regular cash allowances (KES)<input type="number" min="0" max="999999999.99" step="0.01" value={regularAllowances} onChange={event=>{setRegularAllowances(event.target.value);setEstimate(null)}}/></label>
        <label>Bonus / irregular cash pay (KES)<input type="number" min="0" max="999999999.99" step="0.01" value={bonus} onChange={event=>{setBonus(event.target.value);setEstimate(null)}}/></label>
        <label>Taxable non-cash benefits (KES)<input type="number" min="0" max="999999999.99" step="0.01" value={taxableBenefits} onChange={event=>{setTaxableBenefits(event.target.value);setEstimate(null)}}/></label>
        <label>NSSF pensionable pay override (KES, optional)<input type="number" min="0" max="999999999.99" step="0.01" value={pensionablePay} onChange={event=>{setPensionablePay(event.target.value);setEstimate(null)}} placeholder="Defaults to basic salary + regular allowances"/></label>
        <label>Registered pension contribution (KES)<input type="number" min="0" max="999999999.99" step="0.01" value={registeredPension} onChange={event=>{setRegisteredPension(event.target.value);setEstimate(null)}}/></label>
        <label>Post-retirement medical fund contribution (KES)<input type="number" min="0" max="999999999.99" step="0.01" value={postRetirementMedical} onChange={event=>{setPostRetirementMedical(event.target.value);setEstimate(null)}}/></label>
        <label>Qualifying mortgage interest (KES)<input type="number" min="0" max="999999999.99" step="0.01" value={mortgageInterest} onChange={event=>{setMortgageInterest(event.target.value);setEstimate(null)}}/></label>
        <label>Qualifying insurance premiums (KES)<input type="number" min="0" max="999999999.99" step="0.01" value={insurancePremiums} onChange={event=>{setInsurancePremiums(event.target.value);setEstimate(null)}}/></label>
        <label className="checkbox-label"><input type="checkbox" checked={resident} onChange={event=>{setResident(event.target.checked);setEstimate(null)}}/> Resident employee (personal relief)</label>
        <button className="btn primary" type="submit" disabled={busy||!employeeId||!basicSalary||Number(basicSalary)<0||Number(regularAllowances)<0||Number(bonus)<0}>{busy?"Calculating…":"Calculate statutory deductions"}</button>
      </form>
      {error&&<div className="platform-error" role="alert">{error}</div>}
      {estimate&&<div className="ke-payroll-result">
        <div className="view-summary"><div><span>Gross cash pay</span><strong>{kes(estimate.grossCashPay)}</strong></div><div><span>Employee deductions</span><strong>{kes(estimate.deductions.total)}</strong></div><div><span>Estimated net pay</span><strong>{kes(estimate.netPay)}</strong></div></div>
        <div className="table-scroll"><table className="payroll-table"><thead><tr><th>DEDUCTION / CONTRIBUTION</th><th>EMPLOYEE</th><th>EMPLOYER</th></tr></thead><tbody>
          <tr><td>NSSF (Tier I + II)</td><td>{kes(estimate.deductions.employeeNssf)}</td><td>{kes(estimate.employerContributions.employerNssf)}</td></tr>
          <tr><td>SHIF</td><td>{kes(estimate.deductions.shif)}</td><td>—</td></tr>
          <tr><td>Affordable Housing Levy</td><td>{kes(estimate.deductions.employeeAhl)}</td><td>{kes(estimate.employerContributions.employerAhl)}</td></tr>
          <tr><td>Registered pension contribution</td><td>{kes(estimate.deductions.registeredPensionContribution)}</td><td>—</td></tr>
          <tr><td>Post-retirement medical fund</td><td>{kes(estimate.deductions.postRetirementMedicalContribution)}</td><td>—</td></tr>
          <tr><td>PAYE after applicable reliefs</td><td>{kes(estimate.deductions.paye)}</td><td>—</td></tr>
          <tr><td>Employer statutory contributions</td><td>—</td><td>{kes(estimate.employerContributions.total)}</td></tr>
        </tbody></table></div>
        <p className="demo-note">Estimated employer cost: <strong>{kes(estimate.employerCost)}</strong>. This preview does not initiate salary payments or file statutory returns.</p>
        <button className="btn primary" type="button" disabled={saving} onClick={()=>void addToDraft()}>{saving?"Adding…":"Add estimate to draft payroll"}</button>
      </div>}
    </>}
    <details className="ke-payroll-assumptions"><summary>Calculation assumptions and exclusions</summary><ul>{(estimate?.assumptions ?? [
      "NSSF Year 4 from February 2026: 6% employee and employer, KES 9,000 lower limit and KES 108,000 upper limit.",
      "SHIF: 2.75% of gross cash employment income, with KES 300 monthly minimum.",
      "AHL: 1.5% employee and 1.5% employer on basic salary plus regular cash allowances; irregular bonus excluded from this base.",
      "PAYE uses KRA monthly-equivalent bands, allowable SHIF/AHL and declared deductions, personal relief and insurance relief.",
      "The estimate excludes arrears, annualization, benefits-in-kind valuation, exemptions, special pension arrangements and statutory filing/remittance."
    ]).map((item,index)=><li key={index}>{item}</li>)}</ul></details>
  </section>;
}
