import { useEffect, useState } from "react";
import { api } from "../api";

type Integration = { id: string; displayName: string };
type Job = {
  id: string;
  status: string;
  createdAt: string;
  finishedAt?: string | null;
  errorMessage?: string | null;
  progress?: Record<string, unknown>;
};

export function JobsPage() {
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [integrationId, setIntegrationId] = useState("");
  const [jobs, setJobs] = useState<Job[]>([]);

  const reload = async () => {
    const [i, j] = await Promise.all([
      api<{ integrations: Integration[] }>("/api/v1/integrations"),
      api<{ jobs: Job[] }>("/api/v1/backup-jobs"),
    ]);
    setIntegrations(i.integrations);
    if (!integrationId && i.integrations[0]) setIntegrationId(i.integrations[0].id);
    setJobs(j.jobs);
  };

  useEffect(() => {
    void reload();
    const timer = setInterval(() => void reload(), 4000);
    return () => clearInterval(timer);
  }, []);

  const startBackup = async () => {
    if (!integrationId) return;
    await api("/api/v1/backup-jobs", {
      method: "POST",
      body: JSON.stringify({ integrationId }),
    });
    await reload();
  };

  const cancel = async (id: string) => {
    await api(`/api/v1/backup-jobs/${id}/cancel`, { method: "POST" });
    await reload();
  };

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div>
          <h1>Backup jobs</h1>
          <p>Manual and scheduled jobs with explicit status and verification outcomes.</p>
        </div>
        <div className="row">
          <select value={integrationId} onChange={(e) => setIntegrationId(e.target.value)}>
            {integrations.map((i) => (
              <option key={i.id} value={i.id}>
                {i.displayName}
              </option>
            ))}
          </select>
          <button onClick={() => void startBackup()} disabled={!integrationId}>
            Start backup
          </button>
        </div>
      </div>
      <section className="panel">
        <table className="table">
          <thead>
            <tr>
              <th>Job</th>
              <th>Status</th>
              <th>Progress</th>
              <th>Created</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {jobs.map((job) => (
              <tr key={job.id}>
                <td>{job.id.slice(0, 8)}</td>
                <td>
                  <span className={`status ${job.status.includes("fail") ? "bad" : job.status.includes("success") ? "ok" : "warn"}`}>
                    {job.status}
                  </span>
                  {job.errorMessage ? <div className="muted">{job.errorMessage}</div> : null}
                </td>
                <td className="muted">{JSON.stringify(job.progress ?? {})}</td>
                <td>{new Date(job.createdAt).toLocaleString()}</td>
                <td>
                  {["queued", "running"].includes(job.status) ? (
                    <button className="secondary" onClick={() => void cancel(job.id)}>
                      Cancel
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
