# ADR 0003: PostgreSQL owns job state

## Context

In 0.1.0 a worker wrote its final status unconditionally. A cancelled job could end as `succeeded`, a redelivered queue
message could run a job twice, and a crashed worker left its job in `running` forever.

## Decisions

1. **PostgreSQL is the only authority on job state.** Queue messages are hints. A lost message is repeated and a duplicate
   one does nothing. BullMQ's own retries are not used.
2. **A worker claims a job** with a conditional update from `queued` to `running` that raises `attempt`. All its later
   writes require the same `attempt`, so a stalled worker cannot affect the attempt that replaced it.
3. **Each attempt has its own storage prefix**, `org/{org}/jobs/{job}/attempt-{n}/`. Partial work can be removed safely.
4. **The manifest row is written in the same transaction** that moves the job to `verification_pending`. Only a passed
   verification sets `succeeded`.
5. **Cancellation is a request** for running jobs. The worker confirms it at a safe boundary.
6. **Restores run at most once.** An interrupted restore is reported, not repeated.
7. **Retention keeps the newest verified recovery point** of each policy at any age, so a policy whose backups keep failing
   does not lose its last good copy.

## Consequences

- Recovery from a crash takes 90 to 120 seconds.
- Workers can be added without coordination.
- Long steps inside a connector must honour `ctx.signal`, or a cancellation waits for them.
