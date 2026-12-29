import { spawnSync } from "node:child_process";

/**
 * The `netizen up` executor — thin, operator-run. It syncs a rendered bundle to the
 * target box and runs `bootstrap.sh` there over ssh. Deliberately not part of the
 * pure/tested core: it shells out to rsync + ssh against a real host, using the
 * operator's key and the box's own .env (secrets never pass through here).
 */

export interface UpOptions {
  host: string; // user@ip
  remoteDir?: string; // default /opt/netizen/<id>
  identity?: string; // -i keyfile
}

/**
 * The rsync `--delete` excludes — pulled out as a pure list (rather than
 * inlined only in the spawnSync call) so the deploy-safety invariants here
 * are unit-testable without shelling out to a real rsync/ssh.
 */
export const RSYNC_DELETE_EXCLUDES = [
  // Secrets are not in the rendered bundle; the box's own .env supplies them.
  "--exclude=.env",
  // The allow-list is GENERATED STATE on the box (written by relay-sync from
  // on-chain membership), not bundle content. Without this exclude, every
  // deploy overwrites it with the empty rendered stub and revokes write
  // access for the whole town until the next sync pass.
  "--exclude=strfry-policy/members.txt",
  // Same for the citizens list (relay-sync CITIZENS_PATH) and the publisher's
  // own signing keys: both are written on the box, and the write policy reads
  // them — wiping either blocks citizen-only kinds / the community record.
  "--exclude=strfry-policy/citizens.txt",
  // And the app keys list (OSP-16, relay-sync APPKEYS_PATH): wiping it cuts
  // off every app a member has permitted until the next sync pass.
  "--exclude=strfry-policy/appkeys.txt",
  // And the group inboxes (OSP-20): kept by the operator on the box. Wiping it
  // stops every members' area from receiving until someone adds the keys again.
  "--exclude=strfry-policy/inboxes.txt",
  "--exclude=strfry-policy/publisher-keys.txt",
  // The monetization opt-out list is also GENERATED / box-edited STATE — an
  // author's consent to be excluded from paid access, set via the admin
  // console, not bundle content. Without this exclude, every deploy wipes
  // it and silently re-monetizes every author who had opted out.
  "--exclude=strfry-policy/metering-excluded.txt",
  // Backup output and the status file an agent reads must survive a deploy.
  "--exclude=ops/status.json",
];

/**
 * Read `ops/status.json` off the running node.
 *
 * This is how `doctor` learns the facts the manifest cannot hold — chiefly
 * whether backups actually reach an off-box target, which depends on secrets
 * that live only in the box's `.env`. The manifest declares intent; this reads
 * what happened.
 *
 * Returns `null` on ANY failure (unreachable host, no such file, malformed
 * JSON), and the caller must treat null as "unverified" rather than "fine" —
 * a check that could not measure has to say so, never assume compliance.
 */
export function readNodeStatus(
  nodeId: string,
  opts: UpOptions,
): { offsite?: string; ok?: boolean; finishedAt?: string } | null {
  const remote = opts.remoteDir ?? `/opt/netizen/${nodeId}`;
  const res = spawnSync(
    "ssh",
    [
      ...(opts.identity ? ["-i", opts.identity] : []),
      // Never hang a diagnostic on an auth prompt: fail fast and report unverified.
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=8",
      opts.host,
      `cat ${remote}/ops/status.json`,
    ],
    { encoding: "utf8" },
  );
  if (res.status !== 0 || !res.stdout) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

export function applyOverSsh(bundleDir: string, nodeId: string, opts: UpOptions): number {
  const remote = opts.remoteDir ?? `/opt/netizen/${nodeId}`;
  const sshCmd = opts.identity ? `ssh -i ${opts.identity}` : "ssh";

  // 1. ensure the remote dir, then sync the bundle into it
  const mk = spawnSync(sshCmd.split(" ")[0], [...(opts.identity ? ["-i", opts.identity] : []), opts.host, `mkdir -p ${remote}`], { stdio: "inherit" });
  if (mk.status !== 0) return mk.status ?? 1;

  const rsync = spawnSync(
    "rsync",
    [
      "-az", "--no-owner", "--no-group",
      "--delete",
      ...RSYNC_DELETE_EXCLUDES,
      "-e",
      sshCmd,
      `${bundleDir}/`,
      `${opts.host}:${remote}/`,
    ],
    { stdio: "inherit" },
  );
  if (rsync.status !== 0) return rsync.status ?? 1;

  // 2. run the idempotent bootstrap on the box
  const run = spawnSync(
    sshCmd.split(" ")[0],
    [...(opts.identity ? ["-i", opts.identity] : []), opts.host, `cd ${remote} && sudo bash bootstrap.sh`],
    { stdio: "inherit" },
  );
  return run.status ?? 1;
}
