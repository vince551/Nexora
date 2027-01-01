import type { ReactNode } from "react";

type EmployeeLike = {
  id?: string;
  name: string;
  jobTitle?: string | null;
  department?: string | null;
  profileImageData?: string | null;
  user?: { profileImageData?: string | null } | null;
};

function initials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map(part => part[0] ?? "").join("").toUpperCase() || "—";
}

export function EmployeeIdentity({ employee, subtitle, onClick, className = "", size = "md", children }: {
  employee: EmployeeLike;
  subtitle?: string;
  onClick?: () => void;
  className?: string;
  size?: "sm" | "md" | "lg";
  children?: ReactNode;
}) {
  const image = employee.profileImageData ?? employee.user?.profileImageData ?? null;
  const detail = subtitle ?? [employee.jobTitle, employee.department].filter(Boolean).join(" · ");
  const content = <>
    <span className={`nx-identity-avatar nx-identity-avatar-${size}`}>
      {image ? <img src={image} alt="" loading="lazy"/> : initials(employee.name)}
    </span>
    <span className="nx-identity-copy">
      <strong>{employee.name}</strong>
      {detail && <small>{detail}</small>}
      {children}
    </span>
  </>;
  return onClick
    ? <button type="button" className={`nx-employee-identity nx-employee-identity-button ${className}`.trim()} onClick={onClick}>{content}</button>
    : <span className={`nx-employee-identity ${className}`.trim()}>{content}</span>;
}

export function CompanyIdentity({ name, logoData, subtitle, className = "" }: {
  name: string;
  logoData?: string | null;
  subtitle?: string;
  className?: string;
}) {
  return <span className={`nx-company-identity ${className}`.trim()}>
    <span className="nx-company-identity-logo">{logoData ? <img src={logoData} alt="" loading="lazy"/> : <span>{initials(name)}</span>}</span>
    <span className="nx-identity-copy"><strong>{name}</strong>{subtitle && <small>{subtitle}</small>}</span>
  </span>;
}
