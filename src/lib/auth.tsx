import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { apiRequest, authRequest, refreshAccessToken, setAccessToken } from "./api";

export type NexoraUser = { id: string; name: string; email: string };
export type NexoraOrganization = { id: string; name: string; slug: string; role: string; logoData?: string | null };
type AuthResponse = { success: boolean; accessToken: string; user: NexoraUser; organization?: NexoraOrganization; organizations?: NexoraOrganization[] };
type AuthContextValue = {
  user: NexoraUser | null;
  organizations: NexoraOrganization[];
  activeOrganization: NexoraOrganization | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (name: string, email: string, password: string, organizationName: string) => Promise<void>;
  acceptInvitation: (token: string, name: string, password: string) => Promise<void>;
  acceptExistingInvitation: (token: string) => Promise<void>;
  logout: () => Promise<void>;
  updateProfile: (name: string, email: string) => Promise<void>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  updateOrganizationName: (organizationId: string, name: string) => void;
  selectOrganization: (organizationId: string) => void;
  createOrganization: (name: string) => Promise<void>;
  updateOrganizationLogo: (organizationId: string, logoData: string | null) => void;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<NexoraUser | null>(null);
  const [organizations, setOrganizations] = useState<NexoraOrganization[]>([]);
  const [activeOrganization, setActiveOrganization] = useState<NexoraOrganization | null>(null);
  const [loading, setLoading] = useState(true);

  function applySession(data: AuthResponse) {
    setAccessToken(data.accessToken);
    setUser(data.user);
    const orgs = data.organizations ?? (data.organization ? [data.organization] : []);
    setOrganizations(orgs);
    setActiveOrganization((current) => orgs.find((org) => org.id === current?.id) ?? orgs[0] ?? null);
  }

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const token = await refreshAccessToken();
        if (!token || !alive) return;
        const data = await apiRequest<{ user: NexoraUser; organizations: NexoraOrganization[] }>("/api/auth/me");
        if (!alive) return;
        setUser(data.user);
        setOrganizations(data.organizations);
        setActiveOrganization(data.organizations[0] ?? null);
      } catch {
        setAccessToken(null);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, []);

  async function login(email: string, password: string) {
    const data = await authRequest<AuthResponse>("/api/auth/login", { email, password });
    applySession(data);
  }
  async function register(name: string, email: string, password: string, organizationName: string) {
    const data = await authRequest<AuthResponse>("/api/auth/register", { name, email, password, organizationName });
    applySession(data);
  }
  async function acceptInvitation(token: string, name: string, password: string) {
    const data = await authRequest<AuthResponse>("/api/auth/accept-invitation", { token, name, password });
    applySession(data);
  }
  async function acceptExistingInvitation(token: string) {
    const accepted = await apiRequest<{ organization: { id: string } }>("/api/invitations/accept", { method: "POST", body: JSON.stringify({ token }) });
    const refreshed = await apiRequest<{ organizations: NexoraOrganization[] }>("/api/auth/me");
    setOrganizations(refreshed.organizations);
    setActiveOrganization(refreshed.organizations.find(org => org.id === accepted.organization.id) ?? refreshed.organizations[0] ?? null);
  }
  async function updateProfile(name: string, email: string) {
    const data = await apiRequest<{ user: NexoraUser }>("/api/auth/profile", { method: "PATCH", body: JSON.stringify({ name, email }) });
    setUser(data.user);
  }
  async function changePassword(currentPassword: string, newPassword: string) {
    await apiRequest("/api/auth/password", { method: "PATCH", body: JSON.stringify({ currentPassword, newPassword }) });
  }
  function updateOrganizationLogo(organizationId: string, logoData: string | null) {
    setOrganizations(current => current.map(org => org.id === organizationId ? { ...org, logoData } : org));
    setActiveOrganization(current => current?.id === organizationId ? { ...current, logoData } : current);
  }
  async function createOrganization(name: string) {
    await apiRequest("/api/organizations", { method: "POST", body: JSON.stringify({ name }) });
    const refreshed = await apiRequest<{ organizations: NexoraOrganization[] }>("/api/auth/me");
    setOrganizations(refreshed.organizations);
    const created = refreshed.organizations.find(org => !organizations.some(existing => existing.id === org.id));
    setActiveOrganization(created ?? refreshed.organizations[refreshed.organizations.length - 1] ?? null);
  }
  function updateOrganizationName(organizationId: string, name: string) {
    setOrganizations(current => current.map(org => org.id === organizationId ? { ...org, name } : org));
    setActiveOrganization(current => current?.id === organizationId ? { ...current, name } : current);
  }
  async function logout() {
    try { await authRequest("/api/auth/logout"); } finally {
      setAccessToken(null); setUser(null); setOrganizations([]); setActiveOrganization(null);
    }
  }
  const value = useMemo(() => ({
    user, organizations, activeOrganization, loading, login, register, acceptInvitation, acceptExistingInvitation, logout, updateProfile, changePassword, updateOrganizationName, createOrganization, updateOrganizationLogo,
    selectOrganization: (id: string) => setActiveOrganization(organizations.find((org) => org.id === id) ?? null),
  }), [user, organizations, activeOrganization, loading]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider.");
  return value;
}
