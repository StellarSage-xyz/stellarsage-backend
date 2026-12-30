// Railway Infrastructure as Code. It replaces railway.json, which Railway no longer accepts for
// new services and stops reading altogether on 2027-01-01.
//   npm install --no-save railway && railway config plan     (needs Railway CLI 5.42.1 or newer)
// Secrets are set in Railway, never here: preserve() leaves the stored value alone.
import { defineRailway, preserve, project, service, volume } from "railway/iac";

// Only manage what this file declares, never the rest of the environment.
export const partial = "stellarsage-backend";

export default defineRailway((ctx) => {
  // The SQLite database. Losing it loses the record of which payments still need a refund.
  const data = volume("stellarsage-data", { sizeMB: 500 });

  const backend = service("stellarsage-backend", {
    healthcheck: "/health",
    healthcheckTimeout: 60,
    // Exactly one: SQLite, the transaction queue and the open worker streams live in this process.
    replicas: 1,
    deploy: {
      startCommand: "node src/server.js",
      restartPolicyType: "ALWAYS",
      drainingSeconds: 30, // longer than SHUTDOWN_TIMEOUT_MS, so settlements under way can finish
      overlapSeconds: 0,
    },
    volumeMounts: { "/data": { ...data, backupSchedules: ["DAILY"] } },
    env: {
      DATA_DIR: "/data",
      TRUST_PROXY: "x-real-ip", // set by Railway's edge
      HOME_DOMAIN: preserve(),
      ORACLE_CONTRACT_ID: preserve(),
      PLATFORM_SECRET: preserve(),
      SPONSOR_SECRET: preserve(),
      ANTHROPIC_API_KEY: preserve(),
    },
  });

  return project(ctx.projectName ?? "stellarsage", { resources: [data, backend] });
});
