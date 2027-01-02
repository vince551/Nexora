import { ArrowRight, Mail, ShieldCheck, UserPlus } from "lucide-react";

type Props = { organizationId: string };

export default function EmployeeAccessSection({ organizationId }: Props) {
  void organizationId;
  return <section className="workspace-view">
    <div className="view-intro"><div><h2>Employee access</h2><p>Employees join your Nexora workspace through a private invitation sent by an authorised HR team member or administrator.</p></div><span className="status active">Invitation-only</span></div>
    <div className="panel simple-panel">
      <div className="view-intro"><div><span className="eyebrow">SECURE ACCOUNT ACTIVATION</span><h3>Invite employees individually</h3><p>Each invitation is tied to the employee’s saved work email, can only be used once and expires after seven days.</p></div><span className="metric-icon green"><Mail size={19}/></span></div>
      <ol className="employee-invitation-steps">
        <li><span><UserPlus size={17}/></span><div><strong>1. Add the employee</strong><p>Open the Employees page and create the employee record with their correct work email.</p></div></li>
        <li><span><Mail size={17}/></span><div><strong>2. Send the secure invitation</strong><p>Choose Invite employee from that employee’s record. Nexora sends their private activation link by email.</p></div></li>
        <li><span><ShieldCheck size={17}/></span><div><strong>3. Employee activates their account</strong><p>The employee opens the link, confirms their name and creates a password. Their account is linked to the existing employee record automatically.</p></div></li>
      </ol>
      <div className="settings-actions"><button className="btn primary" onClick={() => window.dispatchEvent(new CustomEvent("nexora:navigate", { detail: "Employees" }))}>Open employee directory <ArrowRight size={15}/></button></div>
    </div>
    <p className="demo-banner"><ShieldCheck size={15}/> Public join codes and open self-registration are disabled in the employee experience. Only authorised workspace staff can issue invitations, and each invitation is single-use.</p>
  </section>;
}
