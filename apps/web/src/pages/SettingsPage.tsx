import { useAuth } from "../auth";
import { PasswordForm } from "../PasswordForm";

export function SettingsPage() {
  const { user } = useAuth();
  return (
    <div className="stack">
      <div>
        <h1>Settings</h1>
        <p>Instance and organization settings for this self-hosted installation.</p>
      </div>
      <section className="panel stack">
        <div>
          <strong>Organization</strong>
          <div className="muted">{user?.organizationName}</div>
        </div>
        <div>
          <strong>Signed in as</strong>
          <div className="muted">
            {user?.email} · role {user?.role}
          </div>
        </div>
        <div>
          <strong>Documentation</strong>
          <div className="muted">
            API docs at <code>/docs</code> · see repository <code>docs/</code> for architecture and connector guidance.
          </div>
        </div>
      </section>
      <section className="panel stack">
        <h2>Change password</h2>
        <PasswordForm />
      </section>
    </div>
  );
}
