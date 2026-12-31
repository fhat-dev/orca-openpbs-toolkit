#!/usr/bin/env node
import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __fu } from 'node:url'; import { dirname as __dn } from 'node:path'; const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);

// src/cli/opbs.ts
import { readFileSync as readFileSync3, writeFileSync as writeFileSync3 } from "node:fs";
import { basename as basename2, dirname as dirname3 } from "node:path";

// src/core/broker.ts
import { createServer, request } from "node:http";

// src/core/paths.ts
import { mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync, existsSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
function toolkitHome() {
  return process.env.OPENPBS_TOOLKIT_HOME || join(homedir(), ".openpbs-toolkit");
}
var paths = {
  home: () => toolkitHome(),
  profiles: () => join(toolkitHome(), "profiles.json"),
  broker: () => join(toolkitHome(), "broker.json"),
  knownHosts: () => join(toolkitHome(), "known_hosts.json"),
  watches: () => join(toolkitHome(), "watches.json"),
  events: () => join(toolkitHome(), "events.jsonl"),
  pending: () => join(toolkitHome(), "pending-pushes.json"),
  /** Passwords, only where Orca has no usable key store (see worker/passwords.ts). */
  passwords: () => join(toolkitHome(), "passwords.json"),
  origins: () => join(toolkitHome(), "job-origins.json"),
  monitorDir: (profile) => join(toolkitHome(), "monitor", safeName(profile)),
  latest: (profile) => join(toolkitHome(), "monitor", safeName(profile), "latest.json"),
  historyDir: (profile) => join(toolkitHome(), "monitor", safeName(profile), "history"),
  factsDir: (profile) => join(toolkitHome(), "facts", safeName(profile))
};
function safeName(s) {
  return s.replace(/[^A-Za-z0-9._-]/g, "_");
}
function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}
function readJsonStrict(file, fallback) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return fallback;
    throw err;
  }
  return JSON.parse(text);
}
function readJsonl(file) {
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
    }
  }
  return out;
}

// src/core/broker.ts
var RpcError = class extends Error {
  code;
  status;
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
};
var MAX_STDIN = 16 * 1024 * 1024;
var MAX_BODY = Math.ceil(MAX_STDIN / 3) * 4 + 1024 * 1024;
var BrokerUnavailable = class extends Error {
};
function brokerInfo() {
  return readJson(paths.broker(), null);
}
function call(method, body = {}, timeoutMs = 18e4) {
  const info = brokerInfo();
  if (!info) return Promise.reject(new BrokerUnavailable("the OpenPBS Toolkit plugin is not running (no broker.json). Open Orca and enable the plugin."));
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: info.port,
        method: "POST",
        path: `/v1/${method}`,
        headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            const doc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (doc.ok) resolve(doc.result);
            else reject(new RpcError(doc.error?.code ?? "error", doc.error?.message ?? "request failed", res.statusCode ?? 500));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`broker call ${method} timed out`)));
    req.on("error", (err) => {
      if (err.code === "ECONNREFUSED" || err.code === "ECONNRESET") reject(new BrokerUnavailable("the OpenPBS Toolkit plugin is not running (broker refused the connection). Open Orca and enable the plugin."));
      else reject(err);
    });
    req.end(payload);
  });
}

// src/core/profileio.ts
var PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
var EXPORT_KIND = "openpbs-toolkit-profiles";
function pick(p) {
  const out = {
    name: p.name,
    host: p.host,
    port: p.port,
    user: p.user,
    auth: p.auth ?? "password",
    pbsServers: p.pbsServers?.length ? [...p.pbsServers] : void 0,
    pbsBin: p.pbsBin,
    scratch: p.scratch,
    folders: p.folders?.map((f) => ({ alias: f.alias, path: f.path })),
    defaultFolder: p.defaultFolder,
    restrictFolders: p.restrictFolders,
    projects: p.projects?.map((x) => ({ code: x.code, label: x.label })),
    defaultProject: p.defaultProject,
    timezone: p.timezone,
    enabled: p.enabled
  };
  return JSON.parse(JSON.stringify(out));
}
function exportProfiles(profiles, names, now = /* @__PURE__ */ new Date()) {
  let chosen = profiles;
  if (names?.length) {
    const missing = names.filter((n) => !profiles.some((p) => p.name === n));
    if (missing.length) throw new Error(`no profile named ${missing.map((n) => `"${n}"`).join(", ")} (have: ${profiles.map((p) => p.name).join(", ") || "none"})`);
    chosen = [...new Set(names)].map((n) => profiles.find((p) => p.name === n));
  }
  return { kind: EXPORT_KIND, version: 1, exportedAt: now.toISOString(), profiles: chosen.map((p) => pick(p)) };
}
var isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
var optStr = (v) => typeof v === "string" ? v : void 0;
function parseProfileExport(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("not a profile export: the text is not JSON");
  }
  if (!isObj(data) || !Array.isArray(data.profiles)) throw new Error('not a profile export: no "profiles" list');
  if (data.kind !== void 0 && data.kind !== EXPORT_KIND) throw new Error(`not a profile export (kind "${String(data.kind)}")`);
  if (data.version !== void 0 && data.version !== 1) throw new Error(`profile export version ${String(data.version)} is newer than this toolkit understands; update the plugin`);
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const [i, raw] of data.profiles.entries()) {
    if (!isObj(raw)) throw new Error(`profile ${i + 1} is not an object`);
    const name = optStr(raw.name);
    if (!name || !PROFILE_NAME_RE.test(name)) throw new Error(`profile ${i + 1}: name ${JSON.stringify(raw.name ?? null)} is not valid (lowercase letters, digits and dashes)`);
    if (seen.has(name)) throw new Error(`profile "${name}" is in the file twice`);
    seen.add(name);
    if (!optStr(raw.host) || !optStr(raw.user)) throw new Error(`profile "${name}" has no host or user`);
    if (raw.auth !== void 0 && raw.auth !== "key" && raw.auth !== "password") throw new Error(`profile "${name}": auth must be key or password`);
    if (raw.port !== void 0 && typeof raw.port !== "number") throw new Error(`profile "${name}": port must be a number`);
    for (const k of ["pbsServers", "folders", "projects"]) if (raw[k] !== void 0 && !Array.isArray(raw[k])) throw new Error(`profile "${name}": ${k} must be a list`);
    for (const k of ["restrictFolders", "enabled"]) if (raw[k] !== void 0 && typeof raw[k] !== "boolean") throw new Error(`profile "${name}": ${k} must be true or false`);
    for (const k of ["pbsBin", "scratch", "defaultFolder", "defaultProject", "timezone"]) if (raw[k] !== void 0 && typeof raw[k] !== "string") throw new Error(`profile "${name}": ${k} must be text`);
    if (raw.folders?.some((f) => !isObj(f) || typeof f.alias !== "string" || typeof f.path !== "string")) throw new Error(`profile "${name}": each folder needs an alias and a path`);
    if (raw.projects?.some((x) => !isObj(x) || typeof x.code !== "string" || x.label !== void 0 && typeof x.label !== "string")) throw new Error(`profile "${name}": each project needs a code`);
    if (raw.pbsServers?.some((x) => typeof x !== "string")) throw new Error(`profile "${name}": PBS servers must be names`);
    out.push(pick(raw));
  }
  if (!out.length) throw new Error("the file holds no profiles");
  return out;
}
function takenNames(incoming, existing) {
  return incoming.filter((p) => existing.some((e) => e.name === p.name)).map((p) => p.name);
}
function takenMessage(names) {
  return `nothing imported: ${names.length === 1 ? `a profile named "${names[0]}" already exists` : `profiles named ${names.map((n) => `"${n}"`).join(", ")} already exist`} here. Rename or remove ${names.length === 1 ? "it" : "them"} first, then import again.`;
}
function describeImport(results) {
  return results.map((r) => {
    const extra = [r.needsPassword ? "needs its password" : "", r.warning ?? ""].filter(Boolean).join("; ");
    return `${r.name}: added${extra ? ` \u2014 ${extra}` : ""}`;
  });
}

// src/core/profiles.ts
function loadProfiles() {
  const f = readJson(paths.profiles(), { version: 1, profiles: [] });
  if (!Array.isArray(f.profiles)) f.profiles = [];
  return f;
}
function getProfile(name) {
  const f = loadProfiles();
  const want = name || process.env.OPBS_PROFILE || f.defaultProfile || (f.profiles.length === 1 ? f.profiles[0].name : void 0);
  return f.profiles.find((p) => p.name === want) ?? null;
}
function connectionPin(p) {
  return JSON.stringify([p.uid ?? null, p.user, p.host.toLowerCase(), p.port ?? null, p.auth ?? "password", p.keyPath ?? null, p.jumps ?? null, p.sshConfig !== false]);
}

// src/core/route.ts
function parseJumpSpec(spec) {
  const s = spec.trim();
  const m = /^(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(s);
  if (!m) throw new Error(`bad jump host "${spec}" (user@host[:port])`);
  return { user: m[1], host: m[2].replace(/^\[|\]$/g, ""), port: m[3] ? Number(m[3]) : void 0 };
}
function parseJumpList(spec) {
  if (!spec || !spec.trim() || spec.trim() === "none") return [];
  return spec.split(",").map(parseJumpSpec);
}
function formatJumps(jumps) {
  return (jumps ?? []).map((j) => `${j.user ? `${j.user}@` : ""}${j.host}${j.port ? `:${j.port}` : ""}`).join(",");
}

// src/core/orcatag.ts
var QSUB_VALUE = new Set("aAcCejJklmMNopPqrRSuvW");
var QSUB_FLAG = new Set("fhIVXz");

// src/core/pbs/units.ts
var MEM_UNITS = { b: 1 / 1024, kb: 1, mb: 1024, gb: 1024 ** 2, tb: 1024 ** 3, pb: 1024 ** 4 };
function formatWalltime(seconds) {
  if (seconds === null || seconds === void 0) return "-";
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor(s % 3600 / 60);
  const sec = s % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}
function describeExit(status) {
  if (status === null || status === void 0) return "no exit status";
  if (status === 0) return "exit 0 (success)";
  if (status === 143) return "exit 143 (SIGTERM: qdel or walltime kill)";
  if (status === 137) return "exit 137 (SIGKILL: usually out of memory, or qdel -W force)";
  if (status === 139) return "exit 139 (SIGSEGV: crash)";
  if (status === 134) return "exit 134 (SIGABRT: crash/assert)";
  if (status === 271) return "exit 271 (killed by PBS with SIGTERM: qdel or walltime)";
  if (status === 265) return "exit 265 (killed by PBS with SIGKILL: qdel -W force, or memory limit)";
  if (status > 256) return `exit ${status} (killed by PBS with signal ${status - 256})`;
  if (status > 128) return `exit ${status} (signal ${status - 128})`;
  if (status < 0) return `exit ${status} (PBS failure before the script ran)`;
  return `exit ${status} (program's own exit code)`;
}

// src/core/pbs/parse.ts
var FINISHED_STATES = /* @__PURE__ */ new Set(["F", "X"]);
var isFinished = (state) => FINISHED_STATES.has(state);
var BYTES = { "": 1024, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4, p: 1024 ** 5 };

// src/core/events.ts
function loadWatches(strict = false) {
  const f = (strict ? readJsonStrict : readJson)(paths.watches(), { version: 1, watches: [] });
  if (!Array.isArray(f.watches)) f.watches = [];
  return f;
}
function normalizeJobId(id) {
  return id.trim().split("@")[0];
}
function sameJob(a, b) {
  const na = normalizeJobId(a);
  const nb = normalizeJobId(b);
  if (na === nb) return true;
  const seq = (s) => s.split(".")[0];
  return (!na.includes(".") || !nb.includes(".")) && seq(na) === seq(nb);
}
function findJob(jobs, id) {
  const top = jobs.find((j) => sameJob(j.id, id));
  if (top) return top;
  const m = /^(\d+)\[(\d+)\](?:\.([^@]+))?/.exec(normalizeJobId(id));
  if (!m) return void 0;
  const parent = jobs.find((j) => j.isArray && j.id.startsWith(`${m[1]}[]`) && (!m[3] || j.id.endsWith(`.${m[3]}`)));
  const sj = parent?.subjobs.find((x) => x.index === Number(m[2]));
  if (!parent || !sj) return void 0;
  return {
    ...parent,
    id: sj.id,
    name: `${parent.name}[${sj.index}]`,
    state: sj.state,
    nodes: sj.nodes,
    stime: sj.stime ?? null,
    obittime: sj.obittime ?? null,
    exitStatus: sj.exitStatus ?? null,
    comment: sj.comment ?? null,
    used: {},
    isArray: false,
    array: null,
    subjobs: []
  };
}
function summarizeSubjobs(j) {
  const by = /* @__PURE__ */ new Map();
  let failed = 0;
  for (const s of j.subjobs) {
    by.set(s.state, (by.get(s.state) ?? 0) + 1);
    if (isFinished(s.state) && s.exitStatus !== null && s.exitStatus !== void 0 && s.exitStatus !== 0) failed++;
  }
  const parts = [...by.entries()].map(([k, v]) => `${v} ${k}`);
  return `${j.subjobs.length} total (${parts.join(", ")})${failed ? `, ${failed} failed` : ""}`;
}
function readEvents(sinceMs = 0, profile) {
  return readJsonl(paths.events()).filter((e) => e.at >= sinceMs && (!profile || e.profile === profile));
}

// src/core/store.ts
function readLatest(profile) {
  return readJson(paths.latest(profile), null);
}

// src/core/collect.ts
var FOLDER_USAGE = [
  "d=$1",
  `case $d in '$HOME'*) d="$HOME\${d#'$HOME'}" ;; esac`,
  '[ -d "$d" ] || { echo MISSING; exit 0; }',
  'echo @@DF; df -Pk "$d" 2>/dev/null | tail -n 1',
  'if command -v lfs >/dev/null 2>&1; then echo @@LFS; lfs quota -h -u "$(id -un)" "$d" 2>&1; fi',
  "true"
].join("\n");

// src/core/livelog.ts
var LOG_CHUNK = 1024 * 1024;

// src/cli/opbs.ts
import { StringDecoder } from "node:string_decoder";

// src/core/facts.ts
import { join as join2 } from "node:path";

// src/core/factlabels.ts
function fmtTime(ms, zone = "UTC") {
  if (!ms) return "?";
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(ms);
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  }
}

// src/core/facts.ts
var factsFiles = (profile) => {
  const dir = paths.factsDir(profile);
  return {
    dir,
    current: join2(dir, "current.json"),
    changes: join2(dir, "changes.jsonl"),
    md: join2(dir, "FACTS.md"),
    notes: join2(dir, "notes.md"),
    ack: join2(dir, "ack.json"),
    days: join2(dir, "days")
  };
};
function loadFacts(profile) {
  const f = readJson(factsFiles(profile).current, null);
  return f && f.version === 1 ? f : null;
}
function readChanges(profile, sinceMs = 0) {
  return readJsonl(factsFiles(profile).changes).filter((c) => c.at >= sinceMs);
}
function arraySize(spec) {
  const m = /^(\d+)-(\d+)(?::(\d+))?/.exec(spec.trim());
  if (!m) return null;
  const [a, b, step] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 1)];
  return b >= a && step > 0 ? Math.floor((b - a) / step) + 1 : null;
}

// src/core/skill.ts
import { createHash } from "node:crypto";
import { cpSync, existsSync as existsSync2, mkdirSync as mkdirSync2, readdirSync, readFileSync as readFileSync2, renameSync as renameSync2, rmSync, writeFileSync as writeFileSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { basename, dirname as dirname2, join as join3, relative, sep } from "node:path";
var SKILL_NAME = "openpbs";
var MANIFEST = ".opbs-skill.json";
function skillTargets(env = process.env, home = homedir2()) {
  const claude = env.CLAUDE_CONFIG_DIR || join3(home, ".claude");
  const codex = env.CODEX_HOME || join3(home, ".codex");
  return [
    { agent: "claude", label: "Claude Code", root: claude, dir: join3(claude, "skills", SKILL_NAME) },
    { agent: "codex", label: "Codex", root: codex, dir: join3(codex, "skills", SKILL_NAME) }
  ];
}
var bundledSkillDir = (pluginRoot) => join3(pluginRoot, "skills", SKILL_NAME);
function files(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === MANIFEST || e.name.startsWith(".")) continue;
      const p = join3(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(relative(dir, p).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.sort();
}
var sha = (file) => createHash("sha256").update(readFileSync2(file)).digest("hex");
var hashes = (dir) => Object.fromEntries(files(dir).map((f) => [f, sha(join3(dir, f))]));
function skillVersion(dir) {
  try {
    return /^version:\s*(\S+)/m.exec(readFileSync2(join3(dir, "SKILL.md"), "utf8"))?.[1] ?? null;
  } catch {
    return null;
  }
}
function skillStatus(bundled, t) {
  const base = { agent: t.agent, label: t.label, dir: t.dir, agentPresent: existsSync2(t.root), bundled: skillVersion(bundled) };
  if (!existsSync2(t.dir)) return { ...base, state: "not-installed", installed: null };
  let m = null;
  try {
    m = JSON.parse(readFileSync2(join3(t.dir, MANIFEST), "utf8"));
  } catch {
    return { ...base, state: "foreign", installed: skillVersion(t.dir) };
  }
  const now = hashes(t.dir);
  const same = (a, b) => {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
  };
  if (!same(now, m.files)) return { ...base, state: "modified", installed: m.version };
  return { ...base, state: same(now, hashes(bundled)) ? "current" : "outdated", installed: m.version };
}
var SkillError = class extends Error {
};
function installSkill(bundled, t, o = {}) {
  if (!existsSync2(join3(bundled, "SKILL.md"))) throw new SkillError(`the plugin's skill is missing (${bundled})`);
  const st = skillStatus(bundled, t);
  if (st.state === "current") return st;
  if ((st.state === "modified" || st.state === "foreign") && !o.force) {
    throw new SkillError(
      st.state === "modified" ? `${t.dir} was edited after it was installed; not replacing it (use --force to replace it; the edited copy is kept as a backup)` : `${t.dir} exists and was not installed by the OpenPBS Toolkit; not touching it (use --force to replace it; it is kept as a backup)`
    );
  }
  const now = o.now ?? Date.now();
  mkdirSync2(dirname2(t.dir), { recursive: true });
  const tmp = `${t.dir}.tmp-${process.pid}-${now}`;
  rmSync(tmp, { recursive: true, force: true });
  cpSync(bundled, tmp, { recursive: true, filter: (src) => src === bundled || !basename(src).startsWith(".") });
  const manifest = { version: skillVersion(tmp), files: hashes(tmp), installedAt: now };
  writeFileSync2(join3(tmp, MANIFEST), JSON.stringify(manifest, null, 2) + "\n");
  if (existsSync2(t.dir)) {
    const aside = st.state === "outdated" ? `${t.dir}.old-${process.pid}-${now}` : `${t.dir}.bak-${new Date(now).toISOString().replace(/[:.]/g, "-")}`;
    renameSync2(t.dir, aside);
    renameSync2(tmp, t.dir);
    if (st.state === "outdated") rmSync(aside, { recursive: true, force: true });
  } else renameSync2(tmp, t.dir);
  return skillStatus(bundled, t);
}
function uninstallSkill(bundled, t, o = {}) {
  const st = skillStatus(bundled, t);
  if (st.state === "not-installed") return st;
  if ((st.state === "modified" || st.state === "foreign") && !o.force) throw new SkillError(`${t.dir} was ${st.state === "modified" ? "edited after it was installed" : "not installed by the OpenPBS Toolkit"}; not removing it (use --force)`);
  rmSync(t.dir, { recursive: true, force: true });
  return skillStatus(bundled, t);
}
function findPluginRoot(fromDir) {
  let d = fromDir;
  for (let i = 0; i < 5; i++) {
    if (existsSync2(join3(d, "orca-plugin.json"))) return d;
    const up = dirname2(d);
    if (up === d) break;
    d = up;
  }
  return null;
}
function chooseTargets(agent, targets = skillTargets()) {
  if (agent && agent !== "all") {
    const t = targets.find((x) => x.agent === agent);
    if (!t) throw new SkillError(`unknown agent "${agent}" (claude, codex or all)`);
    return [t];
  }
  if (agent === "all") return targets;
  const present = targets.filter((t) => existsSync2(t.root));
  if (!present.length) throw new SkillError(`neither ${targets.map((t) => t.root).join(" nor ")} exists; pass --agent claude|codex to install anyway`);
  return present;
}

// src/cli/opbs.ts
import { fileURLToPath } from "node:url";
var VERSION = "0.1.9";
var BOOL_FLAGS = /* @__PURE__ */ new Set(["force", "stdin", "ack", "changes", "path", "stderr", "enabled", "no-ssh-config", "json", "help", "h", "f", "follow", "refresh", "cluster", "account", "no-tee", "no-watch", "no-push", "push", "remote", "password", "password-stdin", "all", "disabled", "restrict", "no-restrict"]);
var OPTIONAL_VALUE = /* @__PURE__ */ new Set(["key"]);
function parseArgs(argv) {
  const out = { _: [], flags: {}, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      out.rest = argv.slice(i + 1);
      break;
    }
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s, 2);
      if (v !== void 0) out.flags[k] = v;
      else if (BOOL_FLAGS.has(k)) out.flags[k] = true;
      else if (OPTIONAL_VALUE.has(k) && (i + 1 >= argv.length || argv[i + 1].startsWith("-"))) out.flags[k] = true;
      else out.flags[k] = argv[++i] ?? "";
    } else if (a.startsWith("-") && a.length > 1 && !/^-\d/.test(a)) {
      const k = a.slice(1);
      if (BOOL_FLAGS.has(k)) out.flags[k] = true;
      else out.flags[k] = argv[++i] ?? "";
    } else out._.push(a);
  }
  return out;
}
var str = (a, ...keys) => {
  for (const k of keys) if (typeof a.flags[k] === "string") return a.flags[k];
  return void 0;
};
var bool = (a, ...keys) => keys.some((k) => a.flags[k] === true);
var UsageError = class extends Error {
};
function die(message, code = 1) {
  process.stderr.write(`opbs: ${message}
`);
  process.exit(code);
}
function print(v, json, human) {
  process.stdout.write(json ? JSON.stringify(v, null, 2) + "\n" : human() + "\n");
}
function parseDuration(s, fallbackMs) {
  if (!s) return fallbackMs;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(s.trim());
  if (!m) throw new UsageError(`bad duration "${s}" (e.g. 90s, 30m, 4h)`);
  const mult = { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2] ?? "s"];
  return Number(m[1]) * mult;
}
function resolveProfile(a) {
  const name = str(a, "profile", "p");
  const p = getProfile(name);
  if (!p) {
    const names = loadProfiles().profiles.map((x) => x.name);
    die(name ? `no profile "${name}" (have: ${names.join(", ") || "none"})` : names.length ? `several profiles (${names.join(", ")}); pass --profile or set a default (opbs profile default <name>)` : "no profile yet: add one in the OpenPBS panel in Orca, or `opbs profile add`", 5);
  }
  return p;
}
function callerIdentity() {
  return {
    terminalId: process.env.OPENPBS_ORCA_TERMINAL || process.env.ORCA_TERMINAL_ID || void 0,
    sessionId: process.env.ORCA_AGENT_SESSION_ID || void 0,
    /** A hint for the worker when it cannot ask Orca what this session is. */
    chat: inOrcaChat() || void 0,
    cwd: process.cwd()
  };
}
function inOrcaChat() {
  return process.env.ORCA_STRUCTURED_SESSION === "1";
}
function deliveryNote(w) {
  if (w.delivery) return w.delivery;
  if (!w.terminalId && !w.sessionId) return "desktop notification (no Orca agent detected); run `opbs wait <id>` in the background to be told when it ends";
  return w.push === false ? "desktop notification only" : "see `opbs doctor` for whether events can reach this agent";
}
var ago = (ms) => {
  if (!ms) return "-";
  const s = Math.round((Date.now() - ms) / 1e3);
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 172800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};
function table(rows) {
  if (!rows.length) return "";
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => r.map((c, i) => i === r.length - 1 ? c : c.padEnd(w[i])).join("  ")).join("\n");
}
function jobRow(j) {
  const res = `${j.requested.ngpus ? `${j.requested.ngpus}g ` : ""}${j.requested.ncpus ?? "?"}c`;
  const wall2 = `${formatWalltime(j.used.walltimeS)}/${formatWalltime(j.requested.walltimeS)}`;
  const tail = isFinished(j.state) ? `exit ${j.exitStatus ?? "?"} ${ago(j.obittime)}` : j.state === "Q" ? `queued ${ago(j.qtime)}` : (j.comment ?? "").slice(0, 50);
  return [j.id, j.name.slice(0, 24), j.state, j.queue, res, wall2, j.isArray && j.subjobs.length ? `[${summarizeSubjobs(j)}] ${tail}` : tail];
}
function jobDetail(j, p) {
  const lines = [
    `${j.id}  ${j.name}  (profile ${p.name}, ${p.host})`,
    `state      ${j.state}${j.movedTo ? ` (routed to ${j.movedTo})` : ""}   queue ${j.queue}   server ${j.pbsServer}   project ${j.project ?? "-"}`,
    `requested  ${j.requested.ngpus ?? 0} GPU, ${j.requested.ncpus ?? "?"} CPU, ${j.requested.memKb ? Math.round(j.requested.memKb / 1048576) + " GB" : "?"} mem, walltime ${formatWalltime(j.requested.walltimeS)}${j.select ? `   select=${j.select}` : ""}`,
    `used       walltime ${formatWalltime(j.used.walltimeS)}, cput ${formatWalltime(j.used.cputS)}, mem ${j.used.memKb ? Math.round(j.used.memKb / 1048576) + " GB" : "-"}`,
    `times      queued ${j.qtime ? new Date(j.qtime).toLocaleString() : "-"}, started ${j.stime ? new Date(j.stime).toLocaleString() : "-"}, ended ${j.obittime ? new Date(j.obittime).toLocaleString() : "-"}`
  ];
  if (j.orca) lines.push(`orca       project ${j.orca.project}, workspace ${j.orca.workspace}`);
  if (j.nodes.length) lines.push(`nodes      ${j.nodes.join(", ")}`);
  if (isFinished(j.state)) lines.push(`outcome    ${describeExit(j.exitStatus)} (scheduler outcome; check the log for the program's own result)`);
  if (j.comment) lines.push(`comment    ${j.comment}`);
  if (j.gpuUsage.length) lines.push(`gpus       ${j.gpuUsage.map((g) => `${g.host}#${g.index} sm ${g.smUtilAvg ?? "?"}% mem ${g.maxMemUsedMb ?? "?"}MB`).join("; ")}`);
  if (j.isArray && j.subjobs.length) {
    lines.push(`subjobs    ${summarizeSubjobs(j)}`);
    const failed = j.subjobs.filter((s) => isFinished(s.state) && s.exitStatus && s.exitStatus !== 0);
    if (failed.length) lines.push(`failed     ${failed.slice(0, 20).map((s) => `${s.index}:${s.exitStatus}`).join(" ")}`);
  }
  lines.push(`output     ${j.outputPath ?? "-"}`);
  lines.push(`next       opbs log ${j.id}${p.name !== loadProfiles().defaultProfile ? ` --profile ${p.name}` : ""}`);
  return lines.join("\n");
}
async function snapshot(a, p) {
  if (bool(a, "refresh")) await call("refresh", { profile: p.name, uid: p.uid ?? null, cluster: bool(a, "cluster") });
  return readLatest(p.name);
}
async function readPassword(a) {
  if (bool(a, "password-stdin")) return readFileSync3(0, "utf8").replace(/\r?\n$/, "");
  if (!process.stdin.isTTY) throw new UsageError("no terminal to read the password from; use --password-stdin, or set it in the OpenPBS panel in Orca");
  process.stderr.write("Cluster password (not echoed): ");
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let pw = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (ch) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          return resolve(pw);
        }
        const code = c.charCodeAt(0);
        if (code === 3) {
          stdin.setRawMode(false);
          process.stderr.write("\n");
          return reject(new UsageError("cancelled"));
        }
        if (code === 127 || code === 8) pw = pw.slice(0, -1);
        else pw += c;
      }
    };
    stdin.on("data", onData);
  });
}
function warnPasswordFile(profiles) {
  const hit = profiles.filter((p) => p.passwordWarning);
  if (hit.length) process.stderr.write(`warning (${hit.map((p) => p.name).join(", ")}): ${hit[0].passwordWarning}
`);
}
async function warnPasswordFileFor(name) {
  const r = await call("profiles").catch(() => null);
  warnPasswordFile((r?.profiles ?? []).filter((p) => p.name === name));
}
async function cmdProfile(a) {
  const sub = a._[1] ?? "list";
  const json = bool(a, "json");
  if (sub === "list") {
    const r = await call("profiles").catch((err) => {
      if (!(err instanceof BrokerUnavailable)) throw err;
      const f = loadProfiles();
      return { offline: true, defaultProfile: f.defaultProfile, profiles: f.profiles.map((p) => ({ ...p, status: null, hasPassword: false, locked: false, passwordWarning: void 0 })) };
    });
    print(
      r,
      json,
      () => r.profiles.length ? table([
        ["", "NAME", "AUTH", "USER@HOST", "PROJECTS", "CONNECTION"],
        ...r.profiles.map((p) => [
          p.name === r.defaultProfile ? "*" : "",
          p.name,
          p.passwordWarning ? "password (file)" : p.auth ?? "password",
          `${p.user}@${p.host}${p.jumps?.length ? ` via ${formatJumps(p.jumps)}` : ""}`,
          p.projects.map((x) => x.code === p.defaultProject ? `${x.code}*` : x.code).join(",") || "-",
          "offline" in r ? "(Orca not running)" : p.locked ? "LOCKED (password rejected)" : p.auth !== "key" && !p.hasPassword ? "no password" : p.status ? `${p.status.state}${p.status.message ? `: ${p.status.message}` : ""}` : "not connected yet"
        ])
      ]) : "No profiles. Add one: opbs profile add --name hpc --host <login-host> --user <user> [--key [PATH] | --password]"
    );
    if (!json && !("offline" in r)) warnPasswordFile(r.profiles);
    return;
  }
  if (sub === "add" || sub === "update") {
    const name2 = str(a, "name") ?? a._[2];
    if (!name2) throw new UsageError(PROFILE_ADD_USAGE);
    const existing = getProfile(name2);
    if (!existing && (!str(a, "host") || !str(a, "user"))) throw new UsageError(PROFILE_ADD_USAGE);
    const keyFlag = a.flags.key;
    const authFlag = str(a, "auth");
    if (authFlag && authFlag !== "key" && authFlag !== "password") throw new UsageError("--auth key|password");
    const auth = keyFlag !== void 0 || authFlag === "key" ? "key" : bool(a, "password") || authFlag === "password" ? "password" : existing?.auth ?? (existing ? "password" : "key");
    const projects = str(a, "project", "projects")?.split(",").map((c) => ({ code: c.trim() })).filter((x) => x.code);
    const jumpSpec = str(a, "jump");
    let jumps = existing?.jumps;
    try {
      if (jumpSpec !== void 0) jumps = parseJumpList(jumpSpec).map((j) => ({ ...j, keyPath: str(a, "jump-key") }));
    } catch (err) {
      throw new UsageError(err.message);
    }
    const profile = {
      name: name2,
      user: str(a, "user") ?? existing?.user ?? "",
      host: str(a, "host") ?? existing?.host,
      port: str(a, "port") ? Number(str(a, "port")) : void 0,
      auth,
      keyPath: typeof keyFlag === "string" && keyFlag ? keyFlag : void 0,
      pbsServers: str(a, "pbs-servers")?.split(","),
      timezone: str(a, "timezone"),
      pbsBin: str(a, "pbs-bin"),
      folders: parseFolders(str(a, "folders")),
      defaultFolder: str(a, "default-folder"),
      restrictFolders: bool(a, "no-restrict") ? false : bool(a, "restrict") ? true : void 0,
      projects: projects ?? existing?.projects,
      defaultProject: str(a, "default-project") ?? projects?.[0]?.code ?? existing?.defaultProject,
      jumps,
      sshConfig: bool(a, "no-ssh-config") ? false : existing?.sshConfig ?? true,
      enabled: bool(a, "disabled") ? false : bool(a, "enabled") ? true : void 0
    };
    const needPassword = auth === "password" && (!existing || existing.auth === "key" || bool(a, "password-stdin"));
    const password = needPassword ? await readPassword(a) : void 0;
    const saved = await call("profile.save", { profile, password, expectUid: existing ? existing.uid ?? "" : null });
    process.stdout.write(`saved profile ${saved.name} (${saved.user}@${saved.host})
`);
    if (password) await warnPasswordFileFor(saved.name);
    const t = await call("profile.test", { name: saved.name, uid: saved.uid ?? null });
    process.stdout.write(t.ok ? `connection ok: ${t.message}
` : `connection failed: ${t.message}
`);
    return;
  }
  if (sub === "export") return cmdProfileExport(a);
  if (sub === "import") return cmdProfileImport(a);
  const name = a._[2] ?? str(a, "name", "profile");
  if (!name) throw new UsageError(`opbs profile ${sub} <name>`);
  const local = getProfile(name);
  if (!local) die(`no profile named "${name}" (have: ${loadProfiles().profiles.map((x) => x.name).join(", ") || "none"})`, 5);
  const pin = { name, uid: local.uid ?? null };
  if (sub === "set-password") {
    const stored = await call("profile.password", { ...pin, conn: connectionPin(local), password: await readPassword(a) });
    if (stored?.passwordWarning) process.stderr.write(`warning: ${stored.passwordWarning}
`);
    const t = await call("profile.test", { ...pin, conn: connectionPin(local) });
    process.stdout.write(t.ok ? `password stored; ${t.message}
` : `password stored, but: ${t.message}
`);
  } else if (sub === "test") {
    const t = await call("profile.test", pin);
    print(t, json, () => t.ok ? `ok: ${t.message}` : `failed: ${t.message}`);
    if (!t.ok) process.exitCode = 1;
  } else if (sub === "remove") {
    await call("profile.remove", pin);
    process.stdout.write(`removed ${name} and its stored password
`);
  } else if (sub === "rename") {
    const to = a._[3] ?? str(a, "to");
    if (!to) throw new UsageError("opbs profile rename <name> <new-name>");
    await call("profile.rename", { from: name, to, uid: pin.uid });
    process.stdout.write(`renamed ${name} to ${to} (password, snapshot and watches moved)
`);
  } else if (sub === "default") {
    await call("profile.default", pin);
    process.stdout.write(`default profile: ${name}
`);
  } else if (sub === "forget-host-key") {
    await call("profile.forgetHostKey", pin);
    process.stdout.write(`forgot the pinned host key for ${name}; the next connection pins the new one
`);
  } else throw new UsageError(`unknown: opbs profile ${sub}`);
}
async function cmdProfileExport(a) {
  let out;
  try {
    out = exportProfiles(loadProfiles().profiles, a._.slice(2));
  } catch (err) {
    throw new UsageError(err.message);
  }
  if (!out.profiles.length) throw new UsageError("no profiles to export");
  const text = JSON.stringify(out, null, 2) + "\n";
  const file = str(a, "output", "o");
  if (!file || file === "-") return void process.stdout.write(text);
  try {
    writeFileSync3(file, text, { flag: bool(a, "force") ? "w" : "wx" });
  } catch (err) {
    if (err.code === "EEXIST") throw new UsageError(`${file} already exists; pass --force to overwrite it`);
    throw err;
  }
  process.stdout.write(`exported ${out.profiles.length} profile(s) to ${file}: ${out.profiles.map((p) => p.name).join(", ")}
`);
  process.stdout.write("not included (they belong to this computer): passwords, key files, jump hosts\n");
}
async function cmdProfileImport(a) {
  const file = a._[2];
  const extra = Object.keys(a.flags).filter((k) => k !== "json");
  if (!file || a._.length > 3 || extra.length || a.rest.length) throw new UsageError(`opbs profile import <file|->  (one file${extra.length ? `; unknown option --${extra[0]}` : ""})`);
  let incoming;
  try {
    incoming = parseProfileExport(readFileSync3(file === "-" ? 0 : file, "utf8"));
  } catch (err) {
    throw new UsageError(`${file === "-" ? "stdin" : file}: ${err.message}`);
  }
  const taken = takenNames(incoming, loadProfiles().profiles);
  if (taken.length) die(takenMessage(taken), 1);
  const r = await call("profile.import", { profiles: incoming });
  print(r.results, bool(a, "json"), () => {
    const lines = describeImport(r.results);
    const pw = r.results.filter((x) => x.needsPassword).map((x) => x.name);
    if (pw.length) lines.push(`passwords are not in the file; set them: ${pw.map((n) => `opbs profile set-password ${n}`).join(" ; ")}`);
    return lines.join("\n");
  });
}
async function cmdStatus(a) {
  const p = resolveProfile(a);
  const s = await snapshot(a, p);
  const json = bool(a, "json");
  if (!s) return print(null, json, () => `${p.name}: no snapshot yet (the Orca plugin polls every few minutes; \`opbs status --refresh\` collects now)`);
  const jobs = bool(a, "all") ? s.jobs : [...s.jobs.filter((j) => !isFinished(j.state)), ...s.jobs.filter((j) => isFinished(j.state)).slice(0, 10)];
  print({ ...s, jobs }, json, () => {
    const head = `${p.name} (${p.host}) \u2014 snapshot ${ago(s.collectedAt)}${s.ok ? "" : `, with errors: ${s.errors.join("; ")}`}`;
    if (!jobs.length) return `${head}
No jobs in PBS (live or within its history window).`;
    return `${head}
${table([["JOB", "NAME", "S", "QUEUE", "RES", "WALL USED/REQ", "NOTE"], ...jobs.map(jobRow)])}`;
  });
}
async function cmdJob(a) {
  const id = a._[1];
  if (!id) throw new UsageError("opbs job <job-id>");
  const p = resolveProfile(a);
  let s = await snapshot(a, p);
  let j = s && findJob(s.jobs, id);
  if (!j && !bool(a, "refresh")) {
    await call("refresh", { profile: p.name, uid: p.uid ?? null });
    s = readLatest(p.name);
    j = s && findJob(s.jobs, id);
  }
  if (!j) die(`${id}: not in PBS on ${p.name} (live or history). PBS keeps finished jobs only for its history window.`, 4);
  print(j, bool(a, "json"), () => jobDetail(j, p));
}
async function cmdQueues(a) {
  const p = resolveProfile(a);
  if (bool(a, "refresh")) a.flags.cluster = true;
  const s = await snapshot(a, p);
  if (!s?.info.queues.length) die(`${p.name}: no queue data yet; try \`opbs queues --refresh\``, 4);
  const json = bool(a, "json");
  print(s.info, json, () => {
    const q = s.info.queues.filter((x) => x.enabled).map((x) => [
      x.name,
      x.pbsServer,
      x.type.slice(0, 5),
      x.routeDestinations.length ? `\u2192 ${x.routeDestinations.join(",")}` : `${x.minNgpus ?? 0}-${x.maxNgpus ?? "\u221E"} gpu, ${x.minNcpus ?? 1}-${x.maxNcpus ?? "\u221E"} cpu, \u2264${formatWalltime(x.maxWalltimeS)}`,
      x.maxRunPerUser === null || x.maxRunPerUser === void 0 ? "-" : String(x.maxRunPerUser),
      x.maxQueuedPerUser === null || x.maxQueuedPerUser === void 0 ? "-" : String(x.maxQueuedPerUser),
      `${x.counts.running}R ${x.counts.queued}Q`
    ]);
    const pools = s.info.pools.map((x) => [x.pool, x.pbsServer, `${x.nodesTotal} nodes`, `${x.ngpusFree}/${x.ngpusUsable} GPU free`, `${x.ncpusFree}/${x.ncpusUsable} CPU free`, `${x.down + x.offline} down`]);
    return `Queues on ${p.name} (snapshot ${ago(s.collectedAt)}):
${table([["QUEUE", "SERVER", "TYPE", "LIMITS / ROUTE", "RUN/USER", "QUEUED/USER", "NOW"], ...q])}

Node pools:
${table(pools)}`;
  });
}
async function cmdSubmit(a) {
  const target = a._[1];
  if (!target) throw new UsageError("opbs submit <script.pbs | --remote /path/on/cluster.pbs> [--cwd REMOTE_DIR] [--project CODE] [--no-tee] [--no-watch] [--no-push] [-- extra qsub args]");
  const p = resolveProfile(a);
  const remote = bool(a, "remote");
  const req = {
    profile: p.name,
    uid: p.uid ?? null,
    script: remote ? void 0 : readFileSync3(target, "utf8"),
    remotePath: remote ? target : void 0,
    name: basename2(target),
    workdir: str(a, "cwd"),
    in: str(a, "in"),
    qsubArgs: a.rest,
    project: str(a, "project"),
    tee: !bool(a, "no-tee"),
    watch: bool(a, "no-watch") ? false : { ...callerIdentity(), push: bool(a, "no-push") ? false : void 0 },
    caller: { workspaceId: process.env.OPENPBS_ORCA_WORKSPACE || void 0, terminalId: callerIdentity().terminalId, cwd: process.cwd() }
  };
  const r = await call("submit", req);
  print(r, bool(a, "json"), () => {
    if (!r.ok) return `qsub failed on ${p.name}:
$ ${r.command}
${(r.stderr || r.stdout).trim()}`;
    return [
      `submitted ${r.jobId} on ${p.name}${r.project ? ` (project ${r.project})` : ""}`,
      `runs in    ${r.workdir ?? "(home)"}${r.folder ? `   (folder ${r.folder})` : ""}`,
      `from       ${r.orca ? `Orca project ${r.orca.project}${r.orca.workspace !== r.orca.project ? ` (workspace ${r.orca.workspace})` : ""}` : r.orcaWarning ? `warning: ${r.orcaWarning}` : "no Orca project found for this directory"}`,
      `script     ${r.remoteScript}`,
      r.tee.injected ? `live log   ${r.liveLog}   \u2192 opbs log ${r.jobId} -f` : `live log   not added: ${r.tee.reason}`,
      r.watch ? `watching   yes \u2014 ${deliveryNote(r.watch)}` : r.profileRemoved ? `watching   no \u2014 profile ${p.name} was removed while qsub ran; the job runs, but nothing here follows it (qstat/qdel it on the cluster)` : "watching   no"
    ].join("\n");
  });
  if (!r.ok) process.exitCode = 1;
}
async function cmdLog(a) {
  const id = a._[1];
  if (!id) throw new UsageError("opbs log <job-id> [-n LINES] [-f] [--stderr]");
  const p = resolveProfile(a);
  const lines = Number(str(a, "n", "lines") ?? 200);
  const follow = bool(a, "f", "follow");
  const stream = bool(a, "stderr") ? "err" : "out";
  const first = await call("log.read", { profile: p.name, uid: p.uid ?? null, jobId: id, lines, stream });
  if (bool(a, "json") && !follow) return print(first, true, () => "");
  if (first.source === "none") {
    process.stderr.write(`no log yet for ${first.jobId} (${first.state ? `state ${first.state}` : "job not in snapshot"}). Live logs exist only for jobs submitted with \`opbs submit\` (or scripts that tee themselves); PBS's own .OU/.ER appear when the job ends.
`);
    if (!follow) return void (process.exitCode = 4);
  } else {
    process.stderr.write(`== ${first.source === "live" ? "live log" : `PBS ${stream === "err" ? "stderr" : "output"}`}: ${first.path}
`);
    process.stdout.write(first.text);
  }
  if (!follow) return;
  const decoder = new StringDecoder("utf8");
  let source = first.source;
  let path = first.path;
  let offset = first.size;
  const interval = parseDuration(str(a, "interval"), 5e3);
  let endedAt = 0;
  let quietSinceEnd = 0;
  for (; ; ) {
    const r = await call("log.read", { profile: p.name, uid: p.uid ?? null, jobId: id, offset, stream });
    if (r.source !== "none" && (r.source !== source || r.path !== path)) {
      if (source !== "none") process.stderr.write(`== now reading ${r.source === "live" ? "live log" : "PBS copy"}: ${r.path}
`);
      source = r.source;
      path = r.path;
      offset = 0;
      continue;
    }
    const n = r.bytes ?? 0;
    if (n) {
      process.stdout.write(decoder.write(Buffer.from(r.data ?? "", "base64")));
      offset += n;
    }
    if (n >= LOG_CHUNK) continue;
    const state = findJob(readLatest(p.name)?.jobs ?? [], id)?.state;
    const ended = state && isFinished(state) || readEvents(Date.now() - 7 * 864e5, p.name).some((e) => sameJob(e.jobId, id) && (e.kind === "finished" || e.kind === "vanished"));
    if (ended) {
      endedAt ||= Date.now();
      quietSinceEnd = n ? 0 : quietSinceEnd + 1;
      if (quietSinceEnd >= 2 && source !== "none" || Date.now() - endedAt > 9e4) {
        process.stdout.write(decoder.end());
        process.stderr.write(`== job ${id} ended${state ? ` (state ${state})` : ""}; stopped following
`);
        return;
      }
    }
    await new Promise((res) => setTimeout(res, ended ? 3e3 : interval));
  }
}
async function cmdCancel(a) {
  const ids = a._.slice(1);
  if (!ids.length) throw new UsageError("opbs cancel <job-id> [<job-id>...]");
  const p = resolveProfile(a);
  const out = [];
  for (const id of ids) {
    try {
      const r = await call("cancel", { profile: p.name, uid: p.uid ?? null, jobId: id });
      out.push(r);
      if (!bool(a, "json")) process.stdout.write(r.ok ? `cancelled ${r.jobId} on ${p.name}
` : `qdel failed for ${r.jobId}:
$ ${r.command}
${(r.stderr || r.stdout).trim()}
`);
      if (!r.ok) process.exitCode = 1;
    } catch (err) {
      if (!(err instanceof RpcError)) throw err;
      out.push({ ok: false, jobId: id, error: err.message });
      process.stderr.write(`opbs: ${err.message}
`);
      process.exitCode = 1;
    }
  }
  if (bool(a, "json")) process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}
async function cmdWatch(a) {
  const id = a._[1];
  if (!id) throw new UsageError("opbs watch <job-id> [--no-push] [--note TEXT]");
  const p = resolveProfile(a);
  const w = await call("watch", { profile: p.name, uid: p.uid ?? null, jobId: id, ...callerIdentity(), push: bool(a, "no-push") ? false : bool(a, "push") ? true : void 0, note: str(a, "note") });
  print(w, bool(a, "json"), () => `watching ${w.jobId} on ${p.name}: ${deliveryNote(w)}`);
}
async function cmdUnwatch(a) {
  const id = a._[1];
  if (!id) throw new UsageError("opbs unwatch <job-id>");
  const p = resolveProfile(a);
  const r = await call("unwatch", { profile: p.name, uid: p.uid ?? null, jobId: id });
  process.stdout.write(r.removed ? `stopped watching ${id}
` : `${id} was not watched
`);
}
async function cmdWatches(a) {
  const ws = await call("watches");
  print(ws, bool(a, "json"), () => ws.length ? table([["JOB", "PROFILE", "LAST", "AGENT", "SINCE"], ...ws.map((w) => [w.jobId, w.profile, w.done ? "done" : w.lastState ?? "?", w.route === "chat" ? `chat ${w.sessionId}` : w.terminalId ? `terminal ${w.terminalId}` : w.sessionId ?? "-", ago(w.createdAt)])]) : "No watches.");
}
async function cmdWait(a) {
  const id = a._[1];
  if (!id) throw new UsageError("opbs wait <job-id> [--timeout 4h]");
  const p = resolveProfile(a);
  const timeout = parseDuration(str(a, "timeout"), 4 * 36e5);
  const started = Date.now();
  const json = bool(a, "json");
  const watch = loadWatches().watches.filter((w) => w.profile === p.name && sameJob(w.jobId, id)).sort((x, y) => y.createdAt - x.createdAt)[0];
  let since = watch ? watch.createdAt - 6e4 : started - 7 * 864e5;
  const outcome = () => {
    const now = getProfile(p.name);
    if (!now || (now.uid ?? null) !== (p.uid ?? null)) die(`profile ${p.name} was removed while waiting for ${id}; its outcome is not known here`, 5);
    const s = readLatest(p.name);
    const j = s && findJob(s.jobs, id);
    if (j && isFinished(j.state)) {
      print(j, json, () => jobDetail(j, p));
      process.exitCode = j.exitStatus === 0 ? 0 : 1;
      return true;
    }
    if (j) return false;
    const ev = readEvents(since, p.name).filter((e) => sameJob(e.jobId, id) && (e.kind === "finished" || e.kind === "vanished")).at(-1);
    if (!ev) return false;
    print(ev, json, () => ev.text);
    if (ev.kind === "vanished") {
      process.stderr.write(`opbs: ${ev.text}
`);
      process.exitCode = 3;
    } else process.exitCode = ev.exitStatus === 0 ? 0 : 1;
    return true;
  };
  if (outcome()) return;
  let adopted;
  try {
    const w = await call("watch.ensure", { profile: p.name, uid: p.uid ?? null, jobId: id, note: "opbs wait" }, 3e4);
    adopted = w.created === false;
    since = w.createdAt - 6e4;
  } catch (err) {
    die(`cannot watch ${id}: ${err.message}`, 5);
  }
  let lastState = "";
  let lastCollected = 0;
  let missing = 0;
  let seen = false;
  let staleNoted = false;
  for (; ; ) {
    if (outcome()) return;
    const s = readLatest(p.name);
    const j = s && findJob(s.jobs, id);
    if (j) {
      missing = 0;
      seen = true;
      if (j.state !== lastState) {
        process.stderr.write(`[${(/* @__PURE__ */ new Date()).toLocaleTimeString()}] ${j.id}: ${j.state} (${j.queue})
`);
        lastState = j.state;
      }
    } else if (!adopted && !seen && s && s.collectedAt > started && s.collectedAt !== lastCollected && s.jobsComplete !== false) {
      lastCollected = s.collectedAt;
      if (++missing >= 3) die(`${id}: not in PBS on ${p.name} (live or history)`, 4);
    }
    const stale = !s || Date.now() - s.collectedAt > 9e4;
    if (Date.now() - started > timeout && stale && Date.now() - started < timeout + 18e4) {
      if (!staleNoted) process.stderr.write(`[${(/* @__PURE__ */ new Date()).toLocaleTimeString()}] timeout reached but the last snapshot is ${s ? Math.round((Date.now() - s.collectedAt) / 1e3) + " s" : "not"} old (asleep or offline?); waiting for a fresh poll
`);
      staleNoted = true;
    } else if (Date.now() - started > timeout) die(`timed out after ${formatWalltime(timeout / 1e3)} waiting for ${id} (last state ${lastState || "unknown"}); run opbs wait again to keep waiting`, 2);
    await new Promise((res) => setTimeout(res, Math.min(15e3, Math.max(1e3, timeout - (Date.now() - started)))));
  }
}
async function cmdEvents(a) {
  const since = Date.now() - parseDuration(str(a, "since"), 24 * 36e5);
  const profile = str(a, "profile", "p");
  const show = (es2) => es2.forEach((e) => process.stdout.write(bool(a, "json") ? JSON.stringify(e) + "\n" : `${new Date(e.at).toLocaleString()}  ${e.text}
`));
  let es = readEvents(since, profile);
  show(es);
  if (!bool(a, "f", "follow")) return;
  let last = es.at(-1)?.at ?? since;
  for (; ; ) {
    await new Promise((res) => setTimeout(res, 5e3));
    es = readEvents(last + 1, profile);
    show(es);
    last = es.at(-1)?.at ?? last;
  }
}
function parseFolders(spec) {
  if (spec === void 0) return void 0;
  if (spec.trim() === "none") return [];
  return spec.split(",").filter((x) => x.trim()).map((x) => {
    const i = x.indexOf("=");
    if (i <= 0) throw new UsageError(`--folders alias=path[,alias=path...], got "${x}"`);
    return { alias: x.slice(0, i).trim(), path: x.slice(i + 1).trim() };
  });
}
var size = (b) => {
  if (b === null || b === void 0) return "-";
  const u = ["B", "K", "M", "G", "T", "P"];
  let v = b;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) v /= 1024, i++;
  return `${v >= 10 || i === 0 ? Math.round(v) : Number(v.toFixed(1))}${u[i]}`;
};
async function cmdFacts(a) {
  const p = resolveProfile(a);
  const json = bool(a, "json");
  const files2 = factsFiles(p.name);
  if (bool(a, "path")) return print({ facts: files2.md, notes: files2.notes, dir: files2.dir }, json, () => files2.md);
  if (bool(a, "ack")) {
    await call("facts.ack", { profile: p.name, uid: p.uid ?? null });
    return print({ ok: true }, json, () => `${p.name}: rule changes acknowledged`);
  }
  let view = null;
  if (bool(a, "refresh") || !loadFacts(p.name)) view = await call("facts.get", { profile: p.name, uid: p.uid ?? null, refresh: bool(a, "refresh") }, 24e4);
  const zone = p.timezone ?? p.discovered?.timezone ?? "UTC";
  if (bool(a, "changes")) {
    const since = Date.now() - parseDuration(str(a, "since"), 30 * 864e5);
    const sets = readChanges(p.name, since);
    return print(
      sets,
      json,
      () => sets.length ? sets.flatMap((c) => c.changes.map((x) => `${fmtTime(c.at, zone)}  ${x.notify ? "!" : " "} ${x.text}`)).join("\n") : `${p.name}: no rule changes recorded since ${fmtTime(since, zone)}`
    );
  }
  if (json) {
    view ??= await call("facts.get", { profile: p.name, uid: p.uid ?? null });
    return print(view, true, () => "");
  }
  try {
    process.stdout.write(readFileSync3(files2.md, "utf8"));
  } catch {
    die(`${p.name}: no FACTS.md yet; try \`opbs facts --refresh\``, 4);
  }
}
async function cmdAdvise(a) {
  const p = resolveProfile(a);
  const file = a._[1];
  let script;
  if (file) {
    try {
      script = readFileSync3(file, "utf8");
    } catch (err) {
      throw new UsageError(`cannot read ${file}: ${err.message}`);
    }
  }
  const num = (k) => {
    const v = str(a, k);
    if (v === void 0) return void 0;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${k} needs a number`);
    return n;
  };
  const arr = str(a, "array", "J");
  const request2 = {
    select: str(a, "select"),
    ncpus: num("ncpus"),
    ngpus: num("ngpus"),
    mem: str(a, "mem"),
    walltime: str(a, "walltime"),
    queue: str(a, "queue", "q"),
    array: arr === void 0 ? void 0 : /^\d+$/.test(arr) ? Number(arr) : arraySize(arr) ?? void 0
  };
  if (!script && Object.values(request2).every((v) => v === void 0)) throw new UsageError("opbs advise [job.pbs] [--select 1:ncpus=16:ngpus=1] [--ncpus N] [--ngpus N] [--mem 64gb] [--walltime HH:MM:SS] [--queue Q] [--array N]");
  const r = await call("advise", { profile: p.name, uid: p.uid ?? null, request: JSON.parse(JSON.stringify(request2)), script, refresh: bool(a, "refresh") }, 24e4);
  print(r, bool(a, "json"), () => `${r.text}
Facts from ${fmtTime(r.factsAt, p.timezone ?? p.discovered?.timezone ?? "UTC")} (\`opbs facts\` for all queues and limits).`);
  if (!r.queue) process.exitCode = 1;
}
async function cmdSkill(a) {
  const sub = a._[1] ?? "status";
  const root = findPluginRoot(dirname3(fileURLToPath(import.meta.url)));
  if (!root) die("cannot find the plugin folder this opbs belongs to");
  const bundled = bundledSkillDir(root);
  const json = bool(a, "json");
  const line = (s) => {
    const what = {
      "not-installed": "not installed",
      current: `installed, current (${s.installed ?? "?"})`,
      outdated: `installed ${s.installed ?? "?"}; ${s.bundled ?? "?"} available (updates when the plugin starts, or opbs skill install)`,
      modified: `installed ${s.installed ?? "?"}, edited since: left alone`,
      foreign: "a skill of that name not installed by the toolkit: left alone"
    }[s.state];
    return `${s.label.padEnd(12)} ${what}${s.agentPresent ? "" : " (agent not found on this machine)"}
${" ".repeat(13)}${s.dir}`;
  };
  try {
    if (sub === "status") {
      const st = skillTargets().map((t) => skillStatus(bundled, t));
      return print(st, json, () => st.map(line).join("\n"));
    }
    if (sub === "install" || sub === "uninstall") {
      const targets = chooseTargets(str(a, "agent"));
      const st = targets.map((t) => sub === "install" ? installSkill(bundled, t, { force: bool(a, "force") }) : uninstallSkill(bundled, t, { force: bool(a, "force") }));
      return print(st, json, () => st.map(line).join("\n") + (sub === "install" ? "\nNew agent sessions pick it up; a running session may need a restart." : ""));
    }
  } catch (err) {
    if (err instanceof SkillError) die(err.message);
    throw err;
  }
  throw new UsageError("opbs skill [status | install | uninstall] [--agent claude|codex|all] [--force]");
}
async function cmdFolders(a) {
  const p = resolveProfile(a);
  if (bool(a, "refresh")) await call("refresh", { profile: p.name, uid: p.uid ?? null, account: true });
  const usage = readLatest(p.name)?.folders ?? [];
  const rows = (p.folders ?? []).map((f) => {
    const u = usage.find((x) => x.alias === f.alias);
    return { ...f, default: f.alias === (p.defaultFolder ?? p.folders?.[0]?.alias), resolved: f.path.replace(/\{user\}/g, p.user).replace(/^\$HOME/, p.discovered?.home ?? "$HOME"), usage: u ?? null };
  });
  print({ profile: p.name, uid: p.uid ?? null, restricted: p.restrictFolders !== false && rows.length > 0, folders: rows }, bool(a, "json"), () => {
    if (!rows.length) return `${p.name}: no work folders yet (they are filled in on first connect; add some in the OpenPBS panel or with opbs profile update ${p.name} --folders alias=path,...)`;
    const body = table([
      ["", "ALIAS", "PATH", "USED / QUOTA", "FREE ON DISK"],
      ...rows.map((r) => [
        r.default ? "*" : "",
        r.alias,
        r.resolved,
        r.usage && !r.usage.exists ? "MISSING" : r.usage?.quotaBytes ? `${size(r.usage.usedBytes)} / ${size(r.usage.quotaBytes)}` : r.usage?.usedBytes ? size(r.usage.usedBytes) : "-",
        size(r.usage?.fsFreeBytes)
      ])
    ]);
    const note = p.restrictFolders !== false ? "Jobs may only run inside these folders: opbs submit job.pbs --in <alias>[/subdir]." : "Jobs may run anywhere; --in <alias> picks a folder.";
    return `${p.name} work folders (* = default: qsub runs there and .opbs keeps job scripts and live logs)
${body}
${note}${usage.length ? "" : "\nNo space figures yet: opbs folders --refresh"}`;
  });
}
async function cmdExec(a) {
  const p = resolveProfile(a);
  const command = a.rest.length ? a.rest.join(" ") : a._.slice(1).join(" ");
  if (!command) throw new UsageError("opbs exec [--profile P] -- <remote command>");
  let stdinB64;
  if (bool(a, "stdin")) {
    const buf = readFileSync3(0);
    if (buf.length > MAX_STDIN) throw new UsageError(`--stdin takes at most ${MAX_STDIN / 1048576} MB; send bigger files with opbs push`);
    stdinB64 = buf.toString("base64");
  }
  const r = await call("exec", { profile: p.name, uid: p.uid ?? null, command, in: str(a, "in"), stdinB64, timeoutMs: parseDuration(str(a, "timeout"), 12e4) });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.code ?? 1;
}
async function cmdRefresh(a) {
  const p = resolveProfile(a);
  const r = await call("refresh", { profile: p.name, uid: p.uid ?? null, cluster: bool(a, "cluster"), account: bool(a, "account") });
  print(r, bool(a, "json"), () => `${p.name}: ${r.jobs} jobs${r.ok ? "" : `; errors: ${r.errors.join("; ")}`}`);
}
function eventDeliveryLine(id, h) {
  const wait = "run `opbs wait <id>` in the background to be told when a job ends";
  if (!id.terminalId && !id.sessionId) return `~ not inside an Orca agent: watches give desktop notifications; ${wait}`;
  if (!id.chat) return `~ this agent runs in a terminal: nothing is typed into terminals, so ${wait} (exit 2 = timed out: run it again)`;
  if (h.pushToAgents === false) return `~ sending job events to agents is off in the plugin settings (\`opbs watch --push\` overrides it); ${wait}`;
  if (h.chat === void 0) return `~ Orca chat session ${id.sessionId}: this plugin version cannot post to chats; ${wait}`;
  if (h.chat?.checking && !h.chat.verified) return `~ Orca chat session ${id.sessionId}: still checking Orca's CLI; run \`opbs doctor\` again in a few seconds`;
  if (h.chat?.ok && !h.chat.verified) return `\u2713 Orca chat session ${id.sessionId}: Orca's CLI can post chat messages, so job events should arrive after your turn (detected; confirmed by the first one delivered)`;
  return h.chat?.ok ? `\u2713 Orca chat session ${id.sessionId}: job events arrive as chat messages after your turn` : `\u2717 Orca chat session ${id.sessionId}: job events cannot reach this chat (${h.chat?.message ?? "unknown"}); ${wait}`;
}
async function cmdDoctor() {
  const out = [];
  let health = {};
  try {
    const h = await call("health", {}, 5e3);
    health = h;
    out.push(`\u2713 Orca plugin running (worker pid ${h.pid})`);
  } catch (err) {
    out.push(`\u2717 Orca plugin not reachable: ${err.message}`);
    process.stdout.write(out.join("\n") + "\n");
    return void (process.exitCode = 5);
  }
  const r = await call("profiles");
  if (!r.profiles.length) out.push("\u2717 no profiles: add one in the OpenPBS panel or with `opbs profile add`");
  for (const p of r.profiles) {
    if (p.passwordWarning) out.push(`! ${p.name}: ${p.passwordWarning}`);
    if (p.locked) {
      out.push(`\u2717 ${p.name}: password was rejected; set it again (opbs profile set-password ${p.name}) \u2014 nothing retries until then`);
      continue;
    }
    if (p.auth !== "key" && !p.hasPassword) {
      out.push(`\u2717 ${p.name}: no password stored`);
      continue;
    }
    const t = await call("profile.test", { name: p.name });
    out.push(`${t.ok ? "\u2713" : "\u2717"} ${p.name}: ${t.message}`);
    const s = readLatest(p.name);
    out.push(`  snapshot: ${s ? `${ago(s.collectedAt)}, ${s.jobs.length} jobs${s.ok ? "" : `, errors: ${s.errors.join("; ")}`}` : "none yet"}`);
  }
  const id = callerIdentity();
  out.push(eventDeliveryLine(id, health));
  process.stdout.write(out.join("\n") + "\n");
}
var PROFILE_ADD_USAGE = "opbs profile add --name <name> --host <login-host> --user <user> [--key [PATH] | --password] [--port N] [--project CODE[,CODE]] [--folders alias=path,...] [--default-folder ALIAS] [--no-restrict] [--jump user@host[:port][,next...]|none] [--jump-key PATH] [--no-ssh-config] [--pbs-servers a,b] [--timezone ZONE]";
var HELP = `opbs ${VERSION} \u2014 PBS Pro / OpenPBS clusters from Orca (needs the OpenPBS Toolkit plugin running in Orca)

  opbs doctor                          check plugin, profiles, connections
  opbs profile list|add|set-password|test|rename|default|remove|forget-host-key
  opbs profile export [NAME...] [-o FILE]   profiles as one JSON file (no passwords, key files or jump hosts)
  opbs profile import <FILE|->          add the profiles from an export (all or none: a name already used here is an error)
  opbs status [--refresh] [--all]      my jobs (live + PBS history)
  opbs job <id>                        one job: state, resources, outcome, next step
  opbs queues [--refresh]              queue limits, per-user caps, backlog, free GPUs
  opbs facts [--refresh] [--changes] [--ack] [--path]
                                         the cluster's rules for agents (FACTS.md): routing, limits, node shapes
  opbs advise [job.pbs] [--ngpus N] [--walltime T] [--select ...] [--queue Q] [--array N]
                                         which queue a request lands in, its limits, and what will slow it down
  opbs submit <script> [--in ALIAS[/SUBDIR] | --cwd DIR] [--project CODE] [--no-tee] [--no-watch] [-- qsub args]
  opbs submit --remote <path-on-cluster> ...
                                         upload, add live-log tee, qsub, watch for you
  opbs cancel <id> [<id>...]           qdel (on the server that holds the job); stops watching it
  opbs log <id> [-n N] [-f]            live output (tee'd log) or PBS .OU when ended
  opbs watch <id> [--no-push]          events on start/finish: a chat message in Orca's chat view, else a notification
  opbs wait <id> [--timeout 4h]        block until it ends (0 ok, 1 failed, 2 wait timed out, 5 setup)
  opbs events [--since 24h] [-f]       job events
  opbs folders [--refresh]               work folders (aliases), free space and quota
  opbs exec [--in ALIAS] [--stdin] -- <command>
                                         run a command on the login node over the shared connection
                                         (--stdin: pipe local text in, e.g. < notes.txt -- 'cat > notes.txt')
  opbs refresh [--cluster] [--account] collect now
  opbs skill [status|install|uninstall] [--agent claude|codex|all] [--force]
                                         the agent skill (how to use all this) for Claude Code / Codex

Global: --profile NAME (or OPBS_PROFILE), --json for machine-readable output.`;
async function main() {
  const a = parseArgs(process.argv.slice(2));
  const cmd = a._[0];
  if (!cmd || bool(a, "help", "h") || cmd === "help") return void process.stdout.write(HELP + "\n");
  const table2 = {
    profile: cmdProfile,
    profiles: async (x) => cmdProfile({ ...x, _: ["profile", "list"] }),
    status: cmdStatus,
    jobs: cmdStatus,
    job: cmdJob,
    queues: cmdQueues,
    facts: cmdFacts,
    advise: cmdAdvise,
    submit: cmdSubmit,
    cancel: cmdCancel,
    log: cmdLog,
    watch: cmdWatch,
    unwatch: cmdUnwatch,
    watches: cmdWatches,
    wait: cmdWait,
    events: cmdEvents,
    exec: cmdExec,
    refresh: cmdRefresh,
    folders: cmdFolders,
    skill: cmdSkill,
    doctor: cmdDoctor,
    version: async () => void process.stdout.write(VERSION + "\n")
  };
  const fn = table2[cmd];
  if (!fn) throw new UsageError(`unknown command "${cmd}" (opbs help)`);
  await fn(a);
}
main().catch((err) => {
  if (err instanceof UsageError) die(err.message, 64);
  if (err instanceof BrokerUnavailable) die(err.message, 5);
  if (err instanceof RpcError) {
    const code = err.code === "locked" || err.code === "no_password" || err.code === "no_profile" ? 5 : 1;
    die(`${err.message}${err.code !== "error" ? ` [${err.code}]` : ""}`, code);
  }
  die(err.stack ?? String(err));
});
export {
  eventDeliveryLine
};
