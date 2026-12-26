import { useEffect, useState } from "react";
import { api } from "../api";
import { StatusBadge } from "../ui";

type Setup = {
  checklist: Array<{ id: string; label: string; done: boolean }>;
  organization: { id: string; name: string };
};

type Job = { id: string; status: string; createdAt: string; errorMessage?: string | null };
type Notification = { id: string; title: string; body: string; eventType: string; createdAt: string };

export function DashboardPage() {
  const [setup, setSetup] = useState<Setup | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      const [s, j, n] = await Promise.all([
        api<{ checklist: Setup["checklist"]; organization: Setup["organization"] }>("/api/v1/setup"),
        api<{ jobs: Job[] }>("/api/v1/backup-jobs?limit=5"),
        api<{ notifications: Notification[] }>("/api/v1/notifications"),
      ]);
      setSetup(s);
      setJobs(j.jobs);
      setNotifications(n.notifications.slice(0, 5));
    })().catch((e: Error) => setError(e.message));
  }, []);

  return (
    <div className="stack">
      <div>
        <h1>Dashboard</h1>
        <p>Monitor backups, verification, and recovery readiness for {setup?.organization.name ?? "your organization"}.</p>
      </div>
      {error ? (
        <div role="alert" className="status bad">
          {error}
        </div>
      ) : null}
      <div className="grid two">
        <section className="panel">
          <h2>Setup checklist</h2>
          <ul className="checklist">
            {(setup?.checklist ?? []).map((item) => (
              <li key={item.id}>
                <span className={`status ${item.done ? "ok" : "warn"}`}>{item.done ? "Done" : "Todo"}</span> {item.label}
              </li>
            ))}
          </ul>
        </section>
        <section className="panel">
          <h2>Recent notifications</h2>
          {notifications.length === 0 ? <p>No notifications yet.</p> : null}
          <div className="stack">
            {notifications.map((n) => (
              <div key={n.id}>
                <strong>{n.title}</strong>
                <div className="muted">{n.body}</div>
              </div>
            ))}
          </div>
        </section>
      </div>
      <section className="panel">
        <h2>Recent jobs</h2>
        <table className="table">
          <thead>
            <tr>
              <th>ID</th>
              <th>Status</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((job) => (
              <tr key={job.id}>
                <td>{job.id.slice(0, 8)}</td>
                <td>
                  <StatusBadge value={job.status} />
                </td>
                <td>{new Date(job.createdAt).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
