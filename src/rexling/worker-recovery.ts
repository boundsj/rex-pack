import { unlinkSync } from "node:fs";
import { type ProcessIdentity, verifyIdentity } from "../sys/process.ts";
import type { ReaderDB } from "./db.ts";

export const REGISTRATION_TTL_MS = 60_000;

type Credential = {
  path: string;
  grant: {
    readerId: string;
    instanceId: string;
    scripted?: true | undefined;
    proof: { method: "register"; expires: number } | { method: "reconnect" };
  };
};

export class WorkerRecovery {
  private readonly db: ReaderDB;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly verify: typeof verifyIdentity;

  constructor(db: ReaderDB, verify = verifyIdentity) {
    this.db = db;
    this.verify = verify;
  }

  restore(credentials: Iterable<Credential>) {
    const files = new Map<string, Credential>();
    for (const file of credentials) {
      if (file.grant.scripted) files.set(file.grant.instanceId, file);
    }
    for (const binding of this.db.liveBindings()) {
      const { readerId, instanceId, pid, startedAt, sessionId, blockId, state } = binding;
      const file = files.get(instanceId);
      if (file && file.grant.readerId !== readerId) throw new Error("Mismatched worker grant.");
      files.delete(instanceId);
      if (pid === null && (!sessionId || !blockId)) {
        this.retire(readerId, file?.path, "start_unknown");
        continue;
      }
      if (state !== "unavailable") this.db.offline(readerId, "coordinator_restart");
      if (pid === null) {
        const proof = file?.grant.proof;
        const deadline =
          proof?.method === "register" ? proof.expires : Date.parse(binding.createdAt) + REGISTRATION_TTL_MS;
        this.awaitRegistration(readerId, file?.path, deadline);
      } else if (startedAt) {
        this.recheck(readerId, file?.path, { pid, startedAt }, 500);
      } else throw new Error("Missing worker identity.");
    }
    // A crash between ending the binding and removing its credential leaves an orphan.
    for (const { path } of files.values()) unlinkSync(path);
  }

  private retire(readerId: string, path: string | undefined, reason: string) {
    this.db.offline(readerId, reason, true);
    if (path) unlinkSync(path);
  }

  private schedule(readerId: string, delay: number, check: () => void) {
    this.connected(readerId);
    const timer = setTimeout(() => {
      this.timers.delete(readerId);
      try {
        check();
      } catch {
        process.emitWarning("Reader storage unavailable.");
      }
    }, delay).unref();
    this.timers.set(readerId, timer);
  }

  awaitRegistration(readerId: string, path: string | undefined, deadline: number) {
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      this.schedule(readerId, remaining, () => this.awaitRegistration(readerId, path, deadline));
    } else if (this.db.binding(readerId)?.pid === null) {
      this.retire(readerId, path, "registration_expired");
    }
  }

  disconnected(readerId: string, path: string, proof: ProcessIdentity) {
    this.schedule(readerId, 500, () => this.recheck(readerId, path, proof, 1000));
  }

  private recheck(readerId: string, path: string | undefined, proof: ProcessIdentity, delay: number) {
    if (this.verify(proof).liveness === "dead") {
      this.retire(readerId, path, "worker_exited");
      return;
    }
    this.schedule(readerId, delay, () => this.recheck(readerId, path, proof, Math.min(delay * 2, 30_000)));
  }

  connected(readerId: string) {
    clearTimeout(this.timers.get(readerId));
    this.timers.delete(readerId);
  }

  close() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
