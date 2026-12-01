#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cfDir = path.resolve(__dirname, "..");
const workerDir = path.join(cfDir, "worker");
const pagesDir = path.join(cfDir, "pages");
const schemaPath = path.join(cfDir, "schema.sql");
const workerWranglerPath = path.join(workerDir, "wrangler.jsonc");
const pagesWranglerPath = path.join(pagesDir, "wrangler.jsonc");

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const localDb = args.has("--local");
const skipWorker = args.has("--skip-worker");
const skipPages = args.has("--skip-pages");
const allowAnyAccount = args.has("--allow-any-account");
const DEFAULT_EXPECTED_ACCOUNT = "connectwithsanthoshmk";
const BLOCKED_ACCOUNT_MARKERS = [
  "grandayushpharma",
  "49967c1068e35a359d42a34174a8327e",
];

export function assertExpectedAccount(
  whoamiOutput,
  options = {},
) {
  const {
    expectedAccount = (process.env.CF_EXPECTED_ACCOUNT ?? DEFAULT_EXPECTED_ACCOUNT).trim(),
    allowAny = false,
    hasApiToken = Boolean(process.env.CLOUDFLARE_API_TOKEN),
    explicitExpectedAccount = Boolean(process.env.CF_EXPECTED_ACCOUNT?.trim()),
  } = typeof options === "string"
    ? { expectedAccount: options }
    : options;

  const haystack = String(whoamiOutput || "").toLowerCase();

  // Always unconditionally block disallowed accounts even if --allow-any-account or CLOUDFLARE_API_TOKEN is set.
  for (const marker of BLOCKED_ACCOUNT_MARKERS) {
    if (haystack.includes(marker)) {
      throw new Error(
        `Refusing to deploy: blocked Cloudflare account detected ("${marker}"). This script will never modify another account's D1 databases, Workers, or Pages.`,
      );
    }
  }

  if (allowAny) return;

  // With CLOUDFLARE_API_TOKEN, `wrangler whoami` prints Account Name & Account ID (not email).
  // Enforce expectedAccount only if CF_EXPECTED_ACCOUNT was explicitly supplied by the caller.
  if (hasApiToken && !explicitExpectedAccount) {
    return;
  }

  if (!expectedAccount) {
    throw new Error(
      "Expected Cloudflare account identifier is empty. Set CF_EXPECTED_ACCOUNT or pass --allow-any-account.",
    );
  }

  if (!haystack.includes(expectedAccount.toLowerCase())) {
    throw new Error(
      `Cloudflare account mismatch: expected "${expectedAccount}", but wrangler whoami did not match.\n` +
        `Aborting before touching any D1 databases, Workers, or Pages.\n` +
        `To deploy to "${expectedAccount}" without disturbing another OAuth session, run:\n` +
        `  WRANGLER_ACC=connectwithsanthoshmk@gmail.com node cloudflare/scripts/deploy.mjs\n` +
        `  # or: CLOUDFLARE_API_TOKEN=<token> node cloudflare/scripts/deploy.mjs\n` +
        `Or switch your session with:\n` +
        `  wrangler acc switch connectwithsanthoshmk@gmail.com  # or: npx wrangler login\n` +
        `(Pass --allow-any-account or set CF_EXPECTED_ACCOUNT to override this guard.)`,
    );
  }
}

function stripJsoncComments(raw) {
  let out = "";
  let inString = false;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      } else if (ch === "\n") {
        out += ch;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    out += ch;
  }

  // Strip trailing commas before } or ] outside strings
  return out.replace(/,\s*([}\]])/g, "$1");
}

function parseJsonc(filePath) {
  return JSON.parse(stripJsoncComments(fs.readFileSync(filePath, "utf8")));
}

let resolvedWranglerCmd = null;

function getWranglerCommand() {
  if (resolvedWranglerCmd) return resolvedWranglerCmd;
  const check = spawnSync("wrangler", ["--version"], {
    stdio: "ignore",
    env: process.env,
  });
  resolvedWranglerCmd =
    check.status === 0
      ? { cmd: "wrangler", baseArgs: [] }
      : { cmd: "npx", baseArgs: ["--yes", "wrangler"] };
  return resolvedWranglerCmd;
}

function runWrangler(
  wranglerArgs,
  cwd = cfDir,
  capture = false,
  { allowFailure = false, tee = false } = {},
) {
  const { cmd, baseArgs } = getWranglerCommand();
  const fullArgs = [...baseArgs, ...wranglerArgs];
  if (dryRun) {
    console.log(`[dry-run] (${cwd}) ${cmd} ${fullArgs.join(" ")}`);
    return { status: 0, stdout: "", stderr: "" };
  }
  const result = spawnSync(cmd, fullArgs, {
    cwd,
    stdio: capture ? "pipe" : "inherit",
    encoding: "utf8",
    env: {
      ...process.env,
      WRANGLER_EMAIL_STREAM: process.env.WRANGLER_EMAIL_STREAM || "stderr",
    },
  });
  if (result.error) {
    throw result.error;
  }
  if (capture && tee) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  }
  if (result.status !== 0 && !allowFailure) {
    if (capture && !tee && result.stderr) console.error(result.stderr);
    throw new Error(`Command failed (${result.status}): ${cmd} ${fullArgs.join(" ")}`);
  }
  return result;
}

function findD1DatabaseId(dbName) {
  const listRes = runWrangler(["d1", "list", "--json"], workerDir, true);
  if (dryRun) return null;
  try {
    const raw = listRes.stdout || "";
    const jsonStart = raw.indexOf("[");
    const dbs = JSON.parse(jsonStart >= 0 ? raw.slice(jsonStart) : "[]");
    const found = dbs.find((d) => d.name === dbName);
    return found?.uuid || null;
  } catch {
    return null;
  }
}

function ensureD1DatabaseId(dbConfig) {
  const dbName = dbConfig.database_name;
  const currentId = dbConfig.database_id;
  const needsResolution = !currentId || currentId.includes("YOUR_D1_DATABASE_ID");

  if (!needsResolution) {
    console.log(`Using configured D1 database_id (${currentId}).`);
    return currentId;
  }

  if (dryRun) {
    console.log(
      `[dry-run] database_id is unset/placeholder; would look up "${dbName}" via wrangler d1 list --json, create it if missing via wrangler d1 create ${dbName}, and update ${workerWranglerPath}.`,
    );
    return currentId;
  }

  console.log(`Looking up D1 database "${dbName}"...`);
  let databaseId = findD1DatabaseId(dbName);

  if (!databaseId) {
    console.log(`Creating D1 database "${dbName}"...`);
    const createRes = runWrangler(["d1", "create", dbName], workerDir, true);
    if (createRes.stdout) process.stdout.write(createRes.stdout);

    const uuidMatch = createRes.stdout?.match(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
    );
    databaseId = uuidMatch ? uuidMatch[0] : findD1DatabaseId(dbName);
  }

  if (!databaseId) {
    throw new Error(
      `Could not determine database_id for "${dbName}". Run "npx wrangler d1 create ${dbName}" and update ${workerWranglerPath}.`,
    );
  }

  const rawWrangler = fs.readFileSync(workerWranglerPath, "utf8");
  const updatedWrangler = rawWrangler.replace(
    /("database_id"\s*:\s*")[^"]*(")/,
    `$1${databaseId}$2`,
  );
  if (updatedWrangler === rawWrangler) {
    throw new Error(`Failed to update "database_id" in ${workerWranglerPath}`);
  }
  fs.writeFileSync(workerWranglerPath, updatedWrangler, "utf8");
  console.log(`Updated database_id in ${workerWranglerPath} -> ${databaseId}`);
  return databaseId;
}

function main() {
  if (!fs.existsSync(schemaPath)) {
    throw new Error(`Missing schema.sql at ${schemaPath}`);
  }
  if (!fs.existsSync(workerWranglerPath)) {
    throw new Error(`Missing worker wrangler.jsonc at ${workerWranglerPath}`);
  }

  const workerConfig = parseJsonc(workerWranglerPath);
  const dbConfig = workerConfig.d1_databases?.[0];
  if (!dbConfig?.database_name) {
    throw new Error("No D1 database configured in cloudflare/worker/wrangler.jsonc");
  }

  const pagesConfig = fs.existsSync(pagesWranglerPath)
    ? parseJsonc(pagesWranglerPath)
    : {};

  const hasApiToken = Boolean(process.env.CLOUDFLARE_API_TOKEN);
  const wranglerAcc = process.env.WRANGLER_ACC?.trim() || "";
  const explicitExpectedAccount = Boolean(process.env.CF_EXPECTED_ACCOUNT?.trim());
  const expectedAccount = (
    process.env.CF_EXPECTED_ACCOUNT ?? DEFAULT_EXPECTED_ACCOUNT
  ).trim();
  const authMode = hasApiToken
    ? "CLOUDFLARE_API_TOKEN env var"
    : wranglerAcc
      ? `WRANGLER_ACC=${wranglerAcc}`
      : "wrangler OAuth session";
  console.log(`1. Checking Cloudflare authentication (${authMode})...`);
  let whoamiRes;
  try {
    whoamiRes = runWrangler(["whoami"], workerDir, true);
  } catch (err) {
    throw new Error(
      `${err.message}\nAuthenticate via WRANGLER_ACC=connectwithsanthoshmk@gmail.com, "wrangler acc switch connectwithsanthoshmk@gmail.com", "npx wrangler login", or CLOUDFLARE_API_TOKEN.`,
    );
  }

  if (dryRun) {
    const blockedNote = `always blocks ${BLOCKED_ACCOUNT_MARKERS.join(", ")}`;
    if (allowAnyAccount) {
      console.log(
        `[dry-run] Account guard: --allow-any-account set (${blockedNote}).`,
      );
    } else if (hasApiToken && !explicitExpectedAccount) {
      console.log(
        `[dry-run] Account guard: CLOUDFLARE_API_TOKEN active (${blockedNote}; pass CF_EXPECTED_ACCOUNT to also assert a specific Account Name/ID).`,
      );
    } else {
      console.log(
        `[dry-run] Account guard: would verify wrangler whoami matches "${expectedAccount}" and ${blockedNote} before any D1/Worker/Pages changes.`,
      );
    }
  } else {
    if (whoamiRes.stdout) process.stdout.write(whoamiRes.stdout);
    assertExpectedAccount(`${whoamiRes.stdout || ""}\n${whoamiRes.stderr || ""}`, {
      expectedAccount,
      allowAny: allowAnyAccount,
      hasApiToken,
      explicitExpectedAccount,
    });
    if (!allowAnyAccount && (!hasApiToken || explicitExpectedAccount)) {
      console.log(`Account guard passed (matched "${expectedAccount}").`);
    } else {
      console.log("Account guard passed (not a blocked account).");
    }
  }

  console.log("2. Checking D1 database configuration...");
  ensureD1DatabaseId(dbConfig);

  console.log(`3. Applying schema.sql to D1 (${dbConfig.database_name})...`);
  const d1Args = [
    "d1",
    "execute",
    dbConfig.database_name,
    localDb ? "--local" : "--remote",
    `--file=${schemaPath}`,
  ];
  runWrangler(d1Args, workerDir);

  const pagesConfigPath = path.join(pagesDir, "config.json");
  let deployedWorkerUrl = null;

  if (!skipWorker) {
    console.log("4. Deploying Cloudflare Worker...");
    const deployRes = runWrangler(["deploy"], workerDir, true, { tee: true });
    const deployOutput = `${deployRes.stdout || ""}\n${deployRes.stderr || ""}`;
    const workersDevMatch = deployOutput.match(
      /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev\b/i,
    );
    deployedWorkerUrl = workersDevMatch ? workersDevMatch[0].replace(/\/+$/, "") : null;

    if (!fs.existsSync(pagesConfigPath)) {
      if (dryRun) {
        console.log(
          `[dry-run] Would extract deployed https://*.workers.dev URL and write ${pagesConfigPath} if missing.`,
        );
      } else if (deployedWorkerUrl) {
        fs.writeFileSync(
          pagesConfigPath,
          `${JSON.stringify({ workerUrl: deployedWorkerUrl }, null, 2)}\n`,
          "utf8",
        );
        console.log(
          `Wrote ${pagesConfigPath} with workerUrl: ${deployedWorkerUrl}`,
        );
      }
    }

    console.log(
      "Note: If you want write protection on PUT/POST/DELETE, run:\n" +
        "  cd cloudflare/worker && npx wrangler secret put API_TOKEN",
    );
  }

  if (!skipPages) {
    const pagesProject =
      process.env.CF_PAGES_PROJECT || pagesConfig.name || "cfdjs";
    if (!dryRun && !fs.existsSync(pagesConfigPath)) {
      console.log(
        "Warning: cloudflare/pages/config.json not found. Pages will require ?api=<workerUrl> unless you copy config.example.json to config.json.",
      );
    }
    console.log(`5. Ensuring Cloudflare Pages project (${pagesProject}) exists...`);
    const createPagesRes = runWrangler(
      ["pages", "project", "create", pagesProject, "--production-branch=main"],
      pagesDir,
      true,
      { allowFailure: true },
    );
    if (!dryRun) {
      const createOut = `${createPagesRes.stdout || ""}\n${createPagesRes.stderr || ""}`;
      if (createPagesRes.status === 0) {
        if (createPagesRes.stdout) process.stdout.write(createPagesRes.stdout);
      } else if (/already exists/i.test(createOut) || /8000002/.test(createOut)) {
        console.log(`Pages project "${pagesProject}" already exists.`);
      } else {
        if (createPagesRes.stderr) console.error(createPagesRes.stderr);
        throw new Error(
          `Command failed (${createPagesRes.status}): npx --yes wrangler pages project create ${pagesProject} --production-branch=main`,
        );
      }
    }
    console.log(`6. Deploying Cloudflare Pages (${pagesProject})...`);
    runWrangler(["pages", "deploy", ".", `--project-name=${pagesProject}`], pagesDir);
  }

  console.log("Done.");
}

const isCliEntrypoint =
  Boolean(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

if (isCliEntrypoint) {
  try {
    main();
  } catch (err) {
    console.error(err.message || err);
    process.exit(1);
  }
}
