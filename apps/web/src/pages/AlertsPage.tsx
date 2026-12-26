import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, send } from "../api";
import { NoticeLine, StatusBadge, useAction } from "../ui";

type Channel = {
  id: string;
  type: "slack" | "webhook" | "email";
  name: string;
  target: string;
  events: "problems" | "all";
  enabled: boolean;
  lastSentAt: string | null;
  lastError: string | null;
};
const TYPES = { slack: "Slack", webhook: "Webhook", email: "Email" } as const;

export function AlertsPage() {
  const { busy, notice, run } = useAction();
  const [channels, setChannels] = useState<Channel[]>([]);
  const [emailConfigured, setEmailConfigured] = useState(true);
  const [type, setType] = useState<Channel["type"]>("slack");
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [secret, setSecret] = useState("");
  const [events, setEvents] = useState<Channel["events"]>("problems");

  const reload = useCallback(async () => {
    const data = await api<{ channels: Channel[]; emailConfigured: boolean }>("/api/v1/alert-channels");
    setChannels(data.channels);
    setEmailConfigured(data.emailConfigured);
  }, []);
  useEffect(() => void run(reload), [run, reload]);

  const test = async (id: string) => {
    const result = await send<{ ok: boolean; message?: string }>("POST", `/api/v1/alert-channels/${id}/test`);
    await reload();
    if (!result.ok) throw new Error(`The test alert was not delivered: ${result.message ?? "unknown error"}`);
    return "Test alert sent.";
  };
  const create = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const channel = type === "email" ? { type, address: target } : type === "webhook" ? { type, url: target, secret } : { type, url: target };
      const created = await send<{ channel: Channel }>("POST", "/api/v1/alert-channels", { name, events, channel });
      setName("");
      setTarget("");
      setSecret("");
      return test(created.channel.id);
    });
  };
  const change = (id: string, changes: Partial<Channel>) =>
    run(async () => {
      await send("PATCH", `/api/v1/alert-channels/${id}`, changes);
      await reload();
    });
  const remove = (channel: Channel) => {
    if (!window.confirm(`Delete the alert channel "${channel.name}"?`)) return;
    void run(async () => {
      await send("DELETE", `/api/v1/alert-channels/${channel.id}`);
      await reload();
      return "Alert channel deleted.";
    });
  };

  return (
    <div className="stack">
      <div>
        <h1>Alerts</h1>
        <p>Hear about a failed backup, restore or recovery drill where you already look.</p>
      </div>
      <NoticeLine notice={notice} />
      <section className="panel table-wrap">
        <h2>Channels</h2>
        {channels.length === 0 ? (
          <p>None yet. Without a channel, problems are only shown inside OpenLifeboat.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Sends to</th>
                <th>Events</th>
                <th>Last alert</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {channels.map((c) => (
                <tr key={c.id}>
                  <td>{c.name}</td>
                  <td>
                    {TYPES[c.type]}
                    <div className="muted">{c.target}</div>
                  </td>
                  <td>
                    <select
                      aria-label={`Events for ${c.name}`}
                      value={c.events}
                      disabled={busy}
                      onChange={(e) => void change(c.id, { events: e.target.value as Channel["events"] })}
                    >
                      <option value="problems">Problems only</option>
                      <option value="all">Everything</option>
                    </select>
                  </td>
                  <td>
                    {!c.enabled ? (
                      <StatusBadge value="paused" />
                    ) : c.lastError ? (
                      <>
                        <StatusBadge value="failed" />
                        <div className="muted">{c.lastError}</div>
                      </>
                    ) : c.lastSentAt ? (
                      new Date(c.lastSentAt).toLocaleString()
                    ) : (
                      <span className="muted">None yet</span>
                    )}
                  </td>
                  <td>
                    <div className="row">
                      <button className="secondary" disabled={busy} onClick={() => void run(() => test(c.id))}>
                        Send test
                      </button>
                      <button className="secondary" disabled={busy} onClick={() => void change(c.id, { enabled: !c.enabled })}>
                        {c.enabled ? "Pause" : "Resume"}
                      </button>
                      <button className="secondary" disabled={busy} onClick={() => remove(c)}>
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section className="panel stack">
        <h2>Add channel</h2>
        <form className="stack" onSubmit={create}>
          <label>
            Type
            <select
              value={type}
              onChange={(e) => {
                setType(e.target.value as Channel["type"]);
                setTarget("");
              }}
            >
              <option value="slack">Slack incoming webhook (also Mattermost)</option>
              <option value="webhook">Webhook (JSON)</option>
              <option value="email" disabled={!emailConfigured}>
                Email{emailConfigured ? "" : " (set SMTP_URL and SMTP_FROM first)"}
              </option>
            </select>
          </label>
          <label>
            Name
            <input required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label>
            {type === "email" ? "Email address" : "URL (stored encrypted, not shown again)"}
            <input
              type={type === "email" ? "email" : "url"}
              required
              maxLength={2000}
              autoComplete="off"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
            />
          </label>
          {type === "webhook" ? (
            <label>
              Signing secret (optional)
              <input type="password" maxLength={1000} autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} />
            </label>
          ) : null}
          <label>
            Events
            <select value={events} onChange={(e) => setEvents(e.target.value as Channel["events"])}>
              <option value="problems">Problems only</option>
              <option value="all">Everything, including successful backups</option>
            </select>
          </label>
          <button type="submit" disabled={busy}>
            Add and send a test
          </button>
        </form>
      </section>
    </div>
  );
}
