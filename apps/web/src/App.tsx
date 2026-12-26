import { NavLink, Navigate, Route, Routes } from "react-router-dom";
import { useAuth } from "./auth";
import { LoginPage } from "./pages/LoginPage";
import { DashboardPage } from "./pages/DashboardPage";
import { IntegrationsPage } from "./pages/IntegrationsPage";
import { PoliciesPage } from "./pages/PoliciesPage";
import { JobsPage } from "./pages/JobsPage";
import { RecoveryPage } from "./pages/RecoveryPage";
import { AuditPage } from "./pages/AuditPage";
import { SettingsPage } from "./pages/SettingsPage";
import { AlertsPage } from "./pages/AlertsPage";
import { UsersPage } from "./pages/UsersPage";
import { PasswordForm } from "./PasswordForm";
import { canWrite } from "./ui";

function Shell({ children }: { children: React.ReactNode }) {
  const { user, signOut } = useAuth();
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          Open<span>Lifeboat</span>
        </div>
        <nav className="nav">
          <NavLink to="/" end>
            Dashboard
          </NavLink>
          <NavLink to="/integrations">Integrations</NavLink>
          <NavLink to="/policies">Backup policies</NavLink>
          <NavLink to="/jobs">Jobs</NavLink>
          <NavLink to="/recovery">Recovery</NavLink>
          {canWrite(user?.role) ? <NavLink to="/alerts">Alerts</NavLink> : null}
          {user?.role === "owner" ? <NavLink to="/users">Users</NavLink> : null}
          <NavLink to="/audit">Audit</NavLink>
          <NavLink to="/settings">Settings</NavLink>
        </nav>
        <div className="stack" style={{ marginTop: "auto" }}>
          <div className="muted" style={{ fontSize: "0.9rem" }}>
            {user?.displayName}
            <br />
            {user?.organizationName}
          </div>
          <button className="secondary" onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </aside>
      <main className="content">{children}</main>
    </div>
  );
}

function ChooseOwnPassword() {
  const { signOut } = useAuth();
  return (
    <div className="login-page">
      <div className="panel login-card stack">
        <div>
          <h1>Choose your password</h1>
          <p>Your current password was generated for you. Replace it to continue.</p>
        </div>
        <PasswordForm />
        <button className="secondary" onClick={() => void signOut()}>
          Sign out
        </button>
      </div>
    </div>
  );
}

/** `allow` mirrors the server's rules, so that people do not end up on a page that only shows errors. */
function Protected({ children, allow }: { children: React.ReactNode; allow?: (role: string) => boolean }) {
  const { user, loading } = useAuth();
  if (loading) return <div className="login-page">Loading…</div>;
  if (!user) return <Navigate to="/login" replace />;
  if (user.mustChangePassword) return <ChooseOwnPassword />;
  if (allow && !allow(user.role)) return <Navigate to="/" replace />;
  return <Shell>{children}</Shell>;
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route
        path="/"
        element={
          <Protected>
            <DashboardPage />
          </Protected>
        }
      />
      <Route
        path="/integrations"
        element={
          <Protected>
            <IntegrationsPage />
          </Protected>
        }
      />
      <Route
        path="/policies"
        element={
          <Protected>
            <PoliciesPage />
          </Protected>
        }
      />
      <Route
        path="/jobs"
        element={
          <Protected>
            <JobsPage />
          </Protected>
        }
      />
      <Route
        path="/recovery"
        element={
          <Protected>
            <RecoveryPage />
          </Protected>
        }
      />
      <Route
        path="/alerts"
        element={
          <Protected allow={canWrite}>
            <AlertsPage />
          </Protected>
        }
      />
      <Route
        path="/users"
        element={
          <Protected allow={(role) => role === "owner"}>
            <UsersPage />
          </Protected>
        }
      />
      <Route
        path="/audit"
        element={
          <Protected>
            <AuditPage />
          </Protected>
        }
      />
      <Route
        path="/settings"
        element={
          <Protected>
            <SettingsPage />
          </Protected>
        }
      />
    </Routes>
  );
}
