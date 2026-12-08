#!/usr/bin/env node
// Administrative preflight only; not an attestation or an approval credential.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { trustedExecutable } from "./lib/trusted-exec.mjs";

const volumeMounts = [
  { target: "/data", rw: false, error: "data parent must be a read-only named volume" },
  { target: "/data/vault", rw: true, error: "managed vault must be one writable named volume" },
  { target: "/data/cache", rw: true, error: "private state must be one writable named volume" },
];

function attachmentProblems({ c, attachments, vault, cache, parent }) {
  const problems = [];
  if (!attachments?.some((a) => a.id === c?.id))
    problems.push("volume attachment information is incomplete");
  if (
    attachments?.some(
      (a) => a.id !== c?.id && a.mounts?.some((m) => m.Name === vault?.Name && m.RW),
    )
  )
    problems.push("another container has a writable attachment");
  if (
    attachments?.some(
      (a) =>
        a.id !== c?.id && a.mounts?.some((m) => m.Name === cache?.Name || m.Name === parent?.Name),
    )
  )
    problems.push("another container has a private state attachment");
  return problems;
}

export function checkManagedDeployment({ container: c, volumes, attachments }) {
  const problems = [];
  if (!c?.running) problems.push("service is not running");
  if (c?.user !== "1000:1000")
    problems.push("service is not using the dedicated non-root identity");
  if (c?.readOnlyRoot !== true) problems.push("root filesystem is not read-only");
  if (c?.privileged !== false || c.capAdd?.length || c.devices?.length || c.deviceRequests?.length)
    problems.push("service has additional privileges or devices");
  if (!c?.capDrop?.includes("ALL")) problems.push("service does not drop all capabilities");
  if (!c?.securityOpt?.some((s) => /^no-new-privileges[:=]true$/.test(s)))
    problems.push("no-new-privileges is not enabled");
  if (
    [c?.pidMode, c?.ipcMode, c?.networkMode].some(
      (m) => m === "host" || m?.startsWith("container:"),
    )
  )
    problems.push("service shares a host or another container namespace");
  if (
    Object.values(c?.portBindings ?? {})
      .flat()
      .some((binding) => binding?.HostIp !== "127.0.0.1" && binding?.HostIp !== "::1")
  )
    problems.push("service publishes a non-loopback port");
  const data = volumeMounts.map(({ target, rw, error }) => {
    const mounts = c?.mounts?.filter((m) => m.Destination === target) ?? [];
    const mount = mounts[0];
    if (mounts.length !== 1 || mount?.Type !== "volume" || !mount.Name || mount.RW !== rw)
      problems.push(error);
    return mount;
  });
  const [parent, vault, cache] = data;
  if (new Set(data.map((m) => m?.Name)).size !== 3)
    problems.push("vault, parent and private state volumes must be distinct");
  const config =
    c?.mounts?.filter((m) => m.Destination === "/config/reliquary-tc.config.json") ?? [];
  if (config.length !== 1 || config[0]?.Type !== "bind" || config[0].RW !== false)
    problems.push("dedicated configuration is not mounted read-only");
  if (
    c?.mounts?.some(
      (m) =>
        !data.includes(m) && m !== config[0] && !(m.Type === "tmpfs" && m.Destination === "/tmp"),
    )
  )
    problems.push("service has unexpected mounts");
  if (
    data.some((m) => {
      const volume = volumes?.[m?.Name];
      return (
        volume?.driver !== "local" ||
        volume.scope !== "local" ||
        Object.keys(volume.options ?? {}).length !== 0
      );
    })
  )
    problems.push("volume is not an ordinary local volume");
  problems.push(...attachmentProblems({ c, attachments, vault, cache, parent }));
  return problems;
}

const containerFormat = `{"id":{{json .Id}},"running":{{json .State.Running}},
"user":{{json .Config.User}},"readOnlyRoot":{{json .HostConfig.ReadonlyRootfs}},
"privileged":{{json .HostConfig.Privileged}},"capAdd":{{json .HostConfig.CapAdd}},
"capDrop":{{json .HostConfig.CapDrop}},"securityOpt":{{json .HostConfig.SecurityOpt}},
"devices":{{json .HostConfig.Devices}},"deviceRequests":{{json .HostConfig.DeviceRequests}},
"pidMode":{{json .HostConfig.PidMode}},"ipcMode":{{json .HostConfig.IpcMode}},
"networkMode":{{json .HostConfig.NetworkMode}},"portBindings":{{json .HostConfig.PortBindings}},
"mounts":{{json .Mounts}}}`;

function docker(...args) {
  return execFileSync(trustedExecutable("docker"), args, {
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function inspectManagedDeployment(name) {
  const container = JSON.parse(docker("container", "inspect", "--format", containerFormat, name));
  const names = new Set(
    container.mounts
      .filter((m) => m.Type === "volume" && volumeMounts.some((v) => v.target === m.Destination))
      .map((m) => m.Name),
  );
  const volumes = Object.create(null);
  const ids = new Set();
  for (const name of names) {
    volumes[name] = JSON.parse(
      docker(
        "volume",
        "inspect",
        "--format",
        '{"driver":{{json .Driver}},"scope":{{json .Scope}},"options":{{json .Options}}}',
        name,
      ),
    );
    for (const id of docker(
      "ps",
      "-a",
      "--no-trunc",
      "--filter",
      `volume=${name}`,
      "--format",
      "{{.ID}}",
    )
      .split(/\r?\n/)
      .filter(Boolean))
      ids.add(id);
  }
  const attachments = [...ids].map((id) => ({
    id,
    mounts: JSON.parse(docker("container", "inspect", "--format", "{{json .Mounts}}", id)),
  }));
  return checkManagedDeployment({ container, volumes, attachments });
}

const defaultIo = {
  inspect: inspectManagedDeployment,
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

const USAGE = "Usage: node scripts/managed-vault-deployment.mjs <running-container> [--json]";

/** Exit code and output lines for one inspection outcome; `problems` is undefined when it threw. */
function report(problems, json) {
  const code = problems === undefined ? 2 : problems.length ? 1 : 0;
  if (json) {
    const unavailable = problems === undefined ? { error: "inspection unavailable" } : {};
    const result = { ok: code === 0, problems: problems ?? [], ...unavailable };
    return { code, out: [JSON.stringify(result)], err: [] };
  }
  if (code === 2) return { code, out: [], err: ["Managed deployment inspection unavailable"] };
  if (code === 1) return { code, out: [], err: problems.map((p) => `Managed deployment: ${p}`) };
  const verified = "Managed deployment shape verified at inspection time; approval is not enabled.";
  return { code, out: [verified], err: [] };
}

/** `--json` prints one object on stdout instead of the text lines; the exit codes are the same. */
export function main(args, io = defaultIo) {
  const names = args.filter((arg) => arg !== "--json");
  const json = names.length !== args.length;
  if (names.length !== 1 || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(names[0])) {
    io.error(USAGE);
    return 2;
  }
  let problems;
  try {
    problems = io.inspect(names[0]);
  } catch {
    problems = undefined;
  }
  const result = report(problems, json);
  for (const line of result.out) io.log(line);
  for (const line of result.err) io.error(line);
  return result.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main(process.argv.slice(2));
