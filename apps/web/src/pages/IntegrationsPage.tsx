import { FormEvent, useEffect, useState } from "react";
import { api } from "../api";

type Connector = {
  id: string;
  displayName: string;
  version: string;
  capabilities: Array<{ resourceType: string; backup: boolean; restore: boolean; limitations?: string[] }>;
};

type Integration = {
  id: string;
  connectorId: string;
  displayName: string;
  status: string;
};

export function IntegrationsPage() {
  const [connectors, setConnectors] = useState<Connector[]>([]);
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [connectorId, setConnectorId] = useState("fixture");
  const [displayName, setDisplayName] = useState("Demo fixture");
  const [secret, setSecret] = useState("demo-token");
  const [message, setMessage] = useState<string | null>(null);

  const reload = async () => {
    const [c, i] = await Promise.all([
      api<{ connectors: Connector[] }>("/api/v1/connectors"),
      api<{ integrations: Integration[] }>("/api/v1/integrations"),
    ]);
    setConnectors(c.connectors);
    setIntegrations(i.integrations);
  };

  useEffect(() => {
    void reload();
  }, []);

  const onCreate = async (e: FormEvent) => {
    e.preventDefault();
    setMessage(null);
    await api("/api/v1/integrations", {
      method: "POST",
      body: JSON.stringify({ connectorId, displayName, secret, config: connectorId === "fixture" ? { seed: "hello-openlifeboat" } : {} }),
    });
    setMessage("Integration created. Secret is stored encrypted and will not be shown again.");
    await reload();
  };

  const validate = async (id: string) => {
    const result = await api<{ ok: boolean; message?: string }>(`/api/v1/integrations/${id}/validate`, { method: "POST" });
    setMessage(result.ok ? "Connection validated." : result.message ?? "Validation failed");
  };

  return (
    <div className="stack">
      <div>
        <h1>Integrations</h1>
        <p>Connect supported sources. Capabilities and restore support are declared per connector.</p>
      </div>
      <div className="grid two">
        <section className="panel stack">
          <h2>Add integration</h2>
          <form className="stack" onSubmit={onCreate}>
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
              <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
            </label>
            <label>
              Secret / token
              <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} />
            </label>
            <button type="submit">Create</button>
          </form>
          {message ? <div className="status ok">{message}</div> : null}
        </section>
        <section className="panel">
          <h2>Installed connectors</h2>
          <div className="stack">
            {connectors.map((c) => (
              <div key={c.id}>
                <strong>
                  {c.displayName} <span className="muted">v{c.version}</span>
                </strong>
                <div className="muted">
                  {c.capabilities.map((cap) => (
                    <div key={cap.resourceType}>
                      {cap.resourceType}: backup={String(cap.backup)} restore={String(cap.restore)}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
      <section className="panel">
        <h2>Configured integrations</h2>
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Connector</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {integrations.map((i) => (
              <tr key={i.id}>
                <td>{i.displayName}</td>
                <td>{i.connectorId}</td>
                <td>{i.status}</td>
                <td>
                  <button className="secondary" onClick={() => void validate(i.id)}>
                    Validate
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
