import { useEffect, useState } from "react";
import { api } from "../api";

type RecoveryPoint = {
  id: string;
  connectorId: string;
  verificationStatus: string;
  completionStatus: string;
  createdAt: string;
};

export function RecoveryPage() {
  const [points, setPoints] = useState<RecoveryPoint[]>([]);
  const [selected, setSelected] = useState("");
  const [preview, setPreview] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);

  const reload = async () => {
    const data = await api<{ recoveryPoints: RecoveryPoint[] }>("/api/v1/recovery-points");
    setPoints(data.recoveryPoints);
    if (!selected && data.recoveryPoints[0]) setSelected(data.recoveryPoints[0].id);
  };

  useEffect(() => {
    void reload();
  }, []);

  const runPreview = async () => {
    if (!selected) return;
    const data = await api<{ preview: unknown }>("/api/v1/restores/preview", {
      method: "POST",
      body: JSON.stringify({
        manifestId: selected,
        destination: { path: "/tmp/openlifeboat-restore-demo.txt" },
      }),
    });
    setPreview(data.preview);
  };

  const runRestore = async () => {
    if (!selected) return;
    setMessage(null);
    const data = await api<{ restore: { id: string } }>("/api/v1/restores", {
      method: "POST",
      body: JSON.stringify({
        manifestId: selected,
        confirmation: "RESTORE",
        destination: { path: "/tmp/openlifeboat-restore-demo.txt" },
        scope: {},
      }),
    });
    setMessage(`Restore job ${data.restore.id} queued`);
  };

  return (
    <div className="stack">
      <div>
        <h1>Recovery</h1>
        <p>Only verified recovery points can be restored. Unsupported operations are blocked.</p>
      </div>
      <section className="panel">
        <table className="table">
          <thead>
            <tr>
              <th />
              <th>Manifest</th>
              <th>Connector</th>
              <th>Verification</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.id}>
                <td>
                  <input type="radio" checked={selected === p.id} onChange={() => setSelected(p.id)} />
                </td>
                <td>{p.id.slice(0, 8)}</td>
                <td>{p.connectorId}</td>
                <td>
                  <span className={`status ${p.verificationStatus === "passed" ? "ok" : "bad"}`}>{p.verificationStatus}</span>
                </td>
                <td>{new Date(p.createdAt).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="row" style={{ marginTop: "1rem" }}>
          <button className="secondary" onClick={() => void runPreview()}>
            Preview restore
          </button>
          <button className="danger" onClick={() => void runRestore()}>
            Confirm restore
          </button>
        </div>
        {message ? <div className="status ok">{message}</div> : null}
        {preview ? (
          <pre style={{ whiteSpace: "pre-wrap", color: "var(--muted)" }}>{JSON.stringify(preview, null, 2)}</pre>
        ) : null}
      </section>
    </div>
  );
}
