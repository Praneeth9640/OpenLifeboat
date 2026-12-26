export type Role = "owner" | "backup_admin" | "operator" | "viewer";

export type Permission =
  | "org:read"
  | "org:admin"
  | "integration:read"
  | "integration:write"
  | "backup:read"
  | "backup:write"
  | "backup:cancel"
  | "backup:export"
  | "retention:write"
  | "restore:preview"
  | "restore:execute"
  | "audit:read"
  | "notification:read"
  | "alert:write";

const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  owner: [
    "org:read",
    "org:admin",
    "integration:read",
    "integration:write",
    "backup:read",
    "backup:write",
    "backup:cancel",
    "backup:export",
    "retention:write",
    "restore:preview",
    "restore:execute",
    "audit:read",
    "notification:read",
    "alert:write",
  ],
  backup_admin: [
    "org:read",
    "integration:read",
    "integration:write",
    "backup:read",
    "backup:write",
    "backup:cancel",
    "backup:export",
    "retention:write",
    "restore:preview",
    "restore:execute",
    "audit:read",
    "notification:read",
    "alert:write",
  ],
  operator: [
    "org:read",
    "integration:read",
    "backup:read",
    "backup:cancel",
    "restore:preview",
    "audit:read",
    "notification:read",
  ],
  viewer: ["org:read", "integration:read", "backup:read", "audit:read", "notification:read"],
};

export function permissionsFor(role: Role, canRestore = false): Set<Permission> {
  const perms = new Set(ROLE_PERMISSIONS[role]);
  if (!canRestore) {
    perms.delete("restore:execute");
  } else {
    perms.add("restore:preview");
    perms.add("restore:execute");
  }
  // owners and backup_admins get restore by role even if canRestore flag false, unless explicitly stripped
  if (role === "owner" || role === "backup_admin") {
    perms.add("restore:execute");
  }
  return perms;
}

export function hasPermission(role: Role, permission: Permission, canRestore = false): boolean {
  return permissionsFor(role, canRestore).has(permission);
}

export function assertPermission(role: Role, permission: Permission, canRestore = false): void {
  if (!hasPermission(role, permission, canRestore)) {
    throw new AuthzError(`Missing permission: ${permission}`);
  }
}

export class AuthzError extends Error {
  readonly code = "FORBIDDEN";
  readonly status = 403;
  constructor(message: string) {
    super(message);
    this.name = "AuthzError";
  }
}
