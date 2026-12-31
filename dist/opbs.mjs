#!/usr/bin/env node
import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __fu } from 'node:url'; import { dirname as __dn } from 'node:path'; const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);

// src/cli/opbs.ts
import { readFileSync as readFileSync4, writeFileSync as writeFileSync4 } from "node:fs";
import { basename as basename2, dirname as dirname4, resolve as resolve2 } from "node:path";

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
  submissions: () => join(toolkitHome(), "submissions.json"),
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
  return new Promise((resolve3, reject) => {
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
            if (doc.ok) resolve3(doc.result);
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
function expandFolder(p, path) {
  return path.replace(/\{user\}/g, p.user);
}
function defaultFolder(p) {
  return p.folders?.find((f) => f.alias === p.defaultFolder) ?? p.folders?.[0] ?? null;
}
function scratchFor(p) {
  const f = defaultFolder(p);
  const path = f?.path ?? p.scratch;
  return path ? expandFolder(p, path) : null;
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

// src/core/transfer.ts
import { createHash } from "node:crypto";
import { open, readFile, readdir, lstat, readlink } from "node:fs/promises";
import { join as join2, posix } from "node:path";

// src/core/ignore.ts
var ALWAYS = /* @__PURE__ */ new Set([".git", ".opbs"]);
var DEFAULT_IGNORE = [".DS_Store", ".venv/", "venv/", "env/", ".conda/", "__pycache__/", "*.pyc", "*.pyo", ".mypy_cache/", ".pytest_cache/", ".ruff_cache/", ".ipynb_checkpoints/", "*.egg-info/", "node_modules/", ".idea/", "logs/", "results/", "wandb/", ".apptainer-cache/", ".rsync-partial/"].join("\n");
function globRe(glob, anchored) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] !== "*") re += "[^/]*";
      else {
        while (glob[i + 1] === "*") i++;
        if (glob[i + 1] === "/" && (re === "" || re.endsWith("/"))) i++, re += "(?:[^/]+/)*";
        else re += ".*";
      }
    } else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i + (/[!^]/.test(glob[i + 1] ?? "") ? 3 : 2));
      if (end < 0) re += "\\[";
      else {
        const body = glob.slice(i + 1, end).replace(/^[!^]/, "^").replace(/\\(?!.)|\[/g, "\\$&");
        re += `(?!/)[${body}]`;
        i = end;
      }
    } else if (c === "\\" && i + 1 < glob.length) re += glob[++i].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${re}$`);
}
function parseLine(raw, rsync) {
  let s = raw.replace(/\r$/, "").replace(/(?<!\\)\s+$/, "");
  if (!s || s.startsWith("#") || rsync && s.startsWith(";")) return null;
  let keep = false;
  if (rsync) {
    const m = /^([+-]) (.*)$/.exec(s);
    if (m) keep = m[1] === "+", s = m[2];
  } else if (s.startsWith("!")) keep = true, s = s.slice(1);
  const dirOnly = s.endsWith("/");
  if (dirOnly) s = s.replace(/\/+$/, "");
  const lead = s.startsWith("/");
  if (lead) s = s.slice(1);
  if (!s) return null;
  try {
    return { re: globRe(s, lead || !rsync && s.includes("/")), keep, dirOnly };
  } catch {
    throw new Error(`cannot read the ignore pattern "${raw.trim()}"`);
  }
}
function parseIgnore(text, syntax = "gitignore") {
  const rsync = syntax === "rsync";
  const rules = text.split("\n").map((l) => parseLine(l, rsync)).filter((r) => r !== null);
  if (!rsync) rules.reverse();
  return {
    ignores(path, isDir) {
      if (ALWAYS.has(path.slice(path.lastIndexOf("/") + 1))) return true;
      const hit = rules.find((r) => (isDir || !r.dirOnly) && r.re.test(path));
      return !!hit && !hit.keep;
    }
  };
}

// src/core/transfer.ts
async function loadIgnore(root) {
  for (const [name, syntax] of [[".opbsignore", "gitignore"], [".aspireignore", "rsync"]]) {
    let text;
    try {
      text = await readFile(join2(root, name), "utf8");
    } catch (err) {
      if (err.code === "ENOENT") continue;
      throw err;
    }
    return { rules: parseIgnore(text, syntax), from: name };
  }
  return { rules: parseIgnore(DEFAULT_IGNORE), from: "built-in list" };
}
var SENSITIVE = /^(\.env(\..+)?|\.netrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|p12|pfx)|credentials\.json)$/i;
async function scanProject(root, now = Date.now()) {
  const { rules, from } = await loadIgnore(root);
  const entries = [];
  const warnings = [];
  const sensitive = [];
  let files2 = 0;
  let bytes = 0;
  const walk = async (rel) => {
    const names = (await readdir(join2(root, rel))).sort();
    for (const name of names) {
      const path = rel ? `${rel}/${name}` : name;
      const full = join2(root, path);
      let st = await lstat(full);
      if (rules.ignores(path, st.isDirectory())) continue;
      if (/[\u0000\ufffd]/.test(name)) throw new Error(`cannot send ${JSON.stringify(path)}: its name is not valid UTF-8; rename it or ignore it`);
      let recent = st.mtimeMs > now - 2e3 ? 1 : 0;
      if (recent && st.isFile() && st.size >= LARGE) {
        await new Promise((r) => setTimeout(r, Math.min(2100, Math.max(0, st.mtimeMs + 2100 - Date.now()))));
        st = await lstat(full);
        recent = st.mtimeMs > Date.now() - 2e3 ? 1 : 0;
      }
      const mode = process.platform === "win32" ? st.isDirectory() ? 493 : 420 : st.mode & 511;
      const base = { path, mtime: Math.max(0, Math.floor(st.mtimeMs / 1e3) - recent), mtimeMs: st.mtimeMs, mode, ...recent ? { recent: true } : {} };
      if (st.isDirectory()) {
        entries.push({ ...base, type: "dir", size: 0 });
        await walk(path);
      } else if (st.isSymbolicLink()) {
        const target = (await readlink(full)).replace(/\\/g, "/");
        const lands = posix.normalize(posix.join(posix.dirname(path), target));
        if (posix.isAbsolute(target) || /^[A-Za-z]:/.test(target) || lands === ".." || lands.startsWith("../")) warnings.push(`${path} links outside the project (${target}); only the link is sent, so it may point nowhere on the cluster`);
        entries.push({ ...base, type: "link", size: 0, target });
      } else if (st.isFile()) {
        entries.push({ ...base, type: "file", size: st.size });
        files2++;
        bytes += st.size;
        if (SENSITIVE.test(name)) sensitive.push(path);
      } else warnings.push(`${path} is not a regular file; not sent`);
    }
  };
  await walk("");
  if (sensitive.length) warnings.push(`may hold credentials and will be copied to the cluster: ${sensitive.slice(0, 5).join(", ")}${sensitive.length > 5 ? ` and ${sensitive.length - 5} more` : ""} (add to .opbsignore to keep them here)`);
  return { root, entries, files: files2, bytes, ignoreFrom: from, warnings };
}
function scanDigest(s) {
  const h = createHash("sha256");
  for (const e of s.entries) if (e.type !== "dir") h.update(`${e.type}\0${e.path}\0${e.size}\0${e.mtimeMs}\0${e.mode}\0${e.target ?? ""}\0`);
  return h.digest("hex");
}
var PERL_HELPER = String.raw`
use strict; my ($op,@a)=@ARGV; $/="\0"; $|=1; binmode STDIN; binmode STDOUT;
sub fail { print STDERR "opbs: $_[0]: $!\n"; exit 9 }
sub put { my ($f,$t)=@_; return if rename $f,$t; return if system("cp","-pP","--",$f,$t)==0 && unlink $f; fail("cannot write $t") }
if ($op eq "match") {
  my ($base,$new,$mode)=@a; my $to = $new ne "" ? $new : $base; my $i=-1;
  while (my $r=<STDIN>) { chomp $r; $i++;
    if ($r =~ /\AD (.*)\z/s) { my $d="$to/$1"; -d $d or mkdir $d,0755 or fail("cannot create $d"); next }
    $r =~ /\AF (\d+) (\d+) (\d+) (.*)\z/s or next; my ($s,$t,$m,$p)=($1,$2,$3,$4);
    next if $base eq ""; my @s=lstat "$base/$p"; next unless @s && -f _ && $s[7]==$s && $s[9]==$t;
    if ($new eq "") { chmod $m,"$base/$p" if ($s[2]&0777)!=$m }
    elsif ($mode eq "copy") { if (system("cp","-p","--","$base/$p","$new/$p")!=0) { unlink "$new/$p"; next } chmod $m,"$new/$p" }
    else { next if ($s[2]&0777)!=$m; link "$base/$p","$new/$p" or next }
    print "$i\n" }
} elsif ($op eq "commit") {
  my ($stage,$dest)=@a; while (my $p=<STDIN>) { chomp $p; put("$stage/$p","$dest/$p") }
} elsif ($op eq "place") {
  my ($part,$dest,$m,$t)=@a; chmod $m,$part; utime $t,$t,$part; put($part,$dest) }
`.trim();
var LARGE = 32 * 1024 * 1024;

// src/core/collect.ts
function shq(s) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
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

// src/core/lint.ts
var PLACEHOLDER = /^["']?(your|my|xxx|<|\$|changeme|example|placeholder)/i;
var SECRETS = [
  [/\bsk-(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{16,}/, "an API key"],
  [/\b(ghp_|gho_|ghs_|github_pat_)[A-Za-z0-9_]{20,}/, "a GitHub token"],
  [/\bhf_[A-Za-z0-9]{20,}/, "a Hugging Face token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS key"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/\b[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|SECRET_KEY|PASSWORD)\s*=\s*(["']?[A-Za-z0-9_\-+/.]{16,})/, "a credential"]
];
function secrets(lines, code, how) {
  const out = [];
  lines.forEach((l, i) => {
    for (const [re, what] of SECRETS) {
      const m = re.exec(l);
      if (!m || PLACEHOLDER.test(m[1] ?? "")) continue;
      if (what === "a credential" && /^["']?[~./]/.test(m[1])) continue;
      out.push({ line: i + 1, severity: "error", code, message: `looks like ${what} written in the file. ${how}` });
      break;
    }
  });
  return out;
}
function pbsOptions(line) {
  const m = /^\s*#PBS\s+(.*)$/.exec(line);
  if (!m) return [];
  const words = m[1].replace(/\s+#.*$/, "").split(/\s+/);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const f = /^(-[A-Za-z])(.*)$/.exec(words[i]);
    if (f) out.push({ flag: f[1], value: f[2] || (words[++i] ?? "") });
  }
  return out;
}
var SLURM = {
  SLURM_JOB_ID: "PBS_JOBID",
  SLURM_JOBID: "PBS_JOBID",
  SLURM_ARRAY_TASK_ID: "PBS_ARRAY_INDEX",
  SLURM_ARRAY_JOB_ID: "PBS_ARRAY_ID",
  SLURM_SUBMIT_DIR: "PBS_O_WORKDIR",
  SLURM_JOB_NODELIST: "PBS_NODEFILE (a file of names)",
  SLURM_NODELIST: "PBS_NODEFILE (a file of names)",
  SLURM_JOB_NAME: "PBS_JOBNAME"
};
function lintScript(text, o = {}) {
  const lines = text.split("\n");
  const out = secrets(lines, "secret", 'It is copied to the cluster, and often committed. Set it in your shell profile on the cluster and use "$NAME" here.');
  const add = (i, severity, code, message) => out.push({ line: i + 1, severity, code, message });
  const hasPbs = lines.some((l) => /^\s*#PBS\s/.test(l));
  const inHome = (p) => /^(~|\$HOME|\$\{HOME\})(\/|$)/.test(p) || !!o.home && (p === o.home || p.startsWith(`${o.home}/`));
  let sbatch = false;
  lines.forEach((l, i) => {
    for (const { flag, value } of pbsOptions(l)) {
      if (flag !== "-o" && flag !== "-e") continue;
      const path = value.replace(/^[^/:]+:(?=\/)/, "");
      if (/%[jJAaxNu]/.test(path)) add(i, "error", "slurm-filename", `PBS does not expand ${/%\w/.exec(path)[0]} (that is Slurm): every job would write one file of that literal name. Give a folder ending in / and PBS names the file after the job.`);
      if (o.scratch !== false && inHome(path)) add(i, "warning", "log-in-home", "job output goes to the home directory, which usually has a small quota; use a work folder (opbs folders)");
    }
    if (/^\s*#SBATCH\s/.test(l) && !sbatch) {
      sbatch = true;
      add(i, hasPbs ? "warning" : "error", "slurm-directive", `PBS ignores #SBATCH lines${hasPbs ? "" : ", so this script asks for no resources at all"}; write them as #PBS`);
    }
    if (/^\s*#/.test(l)) return;
    const v = /\$\{?(SLURM_[A-Z_]+)/.exec(l)?.[1];
    if (v) add(i, "warning", "slurm-variable", `${v} is not set under PBS${SLURM[v] ? `; use ${SLURM[v]}` : ""}`);
    const tool = /(?:^|[;&|(]|\$\()\s*(qstat|qsub|qdel)\b/.exec(l)?.[1];
    if (tool) add(i, "warning", "pbs-not-on-path", `${tool} may not be on PATH inside a job; use its full path (often /opt/pbs/bin/${tool})`);
  });
  const run = lines.findIndex((l) => !/^\s*#/.test(l) && /\b(apptainer|singularity)\s+(exec|run|pull|build|shell)\b/.test(l));
  if (run >= 0 && o.scratch !== false && !/(APPTAINER|SINGULARITY)_CACHEDIR/.test(text)) add(run, "warning", "container-cache", "containers cache in the home directory by default and can fill its quota; export APPTAINER_CACHEDIR and SINGULARITY_CACHEDIR to a work folder");
  return out.sort((a, b) => a.line - b.line);
}
var newer = (a, b) => {
  const [x, y] = [a, b].map((s) => s.split(".").map(Number));
  return x[0] !== y[0] ? x[0] > y[0] : (x[1] ?? 0) > (y[1] ?? 0);
};
function lintDef(text, o = {}) {
  const lines = text.split("\n");
  const out = secrets(lines, "secret", "It would stay in the image for anyone who has it. Pass it when the job runs.");
  const add = (i, severity, code2, message) => out.push({ line: Math.max(0, i) + 1, severity, code: code2, message });
  const from = lines.findIndex((l) => /^\s*From:/i.test(l));
  const image = from >= 0 ? lines[from].replace(/^\s*From:\s*/i, "").trim() : "";
  const cuda = /cuda[:_-]?(\d+\.\d+)/i.exec(image)?.[1];
  if (cuda && o.maxCuda && newer(cuda, o.maxCuda)) add(from, "error", "cuda-too-new", `CUDA ${cuda} is newer than the cluster's driver takes (${o.maxCuda})`);
  if (/-runtime\b/.test(image) && /pykeops|flash[-_]attn|mamba-ssm|causal-conv1d|\bnvcc\b/i.test(text)) add(from, "warning", "runtime-image", "this compiles CUDA code, and a -runtime image has no nvcc; use the -devel one");
  if (!lines.some((l) => /^%runscript\b/i.test(l.trim()))) add(0, "warning", "no-runscript", 'no %runscript; add `exec "$@"` so `run` works like `exec`');
  const code = lines.map((l) => /^\s*#/.test(l) ? "" : l);
  const uv = code.findIndex((l) => /UV_CACHE_DIR|\/root\/\.cache\/uv/.test(l));
  if (uv >= 0 && !/mkdir\s+-p\s+"?\$\{?(APPTAINER|SINGULARITY)_ROOTFS\}?\/root\/\.cache\/uv/.test(text)) add(uv, "warning", "cache-not-created", 'binding the uv cache at build time fails unless %setup first runs: mkdir -p "$APPTAINER_ROOTFS/root/.cache/uv"');
  const rm = code.findIndex((l) => /rm\s+-rf?\s+\S*\/root\/\.cache\/uv/.test(l));
  if (rm >= 0) add(rm, "warning", "deletes-cache", "with the uv cache bound at build time, this deletes the cache of the machine that builds");
  let section = "";
  code.forEach((l, i) => {
    const s = /^%(\w+)/.exec(l.trim());
    if (s) section = s[1].toLowerCase();
    else if (section === "files" && /(^|\/|\s)\.?venv\/?(\s|$)/.test(l)) add(i, "warning", "copies-venv", "a copied virtual environment keeps absolute paths and binaries of the machine it came from; install in %post");
  });
  return out.sort((a, b) => a.line - b.line);
}
function lintFile(name, text, o = {}) {
  return /\.def$/i.test(name) || /^\s*Bootstrap:/im.test(text) ? lintDef(text, o) : lintScript(text, o);
}
var renderFinding = (file, f) => `${file}:${f.line}: ${f.severity} ${f.code}: ${f.message}`;

// src/core/runner.ts
var RunError = class extends Error {
};
function parseCommands(text) {
  return text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
}
function commandFromWords(words) {
  return words.length === 1 ? words[0].trim() : words.map((w) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : shq(w)).join(" ");
}
function jobName(s) {
  return s.replace(/\s+/g, "-").replace(/[^A-Za-z0-9._-]/g, "").replace(/^[^A-Za-z0-9]+/, "").slice(0, 60) || "job";
}
function selectFor(o) {
  if (o.ngpus === void 0 && o.ncpus === void 0) throw new RunError("say what the job needs: --ngpus N and/or --ncpus N (or --select for anything else)");
  return ["1", o.ngpus ? `ngpus=${o.ngpus}` : null, o.ncpus !== void 0 ? `ncpus=${o.ncpus}` : o.ngpus ? null : "ncpus=1", o.mem ? `mem=${o.mem}` : null].filter(Boolean).join(":");
}
var q = (p) => p.startsWith("$HOME") ? `"$HOME"${shq(p.slice(5))}` : shq(p);
function renderRun(r) {
  if (!r.commands.length) throw new RunError("no command to run");
  for (const c of r.commands) {
    if (/[\0\n]/.test(c)) throw new RunError("a command must be one line");
    if (/^\S+\.py(\s|$)/.test(c)) throw new RunError(`"${c.slice(0, 80)}" starts with a .py file, which runs as a program of its own; write the interpreter first: python ${c.slice(0, 60)}`);
  }
  for (const [what, v] of [["name", r.name], ["select", r.select], ["walltime", r.walltime], ["queue", r.queue ?? ""]]) if (/[\s\0]/.test(v)) throw new RunError(`${what} must have no spaces: ${JSON.stringify(v)}`);
  const n = r.commands.length;
  const L = [
    "#!/bin/bash",
    `#PBS -N ${r.name}`,
    `#PBS -l select=${r.select}`,
    `#PBS -l walltime=${r.walltime}`,
    ...r.queue ? [`#PBS -q ${r.queue}`] : [],
    "#PBS -j oe",
    ...n > 1 ? [`#PBS -J 1-${n}`] : [],
    "# Written by opbs run.",
    "set -o pipefail",
    'cd "$PBS_O_WORKDIR" || exit 2'
  ];
  if (r.setup.some((s) => /\bmodule\b/.test(s))) L.push('type module >/dev/null 2>&1 || for f in /etc/profile.d/modules.sh /etc/profile.d/lmod.sh; do [ -r "$f" ] && . "$f"; done');
  for (const s of r.setup) L.push(`${s} || { echo ${shq(`[opbs] setup failed: ${s}`)} >&2; exit 2; }`);
  L.push("OPBS_CMDS=(", ...r.commands.map((c) => `  ${shq(c)}`), ")");
  L.push(n > 1 ? "OPBS_CMD=${OPBS_CMDS[PBS_ARRAY_INDEX - 1]}" : "OPBS_CMD=${OPBS_CMDS[0]}");
  L.push('[ -n "$OPBS_CMD" ] || { echo "[opbs] no command number ${PBS_ARRAY_INDEX:-1}" >&2; exit 2; }');
  L.push('echo "[opbs] in $PWD on $(hostname): $OPBS_CMD"');
  if (!r.image) {
    L.push('eval "$OPBS_CMD"');
    return L.join("\n") + "\n";
  }
  L.push(
    `OPBS_IMAGE=${shq(r.image)}`,
    '[ -r "$OPBS_IMAGE" ] || { echo "[opbs] no image $OPBS_IMAGE" >&2; exit 2; }',
    'OPBS_RUNTIME=$(command -v apptainer || command -v singularity) || { echo "[opbs] no apptainer or singularity here; add its module to the setup (module load ...)" >&2; exit 2; }',
    `export APPTAINER_CACHEDIR=${q(`${r.cacheDir}/cache`)} APPTAINER_TMPDIR=${q(`${r.cacheDir}/tmp`)}`,
    'export SINGULARITY_CACHEDIR="$APPTAINER_CACHEDIR" SINGULARITY_TMPDIR="$APPTAINER_TMPDIR"',
    'mkdir -p "$APPTAINER_CACHEDIR" "$APPTAINER_TMPDIR"'
  );
  for (const v of r.passEnv) L.push(`if [ -n "\${${v}:-}" ]; then export APPTAINERENV_${v}="$${v}" SINGULARITYENV_${v}="$${v}"; else echo "[opbs] ${v} is not set on the cluster; not passed on"; fi`);
  L.push(`"$OPBS_RUNTIME" exec ${r.gpu ? "--nv " : ""}--bind "$PWD":/workspace --pwd /workspace "$OPBS_IMAGE" /bin/sh -c "$OPBS_CMD"`);
  return L.join("\n") + "\n";
}

// src/core/targets.ts
import { existsSync as existsSync2, mkdirSync as mkdirSync2, readFileSync as readFileSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { dirname as dirname2, join as join3, resolve } from "node:path";
import { homedir as homedir2 } from "node:os";
var NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
var CHECKS = {
  profile: (v) => typeof v === "string" && NAME.test(v),
  project: (v) => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v),
  in: (v) => typeof v === "string" && v !== "",
  queue: (v) => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(v),
  ngpus: (v) => Number.isInteger(v) && v >= 0,
  ncpus: (v) => Number.isInteger(v) && v > 0,
  mem: (v) => typeof v === "string" && /^\d+[kmgt]?b$/i.test(v),
  walltime: (v) => typeof v === "string" && /^\d+:[0-5]\d:[0-5]\d$/.test(v),
  image: (v) => typeof v === "string" && v !== "" && !/[\0\n]/.test(v),
  setup: (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && !/[\0\n]/.test(x)),
  passEnv: (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(x)),
  maxCuda: (v) => typeof v === "string" && /^\d+\.\d+$/.test(v)
};
var TARGET_KEYS = Object.keys(CHECKS);
var TargetError = class extends Error {
};
function checkTarget(name, t) {
  if (!NAME.test(name)) throw new TargetError(`"${name}" is not a target name (letters, digits and ._-)`);
  if (!t || typeof t !== "object" || Array.isArray(t)) throw new TargetError(`target ${name} must be an object`);
  for (const [k, v] of Object.entries(t)) {
    const ok = CHECKS[k];
    if (!ok) throw new TargetError(`target ${name}: unknown field "${k}" (fields: ${TARGET_KEYS.join(", ")})`);
    if (!ok(v)) throw new TargetError(`target ${name}: ${k} has a value that does not fit: ${JSON.stringify(v)}`);
  }
  return t;
}
function findTargets(from) {
  const home = homedir2();
  for (let dir = resolve(from); ; dir = dirname2(dir)) {
    const file = join3(dir, ".openpbs", "targets.json");
    if (existsSync2(file)) return { root: dir, file, targets: read(file) };
    if (existsSync2(join3(dir, ".git")) || dir === home || dirname2(dir) === dir) return null;
  }
}
function read(file) {
  let doc;
  try {
    doc = JSON.parse(readFileSync2(file, "utf8"));
  } catch (err) {
    throw new TargetError(`cannot read ${file}: ${err.message}`);
  }
  if (!doc?.targets || typeof doc.targets !== "object" || Array.isArray(doc.targets)) throw new TargetError(`${file} has no "targets"`);
  return Object.fromEntries(Object.entries(doc.targets).map(([k, v]) => [k, checkTarget(k, v)]));
}
function getTarget(from, name) {
  const f = findTargets(from);
  if (!f) throw new TargetError(`no .openpbs/targets.json in this project; make one with opbs target init ${name} --profile <profile> --project <charge code>`);
  if (!Object.hasOwn(f.targets, name)) throw new TargetError(`no target "${name}" in ${f.file} (have: ${Object.keys(f.targets).join(", ") || "none"})`);
  return { target: f.targets[name], root: f.root, file: f.file };
}
function saveTarget(from, name, t, force = false) {
  checkTarget(name, t);
  const f = findTargets(from);
  const file = f?.file ?? join3(resolve(from), ".openpbs", "targets.json");
  if (f && Object.hasOwn(f.targets, name) && !force) throw new TargetError(`${file} already has a target "${name}"; --force replaces it`);
  mkdirSync2(dirname2(file), { recursive: true });
  writeFileSync2(file, JSON.stringify({ targets: { ...f?.targets, [name]: t } }, null, 2) + "\n");
  return file;
}

// src/cli/opbs.ts
import { StringDecoder } from "node:string_decoder";

// src/core/facts.ts
import { join as join4 } from "node:path";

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
    current: join4(dir, "current.json"),
    changes: join4(dir, "changes.jsonl"),
    md: join4(dir, "FACTS.md"),
    notes: join4(dir, "notes.md"),
    ack: join4(dir, "ack.json"),
    days: join4(dir, "days")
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
import { createHash as createHash2 } from "node:crypto";
import { cpSync, existsSync as existsSync3, mkdirSync as mkdirSync3, readdirSync, readFileSync as readFileSync3, renameSync as renameSync2, rmSync, writeFileSync as writeFileSync3 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { basename, dirname as dirname3, join as join5, relative, sep } from "node:path";
var SKILL_NAME = "openpbs";
var MANIFEST = ".opbs-skill.json";
function skillTargets(env = process.env, home = homedir3()) {
  const claude = env.CLAUDE_CONFIG_DIR || join5(home, ".claude");
  const codex = env.CODEX_HOME || join5(home, ".codex");
  return [
    { agent: "claude", label: "Claude Code", root: claude, dir: join5(claude, "skills", SKILL_NAME) },
    { agent: "codex", label: "Codex", root: codex, dir: join5(codex, "skills", SKILL_NAME) }
  ];
}
var bundledSkillDir = (pluginRoot) => join5(pluginRoot, "skills", SKILL_NAME);
function files(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === MANIFEST || e.name.startsWith(".")) continue;
      const p = join5(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(relative(dir, p).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.sort();
}
var sha = (file) => createHash2("sha256").update(readFileSync3(file)).digest("hex");
var hashes = (dir) => Object.fromEntries(files(dir).map((f) => [f, sha(join5(dir, f))]));
function skillVersion(dir) {
  try {
    return /^version:\s*(\S+)/m.exec(readFileSync3(join5(dir, "SKILL.md"), "utf8"))?.[1] ?? null;
  } catch {
    return null;
  }
}
function skillStatus(bundled, t) {
  const base = { agent: t.agent, label: t.label, dir: t.dir, agentPresent: existsSync3(t.root), bundled: skillVersion(bundled) };
  if (!existsSync3(t.dir)) return { ...base, state: "not-installed", installed: null };
  let m = null;
  try {
    m = JSON.parse(readFileSync3(join5(t.dir, MANIFEST), "utf8"));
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
  if (!existsSync3(join5(bundled, "SKILL.md"))) throw new SkillError(`the plugin's skill is missing (${bundled})`);
  const st = skillStatus(bundled, t);
  if (st.state === "current") return st;
  if ((st.state === "modified" || st.state === "foreign") && !o.force) {
    throw new SkillError(
      st.state === "modified" ? `${t.dir} was edited after it was installed; not replacing it (use --force to replace it; the edited copy is kept as a backup)` : `${t.dir} exists and was not installed by the OpenPBS Toolkit; not touching it (use --force to replace it; it is kept as a backup)`
    );
  }
  const now = o.now ?? Date.now();
  mkdirSync3(dirname3(t.dir), { recursive: true });
  const tmp = `${t.dir}.tmp-${process.pid}-${now}`;
  rmSync(tmp, { recursive: true, force: true });
  cpSync(bundled, tmp, { recursive: true, filter: (src) => src === bundled || !basename(src).startsWith(".") });
  const manifest = { version: skillVersion(tmp), files: hashes(tmp), installedAt: now };
  writeFileSync3(join5(tmp, MANIFEST), JSON.stringify(manifest, null, 2) + "\n");
  if (existsSync3(t.dir)) {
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
    if (existsSync3(join5(d, "orca-plugin.json"))) return d;
    const up = dirname3(d);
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
  const present = targets.filter((t) => existsSync3(t.root));
  if (!present.length) throw new SkillError(`neither ${targets.map((t) => t.root).join(" nor ")} exists; pass --agent claude|codex to install anyway`);
  return present;
}

// src/cli/opbs.ts
import { fileURLToPath } from "node:url";
var VERSION = "0.2.0";
var BOOL_FLAGS = /* @__PURE__ */ new Set(["force", "stdin", "ack", "changes", "path", "stderr", "enabled", "no-ssh-config", "json", "help", "h", "f", "follow", "refresh", "cluster", "account", "no-tee", "no-watch", "no-push", "push", "remote", "password", "password-stdin", "all", "disabled", "restrict", "no-restrict", "dry-run", "copy", "no-snapshot"]);
var OPTIONAL_VALUE = /* @__PURE__ */ new Set(["key"]);
var MANY = /* @__PURE__ */ new Set(["cmd", "setup", "pass-env"]);
function parseArgs(argv) {
  const out = { _: [], flags: {}, rest: [], many: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      out.rest = argv.slice(i + 1);
      break;
    }
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s, 2);
      if (MANY.has(k)) (out.many[k] ??= []).push(v ?? argv[++i] ?? "");
      else if (v !== void 0) out.flags[k] = v;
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
function usedTarget(a, from = process.cwd()) {
  const name = str(a, "target") ?? (process.env.OPBS_TARGET || void 0);
  if (name === void 0) return null;
  const t = getTarget(from, name);
  const other = str(a, "profile", "p") ?? (process.env.OPBS_PROFILE || void 0);
  if (other && t.target.profile && other !== t.target.profile) throw new UsageError(`target ${name} runs on profile ${t.target.profile}, but ${str(a, "profile", "p") ? "--profile" : "OPBS_PROFILE"} says ${other}; give one`);
  return { name, target: t.target, root: t.root };
}
function resolveProfile(a, t = null) {
  const name = str(a, "profile", "p") ?? t?.target.profile;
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
  if (bool(a, "password-stdin")) return readFileSync4(0, "utf8").replace(/\r?\n$/, "");
  if (!process.stdin.isTTY) throw new UsageError("no terminal to read the password from; use --password-stdin, or set it in the OpenPBS panel in Orca");
  process.stderr.write("Cluster password (not echoed): ");
  return new Promise((resolve3, reject) => {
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
          return resolve3(pw);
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
    writeFileSync4(file, text, { flag: bool(a, "force") ? "w" : "wx" });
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
    incoming = parseProfileExport(readFileSync4(file === "-" ? 0 : file, "utf8"));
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
    const q2 = s.info.queues.filter((x) => x.enabled).map((x) => [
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
${table([["QUEUE", "SERVER", "TYPE", "LIMITS / ROUTE", "RUN/USER", "QUEUED/USER", "NOW"], ...q2])}

Node pools:
${table(pools)}`;
  });
}
async function cmdSubmit(a) {
  const target = a._[1];
  if (!target) throw new UsageError("opbs submit <script.pbs | --remote /path/on/cluster.pbs> [--cwd REMOTE_DIR] [--project CODE] [--push[=DIR]] [--no-tee] [--no-watch] [--no-push] [--force] [-- extra qsub args]");
  const t = usedTarget(a);
  const p = resolveProfile(a, t);
  const remote = bool(a, "remote");
  const req = {
    profile: p.name,
    uid: p.uid ?? null,
    script: remote ? void 0 : readFileSync4(target, "utf8"),
    remotePath: remote ? target : void 0,
    name: basename2(target),
    workdir: str(a, "cwd"),
    in: str(a, "in") ?? (str(a, "cwd") ? void 0 : t?.target.in),
    qsubArgs: a.rest,
    // A charge code on qsub's own arguments is the caller's word for this one job.
    project: str(a, "project") ?? (a.rest.includes("-P") ? void 0 : t?.target.project),
    tee: !bool(a, "no-tee"),
    watch: bool(a, "no-watch") ? false : { ...callerIdentity(), push: bool(a, "no-push") ? false : void 0 },
    caller: { workspaceId: process.env.OPENPBS_ORCA_WORKSPACE || void 0, terminalId: callerIdentity().terminalId, cwd: process.cwd() }
  };
  if (!remote) warnFindings(target, lintFile(target, req.script, lintOptions(p, t)));
  await submitRequest(a, p, req, a.flags.push === void 0 ? null : resolve2(str(a, "push") ?? "."));
}
function lintOptions(p, t) {
  const d = p ? defaultFolder(p) : null;
  return { home: p?.discovered?.home, scratch: !!d && d.path !== "$HOME", maxCuda: t?.target.maxCuda };
}
function warnFindings(file, found) {
  for (const f of found) process.stderr.write(`${renderFinding(basename2(file), f)}
`);
}
async function submitRequest(a, p, base, dir) {
  let req = { ...base, force: bool(a, "force") };
  if (dir !== null) {
    if (str(a, "cwd")) throw new UsageError("--push makes the folder the job runs in: use --in, not --cwd");
    if (!base.in) throw new UsageError("--push needs --in ALIAS[/SUBDIR]: the project's folder on the cluster");
    await call("submit.check", { ...req, pushed: { of: base.in, digest: scanDigest(await scanProject(dir)) } });
    const sent = await pushProject(p, { dir, in: base.in, snapshot: true, copy: bool(a, "copy") });
    if (!bool(a, "json")) process.stdout.write(`snapshot   ${pushLine(sent)}
`);
    req = { ...req, in: void 0, workdir: sent.dir, pushed: { of: base.in, digest: sent.digest } };
  }
  const r = await call("submit", req, 42e4);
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
var fmtBytes = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
async function pushProject(p, o) {
  const who = { profile: p.name, uid: p.uid ?? null };
  let s = await call("push.start", { ...who, dir: o.dir, in: o.in, snapshot: !!o.snapshot, copy: !!o.copy });
  const stop = () => void call("push.cancel", { id: s.id }, 5e3).catch(() => {
  }).finally(() => process.exit(130));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const tty = process.stderr.isTTY;
  const t0 = Date.now();
  let said = 0;
  try {
    for (let i = 0; s.phase !== "done"; i++) {
      if (s.phase === "failed" || s.phase === "cancelled") throw new RpcError("push_failed", s.error ?? "the transfer failed");
      await new Promise((r) => setTimeout(r, i < 10 ? 100 : 1e3));
      s = await call("push.status", { id: s.id });
      const every = tty ? 1e3 : 15e3;
      if (s.phase === "sending" && s.total && Date.now() - Math.max(said, t0) >= every) {
        said = Date.now();
        const line = `sending ${fmtBytes(s.sent)} of ${fmtBytes(s.total)} (${Math.floor(100 * s.sent / s.total)}%)${s.current ? `  ${s.current}` : ""}`;
        process.stderr.write(tty ? `\r\x1B[K${line.slice(0, 110)}` : `${line}
`);
      }
    }
  } finally {
    if (tty && said) process.stderr.write("\r\x1B[K");
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  for (const w of s.result.warnings) process.stderr.write(`warning: ${w}
`);
  return s.result;
}
var pushLine = (r) => `${r.dir}   ${r.files} files, ${fmtBytes(r.bytes)}: sent ${r.sentFiles} (${fmtBytes(r.sentBytes)}), ${r.reused} already there   (skipping by ${r.ignoreFrom})`;
async function cmdRun(a) {
  const t = usedTarget(a);
  const p = resolveProfile(a, t);
  const file = str(a, "commands-file");
  const given = [a.rest.length > 0, !!a.many.cmd, file !== void 0].filter(Boolean).length;
  if (given !== 1 || a._.length > 1) throw new UsageError(`${RUN_USAGE}
${a._.length > 1 ? `not expected: ${a._.slice(1).join(" ")} (put the command after --)` : "give the command after --, or --cmd (once per command), or --commands-file"}`);
  const commands = a.rest.length ? [commandFromWords(a.rest)] : a.many.cmd?.map((c) => c.trim()) ?? parseCommands(readFileSync4(file, "utf8"));
  const flags = targetFromFlags(a);
  const v = checkTarget(t?.name ?? "run", { ...t?.target, ...flags });
  const walltime = v.walltime;
  if (!walltime) throw new UsageError("say how long it may take: --walltime HH:MM:SS (or a target that has one)");
  const dir = bool(a, "no-snapshot") ? null : resolve2(str(a, "push") ?? t?.root ?? ".");
  const to = v.in ?? (dir ? defaultFolder(p)?.alias : void 0);
  if (!to) throw new UsageError("say where on the cluster: --in ALIAS[/SUBDIR]");
  const name = jobName(str(a, "name") ?? t?.name ?? basename2(dir ?? to));
  const scan = dir ? await scanProject(dir) : null;
  if (v.image && !v.image.startsWith("/") && scan && !scan.entries.some((e) => e.type !== "dir" && e.path === v.image.replace(/^\.\//, ""))) throw new RunError(`no image ${v.image} in what would be sent from ${dir} (missing, or skipped by ${scan.ignoreFrom}). Build it first, or give an absolute path of one on the cluster.`);
  const select = str(a, "select") ?? selectFor(v);
  const script = renderRun({ name, commands, select, walltime, queue: v.queue, gpu: /ngpus=[1-9]/.test(select), image: v.image, setup: v.setup ?? [], passEnv: v.passEnv ?? [], cacheDir: `${scratchFor(p) ?? "$HOME"}/.opbs/container` });
  const found = lintFile("run.pbs", script, lintOptions(p, t));
  const project = v.project ?? p.defaultProject;
  if (bool(a, "dry-run")) {
    let advice;
    try {
      advice = (await call("advise", { profile: p.name, uid: p.uid ?? null, request: {}, script }, 24e4)).text;
    } catch (err) {
      if (err instanceof BrokerUnavailable) throw err;
      advice = `(no advice: ${err.message})`;
    }
    const plan = { profile: p.name, target: t?.name ?? null, project: project ?? null, in: to, name, commands, script, findings: found, advice, push: scan ? { dir, files: scan.files, bytes: scan.bytes, ignoreFrom: scan.ignoreFrom, warnings: scan.warnings } : null };
    print(
      plan,
      bool(a, "json"),
      () => [
        `profile    ${p.name} (${p.host})${t ? `, target ${t.name}` : ""}`,
        `charge     ${project ?? "NONE: give --project, or set one in the target or profile"}`,
        scan ? `project    ${dir} -> a snapshot in ${to}: ${scan.files} files, ${fmtBytes(scan.bytes)} (skipping by ${scan.ignoreFrom})` : `runs in    ${to}, as it is there now (--no-snapshot)`,
        `job        ${name}: ${commands.length === 1 ? "one command" : `an array of ${commands.length} commands`}`,
        ...scan?.warnings.map((w) => `warning: ${w}`) ?? [],
        ...found.map((f) => renderFinding("script", f)),
        "",
        advice,
        "",
        script.trimEnd(),
        "",
        "Dry run: nothing was sent or submitted."
      ].join("\n")
    );
    if (!project || found.some((f) => f.severity === "error")) process.exitCode = 1;
    return;
  }
  warnFindings("script", found);
  if (found.some((f) => f.severity === "error")) throw new RunError("not submitted: fix the errors above");
  await submitRequest(a, p, { profile: p.name, uid: p.uid ?? null, script, name: `${name}.pbs`, in: to, qsubArgs: [], project: v.project, noRepeat: true, watch: bool(a, "no-watch") ? false : { ...callerIdentity(), push: bool(a, "no-push") ? false : void 0 }, caller: { workspaceId: process.env.OPENPBS_ORCA_WORKSPACE || void 0, terminalId: callerIdentity().terminalId, cwd: process.cwd() } }, dir);
}
var RUN_USAGE = "opbs run [--target T] [--in ALIAS[/SUBDIR]] [--ngpus N] [--ncpus N] [--mem 64gb] [--walltime HH:MM:SS] [--queue Q] [--project CODE] [--image FILE.sif] [--setup LINE]... [--pass-env VAR]... [--dry-run] (-- COMMAND | --cmd COMMAND... | --commands-file FILE)";
function targetFromFlags(a) {
  const n = (k) => str(a, k) === void 0 ? void 0 : /^\d+$/.test(str(a, k)) ? Number(str(a, k)) : NaN;
  const t = { profile: str(a, "profile", "p"), project: str(a, "project"), in: str(a, "in"), queue: str(a, "queue", "q"), ngpus: n("ngpus"), ncpus: n("ncpus"), mem: str(a, "mem"), walltime: str(a, "walltime"), image: str(a, "image"), setup: a.many.setup, passEnv: a.many["pass-env"], maxCuda: str(a, "max-cuda") };
  return Object.fromEntries(Object.entries(t).filter(([, v]) => v !== void 0));
}
async function cmdTarget(a) {
  const [, sub = "list", name] = a._;
  const json = bool(a, "json");
  if (sub === "list") {
    const f = findTargets(process.cwd());
    return print(f ?? { targets: {} }, json, () => f ? `${f.file}
${table([["TARGET", "PROFILE", "CHARGE", "FOLDER", "SIZE"], ...Object.entries(f.targets).map(([k, t]) => [k, t.profile ?? "-", t.project ?? "-", t.in ?? "-", `${t.ngpus ?? 0}g ${t.ncpus ?? "?"}c ${t.walltime ?? "no walltime"}`])])}` : "no targets in this project (opbs target init <name> --profile P --project CODE)");
  }
  if (sub === "show" && name) {
    const t = getTarget(process.cwd(), name);
    return print(t.target, json, () => `${name} (${t.file})
${Object.entries(t.target).map(([k, v]) => `  ${k.padEnd(9)} ${Array.isArray(v) ? v.join(" ; ") : v}`).join("\n")}`);
  }
  if (sub === "init" && name) {
    const t = targetFromFlags(a);
    if (!t.profile || !t.project) throw new UsageError(`opbs target init ${name} needs --profile (which cluster and account) and --project (the charge code): ask the user, there is no default`);
    if (!getProfile(t.profile)) throw new UsageError(`no profile "${t.profile}" (have: ${loadProfiles().profiles.map((p) => p.name).join(", ") || "none"})`);
    const file = saveTarget(process.cwd(), name, t, bool(a, "force"));
    return print({ file, target: t }, json, () => `wrote target ${name} to ${file}`);
  }
  throw new UsageError("opbs target [list | show NAME | init NAME --profile P --project CODE [--in ALIAS/DIR] [--ngpus N] [--ncpus N] [--mem M] [--walltime T] [--queue Q] [--image F] [--setup LINE]... [--pass-env VAR]... [--max-cuda X.Y] [--force]]");
}
async function cmdLint(a) {
  const files2 = a._.slice(1);
  if (!files2.length) throw new UsageError("opbs lint <job.pbs | image.def>... [--target T] [--max-cuda X.Y]");
  const t = usedTarget(a);
  const name = str(a, "profile", "p") ?? t?.target.profile;
  const o = { ...lintOptions(name || t ? resolveProfile(a, t) : getProfile(), t), ...str(a, "max-cuda") ? { maxCuda: checkTarget("lint", { maxCuda: str(a, "max-cuda") }).maxCuda } : {} };
  const all = files2.map((file) => ({ file, findings: lintFile(file, readFileSync4(file, "utf8"), o) }));
  print(all, bool(a, "json"), () => all.map((x) => x.findings.length ? x.findings.map((f) => renderFinding(x.file, f)).join("\n") : `${x.file}: nothing found`).join("\n") + "\n(opbs advise checks queue and size)");
  if (all.some((x) => x.findings.some((f) => f.severity === "error"))) process.exitCode = 1;
}
async function cmdPush(a) {
  const t = usedTarget(a, a._[1]);
  const dir = resolve2(a._[1] ?? t?.root ?? ".");
  if (bool(a, "dry-run")) {
    const s = await scanProject(dir);
    const list = s.entries.filter((e) => e.type !== "dir");
    return print(
      { dir, files: s.files, bytes: s.bytes, ignoreFrom: s.ignoreFrom, warnings: s.warnings, entries: list.map((e) => ({ path: e.path, size: e.size, type: e.type })) },
      bool(a, "json"),
      () => [...list.map((e) => `${fmtBytes(e.size).padStart(10)}  ${e.path}${e.target !== void 0 ? ` -> ${e.target}` : ""}`), ...s.warnings.map((w) => `warning: ${w}`), `${s.files} files, ${fmtBytes(s.bytes)} (skipping by ${s.ignoreFrom}). Nothing was sent; files the cluster already has are skipped in a real push.`].join("\n")
    );
  }
  const p = resolveProfile(a, t);
  const to = str(a, "in") ?? t?.target.in;
  if (!to) throw new UsageError("opbs push [DIR] --in ALIAS[/SUBDIR] [--dry-run]   (see opbs folders)");
  const r = await pushProject(p, { dir, in: to });
  print(r, bool(a, "json"), () => `pushed to ${pushLine(r)}`);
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
    process.stdout.write(readFileSync4(files2.md, "utf8"));
  } catch {
    die(`${p.name}: no FACTS.md yet; try \`opbs facts --refresh\``, 4);
  }
}
async function cmdAdvise(a) {
  const t = usedTarget(a);
  const p = resolveProfile(a, t);
  const file = a._[1];
  let script;
  if (file) {
    try {
      script = readFileSync4(file, "utf8");
    } catch (err) {
      throw new UsageError(`cannot read ${file}: ${err.message}`);
    }
  }
  const d = file ? {} : t?.target ?? {};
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
    ncpus: num("ncpus") ?? d.ncpus,
    ngpus: num("ngpus") ?? d.ngpus,
    mem: str(a, "mem") ?? d.mem,
    walltime: str(a, "walltime") ?? d.walltime,
    queue: str(a, "queue", "q") ?? d.queue,
    array: arr === void 0 ? void 0 : /^\d+$/.test(arr) ? Number(arr) : arraySize(arr) ?? void 0
  };
  if (!script && Object.values(request2).every((v) => v === void 0)) throw new UsageError("opbs advise [job.pbs] [--select 1:ncpus=16:ngpus=1] [--ncpus N] [--ngpus N] [--mem 64gb] [--walltime HH:MM:SS] [--queue Q] [--array N]");
  const r = await call("advise", { profile: p.name, uid: p.uid ?? null, request: JSON.parse(JSON.stringify(request2)), script, refresh: bool(a, "refresh") }, 24e4);
  if (file) warnFindings(file, lintFile(file, script, lintOptions(p, t)));
  print(r, bool(a, "json"), () => `${r.text}
Facts from ${fmtTime(r.factsAt, p.timezone ?? p.discovered?.timezone ?? "UTC")} (\`opbs facts\` for all queues and limits).`);
  if (!r.queue) process.exitCode = 1;
}
async function cmdSkill(a) {
  const sub = a._[1] ?? "status";
  const root = findPluginRoot(dirname4(fileURLToPath(import.meta.url)));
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
    const buf = readFileSync4(0);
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
  opbs submit <script> [--in ALIAS[/SUBDIR] | --cwd DIR] [--project CODE] [--push[=DIR]] [--no-tee] [--no-watch] [--force] [-- qsub args]
                                         --push: run in a snapshot of this project, so later edits cannot reach a queued job
  opbs submit --remote <path-on-cluster> ...
                                         upload, add live-log tee, qsub, watch for you
  opbs run [--target T] [--ngpus N] [--walltime T] [--image F.sif] [--dry-run] -- <command>
                                         run a command as a job, in a snapshot of this project (several --cmd: an array)
  opbs target [list|show NAME|init NAME ...]
                                         this project's workflows: cluster, charge code, size (.openpbs/targets.json)
  opbs lint <job.pbs|image.def>...     mistakes in a job script or container definition
  opbs push [DIR] --in ALIAS[/SUBDIR] [--dry-run]
                                         send a project folder (only what changed; .opbsignore says what to skip)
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
    push: cmdPush,
    run: cmdRun,
    target: cmdTarget,
    lint: cmdLint,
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
  if (err instanceof RunError || err instanceof TargetError) die(err.message);
  if (err instanceof BrokerUnavailable) die(err.message, 5);
  if (err instanceof RpcError) {
    const code = err.code === "duplicate" || err.code === "outcome_unknown" ? 3 : err.code === "locked" || err.code === "no_password" || err.code === "no_profile" ? 5 : 1;
    die(`${err.message}${err.code !== "error" ? ` [${err.code}]` : ""}`, code);
  }
  die(err.stack ?? String(err));
});
export {
  eventDeliveryLine
};
