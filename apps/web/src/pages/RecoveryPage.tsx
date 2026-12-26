import { useCallback, useEffect, useState } from "react";
import { api, send } from "../api";
import { useAuth } from "../auth";
import { canWrite, NoticeLine, StatusBadge, useAction } from "../ui";

type Resource = { type: string; id: string; name?: string; reason?: string; error?: string };
type RecoveryPoint = {
  id: string;
  connectorId: string;
  integrationName: string;
  resourceIndex: Resource[];
  verificationStatus: string;
  completionStatus: string;
  protected: boolean;
  lastDrill: { status: string; finishedAt: string | null } | null;
  createdAt: string;
};
type Drill = {
  id: string;
  status: string;
  message: string | null;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
  createdAt: string;
};
type Artifact = { id: string; relativePath: string; sizeBytes: number };
type Preview = {
  supported: Resource[];
  unsupported: Resource[];
  warnings: string[];
  blockers: string[];
  limitations: string[];
  destructive: boolean;
};
type Restore = {
  id: string;
  manifestId: string;
  status: string;
  createdAt: string;
  result: { error?: string; succeeded?: Resource[]; failed?: Resource[]; skipped?: Resource[]; validationStatus?: string };
};

const VALIDATION: Record<string, string> = {
  passed: "Restored data was read back and matches",
  failed: "Restored data does not match the backup",
  unknown: "Restored data was not checked; confirm it yourself",
};

function List({ title, items }: { title: string; items: string[] }) {
  return items.length ? (
    <div>
      <strong>{title}</strong>
      <ul>
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  ) : null;
}

export function RecoveryPage() {
  const { user } = useAuth();
  const writable = canWrite(user?.role);
  const canRestore = writable || user?.canRestore;
  const canPreview = canRestore || user?.role === "operator";
  const { busy, notice, run } = useAction();
  const [points, setPoints] = useState<RecoveryPoint[] | null>(null);
  const [restores, setRestores] = useState<Restore[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [drills, setDrills] = useState<Drill[]>([]);
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [destination, setDestination] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirmation, setConfirmation] = useState("");

  const reload = useCallback(async () => {
    const [p, r] = await Promise.all([
      api<{ recoveryPoints: RecoveryPoint[] }>("/api/v1/recovery-points"),
      canPreview ? api<{ restores: Restore[] }>("/api/v1/restores?limit=20") : { restores: [] },
    ]);
    setPoints(p.recoveryPoints);
    setRestores(r.restores);
  }, [canPreview]);
  useEffect(() => void run(reload), [run, reload]);

  const loadDrills = useCallback(async (id: string) => {
    setDrills((await api<{ drills: Drill[] }>(`/api/v1/recovery-points/${id}/drills`)).drills);
  }, []);
  const drilling = points?.some((p) => p.lastDrill && ["queued", "running"].includes(p.lastDrill.status)) ?? false;
  const restoring = drilling || restores.some((r) => ["queued", "running"].includes(r.status));
  useEffect(() => {
    if (!restoring) return;
    const timer = setInterval(() => void reload()
          .then(() => (selectedId ? loadDrills(selectedId) : undefined))
          .catch(() => {}), 2000);
    return () => clearInterval(timer);
  }, [restoring, reload, loadDrills, selectedId]);

  // A preview describes one exact request, so any change to that request discards it.
  const resetPreview = () => {
    setPreview(null);
    setConfirmation("");
  };
  const select = (id: string) => {
    setSelectedId(id);
    setDestination("");
    setOverwrite(false);
    setArtifacts([]);
    setDrills([]);
    resetPreview();
    void run(async () => {
      const data = await api<{ recoveryPoint: { artifacts: Artifact[] } }>(`/api/v1/recovery-points/${id}`);
      setArtifacts(data.recoveryPoint.artifacts);
      await loadDrills(id);
    });
  };

  const selected = points?.find((p) => p.id === selectedId);
  const isDatabase = selected?.connectorId === "postgresql";
  const requestBody = () => ({
    manifestId: selectedId,
    destination: {
      ...(destination ? { [isDatabase ? "connectionUrl" : "path"]: destination } : {}),
      ...(overwrite ? { overwrite: true } : {}),
    },
  });
  const loadPreview = () =>
    run(async () => {
      setConfirmation("");
      setPreview((await send<{ preview: Preview }>("POST", "/api/v1/restores/preview", requestBody())).preview);
    });
  const startRestore = () =>
    run(async () => {
      const body = requestBody();
      await send("POST", "/api/v1/restores", {
        ...body,
        destination: { ...body.destination, ...(overwrite ? { overwriteConfirmed: true } : {}) },
        confirmation,
      });
      resetPreview();
      setDestination("");
      await reload();
      return "Restore started. Its report appears below.";
    });
  const act = (action: () => Promise<unknown>, done: string) =>
    run(async () => {
      await action();
      await reload();
      return done;
    });

  return (
    <div className="stack">
      <div>
        <h1>Recovery</h1>
        <p>Intact means the stored files are unchanged. Restore tested means a recovery drill really restored them.</p>
      </div>
      <NoticeLine notice={notice} />
      <section className="panel table-wrap">
        {points?.length === 0 ? <p>No recovery points yet. Run a backup first.</p> : null}
        {points && points.length > 0 ? (
          <table className="table">
            <thead>
              <tr>
                <th>
                  <span className="sr-only">Select</span>
                </th>
                <th>Integration</th>
                <th>Contents</th>
                <th>Integrity</th>
                <th>Restore tested</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.id}>
                  <td>
                    <input
                      type="radio"
                      name="recovery-point"
                      aria-label={`${p.integrationName}, ${new Date(p.createdAt).toLocaleString()}`}
                      checked={selectedId === p.id}
                      onChange={() => select(p.id)}
                    />
                  </td>
                  <td>
                    {p.integrationName}
                    <div className="muted">{p.connectorId}</div>
                  </td>
                  <td>
                    {p.resourceIndex.length} {p.resourceIndex.length === 1 ? "resource" : "resources"}
                    {p.completionStatus === "partial" ? <div className="status warn">partial</div> : null}
                  </td>
                  <td>
                    <StatusBadge value={p.verificationStatus} /> {p.protected ? <span className="status">protected</span> : null}
                  </td>
                  <td>
                    {p.lastDrill ? <StatusBadge value={p.lastDrill.status} /> : <span className="muted">not yet</span>}
                    {p.lastDrill?.finishedAt ? <div className="muted">{new Date(p.lastDrill.finishedAt).toLocaleString()}</div> : null}
                  </td>
                  <td>{new Date(p.createdAt).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </section>

      {selected ? (
        <div className="grid two">
          <section className="panel stack">
            <h2>Recovery point</h2>
            {writable ? (
              <>
                <div className="row">
                  <button
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        await send("POST", `/api/v1/recovery-points/${selected.id}/drills`);
                        await loadDrills(selected.id);
                      }, "Recovery drill started.")
                    }
                  >
                    Test restore
                  </button>
                  <button
                    className="secondary"
                    disabled={busy}
                    onClick={() =>
                      void act(() => send("POST", `/api/v1/manifests/${selected.id}/verify`), "Integrity check finished.")
                    }
                  >
                    Verify again
                  </button>
                  <button
                    className="secondary"
                    disabled={busy}
                    onClick={() =>
                      void act(
                        () => send("PATCH", `/api/v1/recovery-points/${selected.id}`, { protected: !selected.protected }),
                        selected.protected ? "Retention applies again." : "Protected from retention.",
                      )
                    }
                  >
                    {selected.protected ? "Remove protection" : "Protect"}
                  </button>
                </div>
                <strong>Download (decrypted)</strong>
                <ul>
                  <li>
                    <a className="link" href={`/api/v1/recovery-points/${selected.id}/manifest`} download>
                      Manifest
                    </a>
                  </li>
                  {artifacts.map((a) => (
                    <li key={a.id}>
                      <a className="link" href={`/api/v1/recovery-points/${selected.id}/artifacts/${a.id}`} download>
                        {a.relativePath}
                      </a>{" "}
                      <span className="muted">{a.sizeBytes.toLocaleString()} bytes</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <ul>
                {artifacts.map((a) => (
                  <li key={a.id}>{a.relativePath}</li>
                ))}
              </ul>
            )}
            {drills[0] ? (
              <div>
                <strong>Latest recovery drill</strong> <StatusBadge value={drills[0].status} />
                {drills[0].message ? <p>{drills[0].message}</p> : null}
                <ul>
                  {drills[0].checks.map((c) => (
                    <li key={c.name}>
                      {c.name}: {c.detail} {c.ok ? "" : <StatusBadge value="failed" />}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>

          {canPreview ? (
            <section className="panel stack">
              <h2>Restore</h2>
              <label>
                {isDatabase ? "Destination database URL (an empty database)" : "Destination file name"}
                <input
                  type={isDatabase ? "password" : "text"}
                  autoComplete="off"
                  value={destination}
                  placeholder={isDatabase ? "postgresql://user:password@host/database" : "demo.txt"}
                  onChange={(e) => {
                    setDestination(e.target.value);
                    resetPreview();
                  }}
                />
              </label>
              {isDatabase ? null : (
                <label className="check">
                  <input
                    type="checkbox"
                    checked={overwrite}
                    onChange={(e) => {
                      setOverwrite(e.target.checked);
                      resetPreview();
                    }}
                  />
                  Replace the destination if it exists
                </label>
              )}
              <button className="secondary" disabled={busy} onClick={() => void loadPreview()}>
                Preview restore
              </button>
              {preview ? (
                <>
                  <List title="Will be restored" items={preview.supported.map((r) => `${r.type}: ${r.name ?? r.id}`)} />
                  <List title="Cannot be restored" items={preview.unsupported.map((r) => `${r.name ?? r.id}: ${r.reason}`)} />
                  <List title="Fix before restoring" items={preview.blockers} />
                  <List title="Warnings" items={preview.warnings} />
                  <List title="Known limitations" items={preview.limitations} />
                  {canRestore && preview.supported.length > 0 && preview.blockers.length === 0 ? (
                    <>
                      <label>
                        {preview.destructive
                          ? "This can replace existing data. Type RESTORE to confirm"
                          : "Type RESTORE to confirm"}
                        <input value={confirmation} autoComplete="off" onChange={(e) => setConfirmation(e.target.value)} />
                      </label>
                      <button className="danger" disabled={busy || confirmation !== "RESTORE"} onClick={() => void startRestore()}>
                        Restore
                      </button>
                    </>
                  ) : null}
                </>
              ) : null}
            </section>
          ) : null}
        </div>
      ) : null}

      {restores.length > 0 ? (
        <section className="panel table-wrap">
          <h2>Restore reports</h2>
          <table className="table">
            <thead>
              <tr>
                <th>Restore</th>
                <th>Status</th>
                <th>Result</th>
                <th>Started</th>
              </tr>
            </thead>
            <tbody>
              {restores.map((r) => (
                <tr key={r.id}>
                  <td>
                    <code>{r.id.slice(0, 8)}</code>
                  </td>
                  <td>
                    <StatusBadge value={r.status} />
                  </td>
                  <td>
                    {r.result.error ?? null}
                    {r.result.succeeded ? (
                      <div>
                        {r.result.succeeded.length} restored, {r.result.failed?.length ?? 0} failed, {r.result.skipped?.length ?? 0} skipped
                      </div>
                    ) : null}
                    {r.result.failed?.map((f) => (
                      <div key={f.id}>
                        {f.name ?? f.id}: {f.error}
                      </div>
                    ))}
                    {r.result.succeeded?.length && r.result.validationStatus ? (
                      <div className="muted">{VALIDATION[r.result.validationStatus]}</div>
                    ) : null}
                  </td>
                  <td>{new Date(r.createdAt).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
    </div>
  );
}
