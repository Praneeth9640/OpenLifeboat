import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, send } from "../api";
import { useAuth } from "../auth";
import { canWrite, NoticeLine, StatusBadge, useAction } from "../ui";

type Connector = {
  id: string;
  displayName: string;
  version: string;
  capabilities: Array<{ resourceType: string; backup: boolean; export: boolean; restore: boolean; limitations?: string[] }>;
  configSchema: { fields: Array<{ name: string; type: string; description?: string }> };
};
type Integration = { id: string; connectorId: string; displayName: string; status: string };

export function IntegrationsPage() {
  const { user } = useAuth();
  const writable = canWrite(user?.role);
  const { busy, notice, run } = useAction();
  const [connectors, setConnectors] = useState<Connector[]>([]);
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [connectorId, setConnectorId] = useState("fixture");
  const [displayName, setDisplayName] = useState("");
  const [secret, setSecret] = useState("");
  const [rotating, setRotating] = useState<string | null>(null);
  const [newSecret, setNewSecret] = useState("");

  const reload = useCallback(async () => {
    const [c, i] = await Promise.all([
      api<{ connectors: Connector[] }>("/api/v1/connectors"),
      api<{ integrations: Integration[] }>("/api/v1/integrations"),
    ]);
    setConnectors(c.connectors);
    setIntegrations(i.integrations);
  }, []);
  useEffect(() => void run(reload), [run, reload]);

  const secretField = connectors.find((c) => c.id === connectorId)?.configSchema.fields.find((f) => f.type === "secret");
  const create = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await send("POST", "/api/v1/integrations", { connectorId, displayName, secret });
      setDisplayName("");
      setSecret("");
      await reload();
      return "Integration created. Its secret is stored encrypted and is never shown again.";
    });
  };
  const validate = (id: string) =>
    run(async () => {
      const result = await send<{ ok: boolean; message?: string }>("POST", `/api/v1/integrations/${id}/validate`);
      await reload();
      if (!result.ok) throw new Error(result.message ?? "Validation failed");
      return "Connection works.";
    });
  const rotate = (e: FormEvent, id: string) => {
    e.preventDefault();
    void run(async () => {
      await send("PUT", `/api/v1/integrations/${id}/secret`, { secret: newSecret });
      setRotating(null);
      setNewSecret("");
      await reload();
      return "Secret replaced. Validate the connection to check it.";
    });
  };
  const remove = (integration: Integration) => {
    const question = `Delete "${integration.displayName}"? Its secret is erased and its schedules stop. Existing recovery points are kept.`;
    if (!window.confirm(question)) return;
    void run(async () => {
      await send("DELETE", `/api/v1/integrations/${integration.id}`);
      await reload();
      return "Integration deleted.";
    });
  };

  return (
    <div className="stack">
      <div>
        <h1>Integrations</h1>
        <p>Connect supported sources. Capabilities and restore support are declared per connector.</p>
      </div>
      <NoticeLine notice={notice} />
      <div className="grid two">
        {writable ? (
          <section className="panel stack">
            <h2>Add integration</h2>
            <form className="stack" onSubmit={create}>
              <label>
                Connector
                <select value={connectorId} onChange={(e) => setConnectorId(e.target.value)}>
                  {connectors.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.displayName} ({c.version})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Display name
                <input required maxLength={200} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
              </label>
              <label>
                {secretField?.description ?? "Secret"}
                <input type="password" required autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} />
              </label>
              <button type="submit" disabled={busy}>
                Create
              </button>
            </form>
          </section>
        ) : null}
        <section className="panel">
          <h2>Installed connectors</h2>
          <div className="stack">
            {connectors.map((c) => (
              <div key={c.id}>
                <strong>
                  {c.displayName} <span className="muted">v{c.version}</span>
                </strong>
                {c.capabilities.map((cap) => (
                  <div key={cap.resourceType} className="muted">
                    {cap.resourceType.replaceAll("_", " ")}:{" "}
                    {[cap.backup && "backup", cap.export && "export", cap.restore ? "restore" : "no restore"].filter(Boolean).join(", ")}
                    <ul>
                      {cap.limitations?.map((l) => (
                        <li key={l}>{l}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </section>
      </div>
      <section className="panel table-wrap">
        <h2>Configured integrations</h2>
        {integrations.length === 0 ? (
          <p>None yet. Add the Fixture Demo connector to try a full backup and restore safely.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Connector</th>
                <th>Status</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {integrations.map((i) => (
                <tr key={i.id}>
                  <td>{i.displayName}</td>
                  <td>{i.connectorId}</td>
                  <td>
                    <StatusBadge value={i.status} />
                  </td>
                  <td>
                    {writable && rotating === i.id ? (
                      <form className="row" onSubmit={(e) => rotate(e, i.id)}>
                        <input
                          type="password"
                          required
                          autoFocus
                          autoComplete="off"
                          aria-label={`New secret for ${i.displayName}`}
                          placeholder="New secret"
                          value={newSecret}
                          onChange={(e) => setNewSecret(e.target.value)}
                        />
                        <button type="submit" disabled={busy}>
                          Save
                        </button>
                        <button type="button" className="secondary" onClick={() => setRotating(null)}>
                          Back
                        </button>
                      </form>
                    ) : writable ? (
                      <div className="row">
                        <button className="secondary" disabled={busy} onClick={() => void validate(i.id)}>
                          Validate
                        </button>
                        <button
                          className="secondary"
                          onClick={() => {
                            setNewSecret("");
                            setRotating(i.id);
                          }}
                        >
                          Replace secret
                        </button>
                        <button className="secondary" disabled={busy} onClick={() => remove(i)}>
                          Delete
                        </button>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
