import { FormEvent, useState } from "react";
import { send } from "./api";
import { useAuth } from "./auth";
import { NoticeLine, useAction } from "./ui";

export function PasswordForm() {
  const { user, refresh } = useAuth();
  const { busy, notice, run } = useAction();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [repeated, setRepeated] = useState("");

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      if (newPassword !== repeated) throw new Error("The new passwords are not the same");
      await send("POST", "/api/v1/auth/password", { currentPassword, newPassword });
      setCurrentPassword("");
      setNewPassword("");
      setRepeated("");
      await refresh();
      return "Password changed. Your other sessions were ended.";
    });
  };
  return (
    <form className="stack" onSubmit={submit}>
      {/* Lets password managers save the new password for the right account. */}
      <input className="sr-only" tabIndex={-1} aria-hidden="true" autoComplete="username" value={user?.email ?? ""} readOnly />
      <label>
        Current password
        <input type="password" required autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} />
      </label>
      <label>
        New password (at least 12 characters)
        <input type="password" required minLength={12} autoComplete="new-password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
      </label>
      <label>
        Repeat the new password
        <input type="password" required autoComplete="new-password" value={repeated} onChange={(e) => setRepeated(e.target.value)} />
      </label>
      <NoticeLine notice={notice} />
      <button type="submit" disabled={busy}>
        Change password
      </button>
    </form>
  );
}
