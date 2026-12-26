import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, send } from "../api";
import { useAuth } from "../auth";
import { NoticeLine, StatusBadge, useAction } from "../ui";

type Member = {
  id: string;
  email: string;
  displayName: string;
  role: string;
  canRestore: boolean;
  status: string;
  mustChangePassword: boolean;
};

const ROLES = [
  { id: "owner", label: "Owner", help: "everything, including users" },
  { id: "backup_admin", label: "Backup admin", help: "everything except users" },
  { id: "operator", label: "Operator", help: "view, cancel jobs, preview restores" },
  { id: "viewer", label: "Viewer", help: "view only" },
];
/** Owners and backup admins may always restore. */
const restoresByRole = (role: string) => role === "owner" || role === "backup_admin";

export function UsersPage() {
  const { user, refresh } = useAuth();
  const { busy, notice, run } = useAction();
  const [members, setMembers] = useState<Member[]>([]);
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [role, setRole] = useState("viewer");
  const [canRestore, setCanRestore] = useState(false);
  const [generated, setGenerated] = useState<{ email: string; password: string } | null>(null);

  const reload = useCallback(async () => {
    setMembers((await api<{ members: Member[] }>("/api/v1/members")).members);
  }, []);
  useEffect(() => void run(reload), [run, reload]);

  const add = (e: FormEvent) => {
    e.preventDefault();
    setGenerated(null);
    void run(async () => {
      const created = await send<{ member: Member; temporaryPassword: string }>("POST", "/api/v1/members", {
        email,
        displayName,
        role,
        canRestore: canRestore && !restoresByRole(role),
      });
      setGenerated({ email: created.member.email, password: created.temporaryPassword });
      setEmail("");
      setDisplayName("");
      setCanRestore(false);
      await reload();
      return "User added.";
    });
  };
  const change = (member: Member, changes: Partial<Member>) =>
    run(async () => {
      try {
        await send("PATCH", `/api/v1/members/${member.id}`, changes);
      } finally {
        if (member.id === user?.id) await refresh();
        else await reload();
      }
      return `${member.email} updated.`;
    });
  const resetPassword = (member: Member) => {
    if (!window.confirm(`Reset the password of ${member.email}? They are signed out everywhere.`)) return;
    setGenerated(null);
    void run(async () => {
      const { temporaryPassword } = await send<{ temporaryPassword: string }>("POST", `/api/v1/members/${member.id}/reset-password`);
      setGenerated({ email: member.email, password: temporaryPassword });
      await reload();
    });
  };

  return (
    <div className="stack">
      <div>
        <h1>Users</h1>
        <p>Give each person their own account, with only the access they need.</p>
      </div>
      <NoticeLine notice={notice} />
      {generated ? (
        <section className="panel stack" role="status">
          <strong>Temporary password for {generated.email}</strong>
          <code className="generated">{generated.password}</code>
          <p>It is shown only now. Pass it on safely; they must choose their own password when they sign in.</p>
          <div>
            <button className="secondary" onClick={() => setGenerated(null)}>
              Done
            </button>
          </div>
        </section>
      ) : null}
      <section className="panel table-wrap">
        <h2>Accounts</h2>
        <table className="table">
          <thead>
            <tr>
              <th>User</th>
              <th>Role</th>
              <th>May restore</th>
              <th>Status</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.id}>
                <td>
                  {m.displayName}
                  {m.id === user?.id ? " (you)" : ""}
                  <div className="muted">{m.email}</div>
                </td>
                <td>
                  <select
                    aria-label={`Role of ${m.email}`}
                    value={m.role}
                    disabled={busy}
                    onChange={(e) => void change(m, { role: e.target.value })}
                  >
                    {ROLES.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`${m.email} may restore`}
                    checked={m.canRestore || restoresByRole(m.role)}
                    disabled={busy || restoresByRole(m.role)}
                    onChange={(e) => void change(m, { canRestore: e.target.checked })}
                  />
                </td>
                <td>
                  <StatusBadge value={m.status} />
                  {m.mustChangePassword ? <div className="muted">Has not signed in yet, or must change the password</div> : null}
                </td>
                <td>
                  {m.id === user?.id ? null : (
                    <div className="row">
                      <button className="secondary" disabled={busy} onClick={() => resetPassword(m)}>
                        Reset password
                      </button>
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() => void change(m, { status: m.status === "active" ? "disabled" : "active" })}
                      >
                        {m.status === "active" ? "Disable" : "Enable"}
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="panel stack">
        <h2>Add user</h2>
        <form className="stack" onSubmit={add}>
          <label>
            Email
            <input type="email" required maxLength={320} autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label>
            Name
            <input required maxLength={200} autoComplete="off" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          </label>
          <label>
            Role
            <select value={role} onChange={(e) => setRole(e.target.value)}>
              {ROLES.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}: {r.help}
                </option>
              ))}
            </select>
          </label>
          {restoresByRole(role) ? null : (
            <label className="check">
              <input type="checkbox" checked={canRestore} onChange={(e) => setCanRestore(e.target.checked)} />
              May also run restores
            </label>
          )}
          <button type="submit" disabled={busy}>
            Add user
          </button>
        </form>
      </section>
    </div>
  );
}
