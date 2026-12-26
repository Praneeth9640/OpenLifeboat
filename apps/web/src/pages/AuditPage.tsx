import { useEffect, useState } from "react";
import { api } from "../api";

type Event = {
  id: string;
  action: string;
  target?: string | null;
  outcome: string;
  createdAt: string;
};

export function AuditPage() {
  const [events, setEvents] = useState<Event[]>([]);

  useEffect(() => {
    void api<{ events: Event[] }>("/api/v1/audit-events").then((data) => setEvents(data.events));
  }, []);

  return (
    <div className="stack">
      <div>
        <h1>Audit</h1>
        <p>Append-oriented history of security-sensitive and administrative actions.</p>
      </div>
      <section className="panel table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>When</th>
              <th>Action</th>
              <th>Target</th>
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => (
              <tr key={e.id}>
                <td>{new Date(e.createdAt).toLocaleString()}</td>
                <td>{e.action}</td>
                <td>{e.target ?? "—"}</td>
                <td>{e.outcome}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
