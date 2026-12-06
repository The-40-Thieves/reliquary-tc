import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { expect, it } from "vitest";
import { CIMD_TTL_MAX_MS, readCurrentAsClient } from "../src/auth/as-cimd";
import { insertRegistration } from "../src/auth/as-dcr";
import { provisionOauthDb } from "../src/db/provision";
import { openMemoryDb } from "./helpers";

const NOW = 1_800_000_000_000;
const CLIENT = "https://agent.example/metadata";
const REDIRECT = "https://agent.example/callback";

const config = () => {
  const as = ServerConfigSchema.parse({
    vaults: [{ id: "v", path: "/tmp/v" }],
    auth: {
      mode: "jwt",
      resource: "https://vault.example/mcp",
      as: {
        enabled: true,
        issuer: "https://vault.example",
        clients: [{ clientId: "agent", name: "Agent", redirectUris: [REDIRECT] }],
        cimd: { allowedHosts: ["agent.example"] },
        dynamicRegistration: true,
      },
    },
  }).auth.as;
  if (!as) throw new Error("missing test AS configuration");
  return as;
};

it("inspects a current static registration without changing it", () => {
  const db = openMemoryDb();
  try {
    provisionOauthDb(db);
    const as = config();
    expect(readCurrentAsClient(db, as, "agent", NOW)?.redirectUris).toEqual([REDIRECT]);
    expect(readCurrentAsClient(db, { ...as, clients: [] }, "agent", NOW)).toBeUndefined();
  } finally {
    db.close();
  }
});

it("inspects a current dynamic registration only while that registration is enabled", () => {
  const db = openMemoryDb();
  try {
    provisionOauthDb(db);
    const as = config();
    insertRegistration(db, {
      clientId: "registered-agent",
      meta: {
        name: "Agent",
        redirectUris: [REDIRECT],
        authMethod: "none",
        grantTypes: ["authorization_code", "refresh_token"],
      },
      source: "test",
      now: NOW,
      maxClients: 100,
    });
    expect(readCurrentAsClient(db, as, "registered-agent", NOW)?.redirectUris).toEqual([REDIRECT]);
    expect(
      readCurrentAsClient(db, { ...as, dynamicRegistration: false }, "registered-agent", NOW),
    ).toBeUndefined();
    expect(db.prepare("SELECT last_used_at FROM oauth_clients").get()).toEqual({
      last_used_at: null,
    });
  } finally {
    db.close();
  }
});

it("inspects only current cached metadata allowed by the configured host policy", () => {
  const db = openMemoryDb();
  try {
    provisionOauthDb(db);
    const as = config();
    db.prepare("INSERT INTO cimd_cache VALUES (?, ?, ?, ?)").run(
      CLIENT,
      JSON.stringify({ clientId: CLIENT, name: "Agent", redirectUris: [REDIRECT] }),
      NOW,
      NOW + 300_000,
    );
    expect(readCurrentAsClient(db, as, CLIENT, NOW)?.redirectUris).toEqual([REDIRECT]);
    // An access token outlives a short cache lifetime: the last fetched document stays usable as
    // local evidence up to the hard ceiling, never beyond it.
    expect(readCurrentAsClient(db, as, CLIENT, NOW + 300_000)?.redirectUris).toEqual([REDIRECT]);
    expect(readCurrentAsClient(db, as, CLIENT, NOW + CIMD_TTL_MAX_MS - 1)).toBeDefined();
    expect(readCurrentAsClient(db, as, CLIENT, NOW + CIMD_TTL_MAX_MS)).toBeUndefined();
    expect(
      readCurrentAsClient(db, { ...as, cimd: { allowedHosts: ["other.example"] } }, CLIENT, NOW),
    ).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS n FROM cimd_cache").get()).toEqual({ n: 1 });
  } finally {
    db.close();
  }
});
