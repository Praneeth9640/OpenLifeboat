import { useCallback, useState } from "react";

const GOOD = ["succeeded", "passed", "active", "Done"];
const BAD = ["failed", "interrupted", "error", "needs_reauthorization"];

export function StatusBadge({ value }: { value: string }) {
  const tone = GOOD.includes(value) ? "ok" : BAD.includes(value) ? "bad" : "warn";
  return <span className={`status ${tone}`}>{value.replaceAll("_", " ")}</span>;
}

export type Notice = { tone: "ok" | "bad"; text: string } | null;

export function NoticeLine({ notice }: { notice: Notice }) {
  return (
    <div role="status" aria-live="polite">
      {notice ? <span className={`status ${notice.tone}`}>{notice.text}</span> : null}
    </div>
  );
}

/** Runs a user action, shows its outcome, and blocks a second click while it is running. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const run = useCallback(async (action: () => Promise<string | void>) => {
    setBusy(true);
    setNotice(null);
    try {
      const text = await action();
      if (text) setNotice({ tone: "ok", text });
    } catch (error) {
      setNotice({ tone: "bad", text: error instanceof Error ? error.message : "Something went wrong" });
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, notice, run };
}

/** Mirrors the server's roles to hide actions that would be refused. The server decides. */
export function canWrite(role?: string): boolean {
  return role === "owner" || role === "backup_admin";
}
