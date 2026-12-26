import { useCallback, useEffect, useState } from "react";
import { api, send } from "../api";
import { useAuth } from "../auth";
import { canWrite, NoticeLine, StatusBadge, useAction } from "../ui";

type Integration = { id: string; displayName: string };
type Job = {
  id: string;
  status: string;
  trigger: string;
  attempt: number;
  createdAt: string;
  finishedAt: string | null;
  cancelRequestedAt: string | null;
  errorMessage: string | null;
  integrationName: string;
  connectorId: string;
  verificationStatus: string | null;
  resources: Array<{ id: string; name?: string }> | null;
  progress: { stage?: string; done?: number; total?: number };
};

const PAGE = 25;
const STATUSES = ["queued", "running", "verification_pending", "succeeded", "partially_succeeded", "failed", "interrupted", "cancelled"];
const RETRYABLE = ["failed", "interrupted", "cancelled", "partially_succeeded"];

function describeProgress({ progress }: Job): string {
  const stage = (progress.stage ?? "").replaceAll("_", " ");
  return progress.total ? `${stage} (${progress.done} of ${progress.total})` : stage;
}

export function JobsPage() {
  const { user } = useAuth();
  const writable = canWrite(user?.role);
  const { busy, notice, run } = useAction();
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [integrationId, setIntegrationId] = useState("");
  const [data, setData] = useState<{ jobs: Job[]; total: number } | null>(null);
  const [status, setStatus] = useState("");
  const [filterIntegration, setFilterIntegration] = useState("");
  const [resource, setResource] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [offset, setOffset] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  const query = new URLSearchParams({
    status,
    integrationId: filterIntegration,
    resource,
    from: from ? new Date(`${from}T00:00:00`).toISOString() : "",
    to: to ? new Date(`${to}T23:59:59.999`).toISOString() : "",
    limit: String(PAGE),
    offset: String(offset),
  }).toString();

  const reload = useCallback(
    async () => setData(await api<{ jobs: Job[]; total: number }>(`/api/v1/backup-jobs?${query}`)),
    [query],
  );

  useEffect(() => {
    let current = true;
    const load = async () => {
      try {
        const next = await api<{ jobs: Job[]; total: number }>(`/api/v1/backup-jobs?${query}`);
        if (!current) return;
        setData(next);
        setLoadError(null);
      } catch (error) {
        if (current) setLoadError(error instanceof Error ? error.message : "Could not load jobs");
      }
    };
    // Waits briefly so that typing in the search box does not send a request per key.
    const first = setTimeout(() => void load(), 200);
    const timer = setInterval(() => void load(), 4000);
    return () => {
      current = false;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [query]);

  useEffect(() => {
    void run(async () => {
      const { integrations: list } = await api<{ integrations: Integration[] }>("/api/v1/integrations");
      setIntegrations(list);
      setIntegrationId(list[0]?.id ?? "");
    });
  }, [run]);

  const act = (path: string, done: string, body?: object) =>
    run(async () => {
      await send("POST", path, body);
      await reload();
      return done;
    });
  const filter = (set: (value: string) => void) => (e: { target: { value: string } }) => {
    set(e.target.value);
    setOffset(0);
  };

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div>
          <h1>Backup jobs</h1>
          <p>A backup counts as successful only after its stored files pass an integrity check.</p>
        </div>
        {writable && integrations.length > 0 ? (
          <div className="row">
            <select aria-label="Integration to back up" value={integrationId} onChange={(e) => setIntegrationId(e.target.value)}>
              {integrations.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.displayName}
                </option>
              ))}
            </select>
            <button disabled={busy} onClick={() => void act("/api/v1/backup-jobs", "Backup started.", { integrationId })}>
              Start backup
            </button>
          </div>
        ) : null}
      </div>
      <NoticeLine notice={loadError ? { tone: "bad", text: loadError } : notice} />
      <section className="panel stack">
        <div className="row">
          <label>
            Status
            <select value={status} onChange={filter(setStatus)}>
              <option value="">All</option>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s.replaceAll("_", " ")}
                </option>
              ))}
            </select>
          </label>
          <label>
            Integration
            <select value={filterIntegration} onChange={filter(setFilterIntegration)}>
              <option value="">All</option>
              {integrations.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.displayName}
                </option>
              ))}
            </select>
          </label>
          <label>
            Resource
            <input type="search" value={resource} onChange={filter(setResource)} placeholder="Name or ID" />
          </label>
          <label>
            From
            <input type="date" value={from} onChange={filter(setFrom)} />
          </label>
          <label>
            To
            <input type="date" value={to} onChange={filter(setTo)} />
          </label>
        </div>
        {data && data.jobs.length === 0 ? <p>No backup jobs match.</p> : null}
        {data && data.jobs.length > 0 ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Integration</th>
                  <th>Status</th>
                  <th>Verification</th>
                  <th>Resources</th>
                  <th>Created</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.jobs.map((job) => (
                  <tr key={job.id}>
                    <td>
                      <code>{job.id.slice(0, 8)}</code>
                      <div className="muted">
                        {job.trigger}
                        {job.attempt > 1 ? `, attempt ${job.attempt}` : ""}
                      </div>
                    </td>
                    <td>{job.integrationName}</td>
                    <td>
                      <StatusBadge value={job.status} />
                      <div className="muted">
                        {job.errorMessage ??
                          (job.finishedAt ? "" : job.cancelRequestedAt ? "stopping" : describeProgress(job))}
                      </div>
                    </td>
                    <td>{job.verificationStatus ? <StatusBadge value={job.verificationStatus} /> : <span className="muted">none</span>}</td>
                    <td title={job.resources?.map((r) => r.name ?? r.id).join(", ")}>{job.resources?.length ?? 0}</td>
                    <td>{new Date(job.createdAt).toLocaleString()}</td>
                    <td>
                      {user?.role !== "viewer" && ["queued", "running"].includes(job.status) && !job.cancelRequestedAt ? (
                        <button
                          className="secondary"
                          disabled={busy}
                          onClick={() => void act(`/api/v1/backup-jobs/${job.id}/cancel`, "Cancellation requested.")}
                        >
                          Cancel
                        </button>
                      ) : null}
                      {writable && RETRYABLE.includes(job.status) ? (
                        <button
                          className="secondary"
                          disabled={busy}
                          onClick={() => void act(`/api/v1/backup-jobs/${job.id}/retry`, "A new job was started.")}
                        >
                          Retry
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {data && data.total > PAGE ? (
          <div className="row">
            <button className="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
              Newer
            </button>
            <span className="muted">
              {offset + 1} to {Math.min(offset + PAGE, data.total)} of {data.total}
            </span>
            <button className="secondary" disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)}>
              Older
            </button>
          </div>
        ) : null}
      </section>
    </div>
  );
}
