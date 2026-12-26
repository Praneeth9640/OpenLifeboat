import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, send } from "../api";
import { useAuth } from "../auth";
import { canWrite, NoticeLine, StatusBadge, useAction } from "../ui";

type Integration = { id: string; displayName: string; connectorId: string };
type Connector = { id: string; drill: { supported: boolean; blocker: string | null } };
type Policy = {
  id: string;
  integrationId: string;
  name: string;
  scheduleCron: string | null;
  retentionDays: number;
  paused: boolean;
  drillAfterBackup: boolean;
  resourceScope: { repos?: string[] };
};

export function PoliciesPage() {
  const { user } = useAuth();
  const writable = canWrite(user?.role);
  const { busy, notice, run } = useAction();
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [integrationId, setIntegrationId] = useState("");
  const [name, setName] = useState("");
  const [scheduleCron, setScheduleCron] = useState("0 2 * * *");
  const [retentionDays, setRetentionDays] = useState(30);
  const [repos, setRepos] = useState("");
  const [connectors, setConnectors] = useState<Connector[]>([]);
  const [drill, setDrill] = useState(true);

  const reload = useCallback(async () => {
    const [i, p, c] = await Promise.all([
      api<{ integrations: Integration[] }>("/api/v1/integrations"),
      api<{ policies: Policy[] }>("/api/v1/backup-policies"),
      api<{ connectors: Connector[] }>("/api/v1/connectors"),
    ]);
    setConnectors(c.connectors);
    setIntegrations(i.integrations);
    setIntegrationId((current) => current || i.integrations[0]?.id || "");
    setPolicies(p.policies);
  }, []);
  useEffect(() => void run(reload), [run, reload]);

  const selected = integrations.find((i) => i.id === integrationId);
  const drillInfo = connectors.find((c) => c.id === selected?.connectorId)?.drill;
  const canDrill = Boolean(drillInfo?.supported && !drillInfo.blocker);
  const create = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const list = repos.split(/[\s,]+/).filter(Boolean);
      await send("POST", "/api/v1/backup-policies", {
        integrationId,
        name,
        scheduleCron,
        retentionDays,
        drillAfterBackup: canDrill && drill,
        resourceScope: selected?.connectorId === "github" && list.length ? { repos: list } : {},
      });
      setName("");
      setRepos("");
      await reload();
      return "Policy created.";
    });
  };
  const change = (id: string, changes: object, done: string) =>
    run(async () => {
      await send("PATCH", `/api/v1/backup-policies/${id}`, changes);
      await reload();
      return done;
    });
  const runNow = (policy: Policy) =>
    run(async () => {
      await send("POST", "/api/v1/backup-jobs", { integrationId: policy.integrationId, policyId: policy.id });
      return "Backup started. See Jobs for its progress.";
    });

  return (
    <div className="stack">
      <div>
        <h1>Backup policies</h1>
        <p>
          A policy sets what to back up, when, and for how long to keep it. The newest verified recovery point is always
          kept.
        </p>
      </div>
      <NoticeLine notice={notice} />
      {writable && integrations.length > 0 ? (
        <section className="panel stack">
          <h2>Add policy</h2>
          <form className="stack" onSubmit={create}>
            <label>
              Integration
              <select value={integrationId} onChange={(e) => setIntegrationId(e.target.value)}>
                {integrations.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.displayName}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Name
              <input required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} placeholder="Nightly" />
            </label>
            <label>
              Schedule (cron, in UTC; empty for manual only)
              <input value={scheduleCron} onChange={(e) => setScheduleCron(e.target.value)} placeholder="0 2 * * *" />
            </label>
            <label>
              Keep recovery points for (days)
              <input
                type="number"
                required
                min={1}
                max={36500}
                value={retentionDays}
                onChange={(e) => setRetentionDays(Number(e.target.value))}
              />
            </label>
            {selected?.connectorId === "github" ? (
              <label>
                Repositories (owner/name, separated by spaces; empty for all)
                <input value={repos} onChange={(e) => setRepos(e.target.value)} />
              </label>
            ) : null}
            {drillInfo?.supported ? (
              <label className="check">
                <input type="checkbox" checked={canDrill && drill} disabled={!canDrill} onChange={(e) => setDrill(e.target.checked)} />
                Test-restore every backup
                {drillInfo.blocker ? ` (unavailable: ${drillInfo.blocker})` : ""}
              </label>
            ) : null}
            <button type="submit" disabled={busy}>
              Create policy
            </button>
          </form>
        </section>
      ) : null}
      <section className="panel table-wrap">
        {policies.length === 0 ? (
          <p>{integrations.length ? "No policies yet." : "Add an integration first, then create a policy for it."}</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Integration</th>
                <th>Schedule (UTC)</th>
                <th>Keep</th>
                <th>State</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {policies.map((p) => {
                const integration = integrations.find((i) => i.id === p.integrationId);
                return (
                  <tr key={p.id}>
                    <td>
                      {p.name}
                      {p.resourceScope.repos ? <div className="muted">{p.resourceScope.repos.join(", ")}</div> : null}
                    </td>
                    <td>{integration?.displayName ?? "Deleted integration"}</td>
                    <td>{p.scheduleCron ? <code>{p.scheduleCron}</code> : "Manual only"}</td>
                    <td>{p.retentionDays} days</td>
                    <td>
                      <StatusBadge value={p.paused ? "paused" : "active"} />
                      {p.drillAfterBackup ? <div className="muted">with test restore</div> : null}
                    </td>
                    <td>
                      {writable && integration ? (
                        <div className="row">
                          <button className="secondary" disabled={busy} onClick={() => void runNow(p)}>
                            Run now
                          </button>
                          <button
                            className="secondary"
                            disabled={busy}
                            onClick={() =>
                              void change(p.id, { paused: !p.paused }, p.paused ? "Schedule resumed." : "Schedule paused.")
                            }
                          >
                            {p.paused ? "Resume" : "Pause"}
                          </button>
                          {connectors.find((c) => c.id === integration.connectorId)?.drill.supported ? (
                            <button
                              className="secondary"
                              disabled={busy}
                              onClick={() =>
                                void change(
                                  p.id,
                                  { drillAfterBackup: !p.drillAfterBackup },
                                  p.drillAfterBackup ? "Test restores turned off." : "Test restores turned on.",
                                )
                              }
                            >
                              {p.drillAfterBackup ? "Stop test restores" : "Test restores"}
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
