// =============================================================================
// The single-server production setup keeps its promises
// =============================================================================
// docs/RUNBOOK-SINGLE-SERVER.md runs the platform on one server from the same
// compose file as local development, with docker-compose.prod.yml on top. Each
// property below is one the runbook RELIES on, and each was either a defect
// found while building it or one that would be silent if it regressed:
//
//  - BACKUPS KEEP THEIR GRANTS. `backup.sh` dumped with --no-privileges: a real
//    restore came back with every table and policy and NONE of the 686 grants
//    the app role runs on ("permission denied for table invoice"), and the
//    drill passed it because it granted SELECT on everything itself.
//  - NOTHING IS PUBLISHED. Docker writes published ports into iptables ahead of
//    ufw, so "allow 443 from Cloudflare only" on the host allows it from all.
//    The public reaches nginx only through the Cloudflare Tunnel.
//  - NO SECRET HAS A DEFAULT IN PRODUCTION. The base file falls back to a
//    PUBLISHED demo encryption key so the local stack starts with no setup.
//  - THE `sms` TOOL is the one way to run compose there; it must always pass
//    BOTH files, and must refuse a published key.
//
// The scripts are DRIVEN (env-check, DRY_RUN) rather than parsed where that is
// possible — parsing a script tests the parser.
// =============================================================================
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(__dirname, "../../../..");
const infra = join(repo, "infrastructure");
const read = (p: string) => readFileSync(join(repo, p), "utf8");
/** Shell and YAML comments removed, so a comment explaining a fix cannot satisfy an assertion about it. */
const code = (text: string) =>
  text
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");

/** One service's block in a compose file: from `  name:` to the next top-level service. */
function service(compose: string, name: string): string {
  const lines = compose.split("\n");
  const start = lines.findIndex((l) => l === `  ${name}:`);
  if (start < 0) return "";
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^ {2}\S/.test(l) || /^\S/.test(l)) break;
    out.push(l);
  }
  return out.join("\n");
}

describe("backups keep the database grants", () => {
  it("backup.sh never dumps with --no-privileges", () => {
    const sh = code(read("infrastructure/scripts/backup.sh"));
    expect(sh).toMatch(/pg_dump/);
    expect(sh).not.toMatch(/--no-privileges/);
  });

  it("the drill never grants the access it then tests", () => {
    const sh = code(read("infrastructure/scripts/restore-drill.sh"));
    expect(sh).not.toMatch(/GRANT\s+SELECT\s+ON\s+ALL\s+TABLES/i);
    // …and it checks that the dump's own grants came back.
    expect(sh).toMatch(/role_table_grants/);
  });
});

describe("docker-compose.prod.yml", () => {
  const prod = read("infrastructure/docker-compose.prod.yml");
  const prodCode = code(prod);

  it("publishes no port on any service", () => {
    const services = [...prodCode.matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)].map((m) => m[1]);
    expect(services).toEqual(expect.arrayContaining(["postgres", "redis", "backend", "worker", "frontend", "nginx", "cloudflared"]));
    for (const s of services) {
      const block = service(prodCode, s);
      const ports = block.match(/^\s+ports:.*$/m)?.[0] ?? null;
      // nginx inherits 80/443 from the base file, so it must RESET them.
      if (s === "nginx") expect(ports?.trim()).toBe("ports: !reset []");
      else expect(ports).toBeNull();
    }
    // The base file must not publish the database or Redis either.
    const base = code(read("infrastructure/docker-compose.yml"));
    expect(service(base, "postgres")).not.toMatch(/^\s+ports:/m);
    expect(service(base, "redis")).not.toMatch(/^\s+ports:/m);
  });

  it("requires every secret rather than defaulting it", () => {
    for (const v of ["DATA_ENCRYPTION_KEY", "AUTH_SECRET", "PUBLIC_WEB_URL", "REDIS_PASSWORD", "POSTGRES_PASSWORD", "APP_DB_PASSWORD", "METRICS_TOKEN", "CLOUDFLARE_TUNNEL_TOKEN"]) {
      expect(prodCode).toMatch(new RegExp(`\\$\\{${v}:\\?`));
      // And nowhere falls back to a value for it.
      expect(prodCode).not.toMatch(new RegExp(`\\$\\{${v}:-`));
    }
  });

  it("pins demo data off, real object storage on, and runs CI images rather than building", () => {
    expect(prodCode).toMatch(/^\s+SEED_DEMO_DATA: "false"$/m);
    expect(prodCode).toMatch(/^\s+STORAGE_PROVIDER: s3$/m);
    for (const s of ["backend", "frontend"]) {
      expect(service(prodCode, s)).toMatch(/^\s+build: !reset null$/m);
    }
    expect(service(prodCode, "backend")).toMatch(/image: \$\{API_IMAGE:\?/);
    expect(service(prodCode, "worker")).toMatch(/image: \$\{API_IMAGE:\?/);
    expect(service(prodCode, "frontend")).toMatch(/image: \$\{WEB_IMAGE:\?/);
    // The API and the worker get the SAME production environment.
    expect(service(prodCode, "backend")).toMatch(/environment: \*prod-backend-env/);
    expect(service(prodCode, "worker")).toMatch(/environment: \*prod-backend-env/);
  });

  it("mounts the production nginx config", () => {
    expect(service(prodCode, "nginx")).toMatch(/nginx\.prod\.conf:\/etc\/nginx\/nginx\.conf:ro/);
  });
});

describe("nginx.prod.conf", () => {
  const conf = code(read("infrastructure/nginx/nginx.prod.conf"));

  it("restores the real client IP, trusting the header only from private addresses", () => {
    expect(conf).toMatch(/real_ip_header CF-Connecting-IP;/);
    const trusted = [...conf.matchAll(/set_real_ip_from\s+([^;]+);/g)].map((m) => m[1]);
    expect(trusted.length).toBeGreaterThan(0);
    for (const range of trusted) expect(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]).toContain(range);
  });

  it("has no local-storage route and a maintenance switch on every proxied path", () => {
    expect(conf).not.toMatch(/local-storage/);
    // Each location's text runs to the next `location` — a body holds its own
    // `{ return 503; }`, so brace-matching by regex would stop inside it.
    const proxied = conf
      .split(/\n\s*location\s+/)
      .slice(1)
      .map((chunk) => [chunk.split(/\s/)[0], chunk] as const)
      .filter(([, body]) => /proxy_pass/.test(body));
    expect(proxied.length).toBeGreaterThanOrEqual(2);
    for (const [path, body] of proxied) {
      expect({ path, guarded: /maintenance\/on/.test(body) }).toEqual({ path, guarded: true });
    }
  });
});

describe("the sms tool", () => {
  const sms = join(infra, "server", "sms");
  let dir: string;
  const goodKey = Buffer.alloc(32, 7).toString("base64");

  function envFile(over: Record<string, string> = {}): string {
    const values: Record<string, string> = {
      PUBLIC_WEB_URL: "https://app.school-platform.test",
      POSTGRES_PASSWORD: "p",
      APP_DB_PASSWORD: "a",
      DATABASE_RETENTION_URL: "postgresql://postgres:p@postgres:5432/sms",
      AUTH_SECRET: "x".repeat(48),
      DATA_ENCRYPTION_KEY: goodKey,
      REDIS_PASSWORD: "r",
      METRICS_TOKEN: "m",
      DOCUMENTS_BUCKET: "docs",
      S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
      STORAGE_ACCESS_KEY_ID: "k",
      STORAGE_SECRET_ACCESS_KEY: "s",
      CLOUDFLARE_TUNNEL_TOKEN: "t",
      // A value the shell would read as a redirection, if the tool sourced the file.
      EMAIL_FROM: "MAESTRO-SMS <no-reply@school-platform.test>",
      ...over,
    };
    const file = join(dir, ".env");
    writeFileSync(file, Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
    chmodSync(file, 0o600);
    return file;
  }

  function run(args: string[], env: Record<string, string> = {}) {
    const r = spawnSync("bash", [sms, ...args], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        MAESTRO_ROOT: repo,
        MAESTRO_ENV_FILE: join(dir, ".env"),
        MAESTRO_STATE_DIR: join(dir, "state"),
        MAESTRO_BACKUP_DIR: join(dir, "backups"),
        MAESTRO_PROJECT: "sms-test-never-running",
        ...env,
      },
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sms-tool-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("accepts a complete settings file", () => {
    envFile();
    const r = run(["env-check"]);
    expect(r.out).toMatch(/Settings look right/);
    expect(r.status).toBe(0);
  });

  it("refuses an encryption key published in this repository", () => {
    const published = readFileSync(join(repo, "apps/api/src/auth/published-secrets.ts"), "utf8").match(
      /"([A-Za-z0-9+/]{43}=)"/,
    )?.[1];
    expect(published).toBeTruthy(); // the list must still hold one, or this proves nothing
    envFile({ DATA_ENCRYPTION_KEY: published! });
    const r = run(["env-check"]);
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/DATA_ENCRYPTION_KEY is a key PUBLISHED/);
  });

  it("refuses a key that is not 32 bytes, a missing tunnel token, http, demo data and a world-readable file", () => {
    envFile({ DATA_ENCRYPTION_KEY: Buffer.alloc(16, 1).toString("base64") });
    expect(run(["env-check"]).out).toMatch(/must be 32 random bytes/);
    envFile({ CLOUDFLARE_TUNNEL_TOKEN: "" });
    expect(run(["env-check"]).out).toMatch(/CLOUDFLARE_TUNNEL_TOKEN is empty/);
    envFile({ PUBLIC_WEB_URL: "http://app.school-platform.test" });
    expect(run(["env-check"]).out).toMatch(/must start with https/);
    envFile({ SEED_DEMO_DATA: "true" });
    expect(run(["env-check"]).out).toMatch(/SEED_DEMO_DATA=true/);
    chmodSync(envFile(), 0o644);
    expect(run(["env-check"]).out).toMatch(/file mode is 644/);
  });

  it("warns when there is no second backup copy, and refuses a half-configured one", () => {
    envFile();
    const none = run(["env-check"]);
    expect(none.out).toMatch(/BACKUP2_\* is empty — no second off-site copy/);
    expect(none.status).toBe(0); // a warning, not a refusal: the site can run before §6.5 is done
    envFile({ BACKUP2_BUCKET: "b", BACKUP2_ENDPOINT: "https://s3.eu-central-003.backblazeb2.com", BACKUP2_ACCESS_KEY_ID: "k" });
    const half = run(["env-check"]);
    expect(half.out).toMatch(/second backup copy is half-configured/);
    expect(half.status).not.toBe(0);
    envFile({ BACKUP2_BUCKET: "b", BACKUP2_ENDPOINT: "https://s3.eu-central-003.backblazeb2.com", BACKUP2_ACCESS_KEY_ID: "k", BACKUP2_SECRET_ACCESS_KEY: "s", DOCUMENTS_COPY_PASSPHRASE: "q".repeat(64) });
    const full = run(["env-check"]);
    expect(full.out).not.toMatch(/BACKUP2/);
    expect(full.out).toMatch(/copy of uploaded files is encrypted/);
    expect(full.status).toBe(0);
    // A second company with no passphrase would receive the files in the clear.
    envFile({ BACKUP2_BUCKET: "b", BACKUP2_ENDPOINT: "https://s3.eu-central-003.backblazeb2.com", BACKUP2_ACCESS_KEY_ID: "k", BACKUP2_SECRET_ACCESS_KEY: "s" });
    const noPass = run(["env-check"]);
    expect(noPass.out).toMatch(/DOCUMENTS_COPY_PASSPHRASE is empty/);
    expect(noPass.status).not.toBe(0);
  });

  it("refuses a second-copy endpoint the backup cannot use (the first real backup failed on one this check passed)", () => {
    const b2 = { BACKUP2_BUCKET: "b", BACKUP2_ACCESS_KEY_ID: "k", BACKUP2_SECRET_ACCESS_KEY: "s", DOCUMENTS_COPY_PASSPHRASE: "q".repeat(64) };
    // Exactly what went into the first production settings file: no scheme.
    envFile({ ...b2, BACKUP2_ENDPOINT: "s3.us-east-005.backblazeb2.com" });
    const noScheme = run(["env-check"]);
    expect(noScheme.status).not.toBe(0);
    expect(noScheme.out).toMatch(/BACKUP2_ENDPOINT must start with https:\/\/ \(got 's3\.us-east-005\.backblazeb2\.com'\)/);
    // An endpoint that names no region, with none stated.
    envFile({ ...b2, BACKUP2_ENDPOINT: "https://storage.example-backups.test" });
    const noRegion = run(["env-check"]);
    expect(noRegion.status).not.toBe(0);
    expect(noRegion.out).toMatch(/BACKUP2_ENDPOINT names no region/);
    // …which BACKUP2_REGION answers.
    envFile({ ...b2, BACKUP2_ENDPOINT: "https://storage.example-backups.test", BACKUP2_REGION: "eu-1" });
    expect(run(["env-check"]).status).toBe(0);
    // The documents endpoint is held to https too.
    envFile({ S3_ENDPOINT: "acct.r2.cloudflarestorage.com" });
    expect(run(["env-check"]).out).toMatch(/S3_ENDPOINT must start with https:\/\//);
  });

  it("`status` still reports the backups before anything is deployed (it stopped at the first line once)", () => {
    envFile();
    const r = run(["status"]);
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/not deployed yet/);
    expect(r.out).toMatch(/Off-site R2 +never/);
    expect(r.out).toMatch(/Second copy +never/);
    expect(r.out).toMatch(/Files copy +never/);
    expect(r.out).toMatch(/Long-term +none yet/);
  });

  it("warns while the owner's bootstrap password is still set", () => {
    envFile({ PLATFORM_OWNER_PASSWORD: "x" });
    expect(run(["env-check"]).out).toMatch(/PLATFORM_OWNER_PASSWORD is set/);
  });

  it("computes the same key fingerprint the application does", () => {
    envFile();
    const r = run(["key-fingerprint"]);
    const shell = r.out.match(/settings file\s+([0-9a-f]{64})/)?.[1];
    // The app's own definition (foundation/field-crypto.ts keyFingerprint).
    const app = require("node:crypto").createHmac("sha256", Buffer.from(goodKey, "base64")).update("sms-field-key-check-v1").digest("hex");
    expect(shell).toBe(app);
  });

  it("always runs compose with BOTH files, the project and the recorded version", () => {
    envFile();
    mkdirSync(join(dir, "state"));
    writeFileSync(join(dir, "state", "current-tag"), "abc123def456\n");
    const r = run(["compose", "ps"], { DRY_RUN: "1" });
    expect(r.status).toBe(0);
    expect(r.out).toContain(`-f ${join(infra, "docker-compose.yml")} -f ${join(infra, "docker-compose.prod.yml")}`);
    expect(r.out).toContain("--project-name sms-test-never-running");
    expect(r.out).toContain(`--env-file ${join(dir, ".env")}`);
  });

  it("prints its commands on `help` (it printed nothing once: the header has two separator lines)", () => {
    const r = run(["help"]);
    for (const c of ["env-check", "deploy <tag>", "rollback", "status", "backup", "copy-documents", "drill", "maintenance"]) expect(r.out).toContain(`sms ${c}`);
  });

    it("refuses ':latest' and a version that is not a tag", () => {
    envFile();
    expect(run(["deploy", "latest"]).out).toMatch(/refusing ':latest'/);
    expect(run(["deploy", "a;rm -rf /"]).out).toMatch(/is not an image tag/);
  });
});

describe("backups a school can still use after a term, and uploaded files at two companies", () => {
  const server = join(infra, "server");
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sms-longterm-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Drive lib.sh's longterm_due at an instant, against a state directory. */
  function due(at: string): string[] {
    const r = spawnSync("bash", ["-c", `. "${join(server, "lib.sh")}"; STATE="${dir}"; longterm_due "$(date -u -d "${at}" +%s)"`], { encoding: "utf8" });
    expect(r.status).toBe(0);
    return r.stdout.split("\n").filter(Boolean);
  }
  function record(at: string) {
    const r = spawnSync("bash", ["-c", `. "${join(server, "lib.sh")}"; STATE="${dir}"; longterm_record "$(date -u -d "${at}" +%s)"`], { encoding: "utf8" });
    expect(r.status).toBe(0);
  }

  it("owes a monthly copy once a month and a yearly copy once a year, and goes on owing one until it is recorded", () => {
    // A 90-day keeper alone cannot undo a mistake nobody noticed for a term.
    expect(due("2027-03-10T06:00Z")).toEqual(["monthly/2027/03", "yearly/2027"]);
    expect(due("2027-03-10T12:00Z")).toEqual(["monthly/2027/03", "yearly/2027"]); // not recorded = still owed
    record("2027-03-10T12:00Z");
    expect(due("2027-03-31T23:00Z")).toEqual([]);
    expect(due("2027-04-01T00:30Z")).toEqual(["monthly/2027/04"]);
    expect(due("2028-01-01T00:30Z")).toEqual(["monthly/2028/01", "yearly/2028"]);
  });

  it("stores a keeper under every owed key at BOTH companies, and records it only once all of them have it", () => {
    const sh = code(read("infrastructure/server/backup-offsite.sh"));
    expect(sh).toMatch(/mapfile -t LONGTERM < <\(longterm_due "\$NOW"\)/);
    // One loop inside `ship` puts and size-checks every key, so a long-term copy
    // cannot skip the read-back that the ordinary one gets.
    const start = sh.indexOf("ship() {");
    const ship = sh.slice(start, sh.indexOf("\n}\n", start));
    expect(ship.length).toBeGreaterThan(100); // a slice that found nothing must not pass
    expect(ship).toMatch(/for key in "\$\{KEYS\[@\]\}"; do[\s\S]*s3 cp[\s\S]*head-object --bucket "\$bucket" --key "\$key"/);
    expect(sh.indexOf('fail "off-site copy FAILED')).toBeLessThan(sh.indexOf('longterm_record "$NOW"'));
    // Keys never travel on a command line, where the process list shows them.
    expect(sh).not.toMatch(/-e AWS_SECRET_ACCESS_KEY=/);
  });

  function docs(env: Record<string, string>) {
    const file = join(dir, ".env");
    writeFileSync(file, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
    const r = spawnSync("bash", [join(server, "copy-documents.sh")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", MAESTRO_ROOT: repo, MAESTRO_ENV_FILE: file, MAESTRO_STATE_DIR: join(dir, "state"), DRY_RUN: "1" },
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  }
  const R2 = { DOCUMENTS_BUCKET: "docs", S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com", STORAGE_ACCESS_KEY_ID: "kid-r2", STORAGE_SECRET_ACCESS_KEY: "SECRET-R2-VALUE", DOCUMENTS_COPY_PASSPHRASE: "PASSPHRASE-" + "p".repeat(40) };
  const B2 = { BACKUP2_BUCKET: "b2b", BACKUP2_ENDPOINT: "https://s3.us-west-004.backblazeb2.com", BACKUP2_ACCESS_KEY_ID: "kid-b2", BACKUP2_SECRET_ACCESS_KEY: "SECRET-B2-VALUE" };

  it("copies every uploaded file to the second company ENCRYPTED, never deletes from the copy, and checks every file arrived", () => {
    const r = docs({ ...R2, ...B2 });
    expect(r.status).toBe(0);
    const cmds = r.out.split("\n").filter((l) => l.startsWith("+ docker run"));
    expect(cmds).toHaveLength(2);
    // Both go through the crypt layer, never straight to the plain bucket.
    expect(cmds[0]).toMatch(/ copy src:docs enc: /);
    expect(cmds[1]).toMatch(/ check src:docs enc: --one-way/);
    for (const c of cmds) expect(c).not.toMatch(/dst:b2b/);
    expect(r.out).toContain("-e RCLONE_CONFIG_ENC_PASSWORD ");
    expect(r.out).toContain("documents-encrypted");
    expect(r.out).not.toContain("PASSPHRASE-");
    expect(r.out).not.toMatch(/\bsync\b/);
    // The keys go to the container by NAME; their values appear nowhere.
    expect(r.out).toContain("-e RCLONE_CONFIG_DST_SECRET_ACCESS_KEY ");
    for (const secret of ["SECRET-R2-VALUE", "SECRET-B2-VALUE", "kid-r2", "kid-b2"]) expect(r.out).not.toContain(secret);
  });

  it("says so when there is no second company, and refuses a half-configured one", () => {
    const none = docs(R2);
    expect(none.status).toBe(0);
    expect(none.out).toMatch(/no second copy/);
    expect(none.out).not.toMatch(/docker run/);
    const { BACKUP2_SECRET_ACCESS_KEY: _omitted, ...half } = B2;
    const h = docs({ ...R2, ...half });
    expect(h.status).not.toBe(0);
    expect(h.out).toMatch(/half-configured/);
  });

  it("refuses to send uploaded files unencrypted: no passphrase, or a short one, is a failure", () => {
    const { DOCUMENTS_COPY_PASSPHRASE: _p, ...noPass } = R2;
    const missing = docs({ ...noPass, ...B2 });
    expect(missing.status).not.toBe(0);
    expect(missing.out).toMatch(/DOCUMENTS_COPY_PASSPHRASE is empty/);
    expect(missing.out).not.toMatch(/docker run/);
    const short = docs({ ...noPass, ...B2, DOCUMENTS_COPY_PASSPHRASE: "SHORTSECRET" });
    expect(short.status).not.toBe(0);
    expect(short.out).toMatch(/shorter than 32/);
    expect(short.out).not.toContain("SHORTSECRET");
    // With no second company there is nothing to encrypt, so no passphrase is needed.
    expect(docs(noPass).status).toBe(0);
  });

  it("the settings check and the copy reach the SAME verdict on every second-copy setting (one rule, not three)", () => {
    const base = { BACKUP2_BUCKET: "b2b", BACKUP2_ACCESS_KEY_ID: "kid-b2", BACKUP2_SECRET_ACCESS_KEY: "SECRET-B2-VALUE" };
    const cases: Record<string, string>[] = [
      { ...base, BACKUP2_ENDPOINT: "https://s3.us-east-005.backblazeb2.com" },
      { ...base, BACKUP2_ENDPOINT: "s3.us-east-005.backblazeb2.com" },
      { ...base, BACKUP2_ENDPOINT: "http://s3.us-east-005.backblazeb2.com" },
      { ...base, BACKUP2_ENDPOINT: "https://storage.example-backups.test" },
      { ...base, BACKUP2_ENDPOINT: "https://storage.example-backups.test", BACKUP2_REGION: "eu-1" },
      { BACKUP2_BUCKET: "b2b", BACKUP2_ENDPOINT: "https://s3.us-east-005.backblazeb2.com" },
    ];
    const verdicts = cases.map((b2) => {
      const copy = docs({ ...R2, ...b2 }).status === 0;
      // env-check needs a whole settings file; only the BACKUP2_* lines differ.
      const full = {
        PUBLIC_WEB_URL: "https://app.school-platform.test", POSTGRES_PASSWORD: "p", APP_DB_PASSWORD: "a",
        DATABASE_RETENTION_URL: "postgresql://postgres:p@postgres:5432/sms", AUTH_SECRET: "x".repeat(48),
        DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), REDIS_PASSWORD: "r", METRICS_TOKEN: "m",
        CLOUDFLARE_TUNNEL_TOKEN: "t", ...R2, ...b2,
      };
      const file = join(dir, ".env");
      writeFileSync(file, Object.entries(full).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
      chmodSync(file, 0o600);
      const check = spawnSync("bash", [join(server, "sms"), "env-check"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", HOME: dir, MAESTRO_ROOT: repo, MAESTRO_ENV_FILE: file, MAESTRO_STATE_DIR: join(dir, "state") },
      }).status === 0;
      return { copy, check };
    });
    // Both outcomes must actually occur, or agreement proves nothing.
    expect(verdicts.filter((v) => v.copy)).toHaveLength(2);
    for (const v of verdicts) expect(v.check).toBe(v.copy);
  });

  it("the backup judges the second copy by that same rule, and keeps no copy of its own", () => {
    for (const f of ["backup-offsite.sh", "copy-documents.sh"]) {
      const sh = code(read(`infrastructure/server/${f}`));
      expect(sh).toContain('B2_PROBLEM="$(backup2_problem)"');
      expect(sh).toContain('B2_REGION="$(backup2_region)"');
      expect(sh).not.toMatch(/backblazeb2\\\.com/); // no private region parse
    }
  });

  it("installs every timer without starting it, and the runbook's first deploy starts every one", () => {
    // An ENABLED timer starts at the next boot: before this, a reboot before the
    // first deploy started the backups against a database that did not exist.
    expect(code(read("infrastructure/server/bootstrap.sh"))).not.toMatch(/systemctl enable[^\n]*maestro-/);
    const timers = readdirSync(join(server, "systemd")).filter((f) => f.endsWith(".timer"));
    expect(timers.length).toBeGreaterThanOrEqual(3);
    const start = read("docs/RUNBOOK-SINGLE-SERVER.md").match(/^sudo systemctl enable --now (.+)$/m)?.[1] ?? "";
    for (const t of timers) expect(start.split(/\s+/)).toContain(t);
  });
});

describe("the runbooks name only files that exist", () => {
  it.each(["docs/RUNBOOK-SINGLE-SERVER.md", "docs/RUNBOOK-AWS-MIGRATION.md"])("%s", (doc) => {
    const text = read(doc);
    const paths = [...new Set([...text.matchAll(/`((?:infrastructure|scripts|\.github|apps|packages)\/[A-Za-z0-9_./-]+)`/g)].map((m) => m[1]))];
    expect(paths.length).toBeGreaterThan(3); // a walk that finds nothing must not pass
    const missing = paths.filter((p) => !existsSync(join(repo, p.replace(/\/$/, ""))));
    expect(missing).toEqual([]);
  });

  it("the Terraform carries the variables the AWS runbook tells you to set", () => {
    const vars = read("infrastructure/terraform/variables.tf");
    const secrets = code(read("infrastructure/terraform/secrets.tf"));
    for (const v of ["existing_data_encryption_key", "existing_auth_secret", "enable_migration_bastion"]) {
      expect(vars).toContain(`variable "${v}"`);
      expect(read("docs/RUNBOOK-AWS-MIGRATION.md")).toContain(v);
    }
    // …and the key the tasks receive really is the carried one when it is set.
    expect(secrets).toMatch(/"data-encryption-key"\s*=\s*var\.existing_data_encryption_key != "" \? var\.existing_data_encryption_key : random_id\.data_encryption_key\.b64_std/);
    // The generated key must keep its protection.
    expect(code(read("infrastructure/terraform/secrets.tf"))).toMatch(/prevent_destroy\s*=\s*true/);
  });

  it("backs up every hour, and ships every copy to BOTH companies", () => {
    // Hourly: a lost server costs at most about an hour of work.
    const timer = code(readFileSync(join(infra, "server", "systemd", "maestro-backup.timer"), "utf8"));
    expect(timer).toMatch(/^OnCalendar=\*-\*-\* \*:\d\d:00 UTC$/m);
    // Both targets go through the one `ship` path, so neither can skip the size check.
    const sh = code(read("infrastructure/server/backup-offsite.sh"));
    expect(sh).toMatch(/^\s*if ship R2 /m);
    expect(sh).toMatch(/^\s*if ship second /m);
    expect(sh).toMatch(/head-object[^\n]*ContentLength/);
    // A failure on EITHER is reported, and leaves the keeper due for the next hour.
    expect(sh).toMatch(/FAILED\+=\(R2\)/);
    expect(sh).toMatch(/FAILED\+=\(second\)/);
    expect(sh.indexOf('fail "off-site copy FAILED')).toBeLessThan(sh.indexOf('> "$STATE/last-keeper"'));
  });

    it("the timers run scripts that exist", () => {
    const units = readdirSync(join(infra, "server", "systemd")).filter((f) => f.endsWith(".service"));
    expect(units.length).toBeGreaterThanOrEqual(2);
    for (const u of units) {
      const exec = readFileSync(join(infra, "server", "systemd", u), "utf8").match(/^ExecStart=@ROOT@\/(\S+)/m)?.[1];
      expect(exec && existsSync(join(repo, exec))).toBe(true);
    }
  });

  it("no script opens /dev/stderr by path (under systemd stderr is a socket, and every TIMER backup died on it)", () => {
    // `tee /dev/stderr` passed every run typed at a terminal and failed every
    // hourly run: systemd hands the job the journal's socket, which open()
    // refuses with ENXIO. Write to the descriptor (`>&2`), never the path.
    const files = [
      ...readdirSync(join(infra, "server")).map((f) => join(infra, "server", f)),
      ...readdirSync(join(infra, "scripts")).map((f) => join(infra, "scripts", f)),
    ].filter((f) => /\.sh$|\/sms$/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(5);
    const offenders = files.filter((f) => /\/dev\/(stderr|stdout|tty)\b|\/dev\/fd\/[012]\b|\/proc\/self\/fd\/[012]\b/.test(code(readFileSync(f, "utf8"))));
    expect(offenders).toEqual([]);
  });
});
